use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::{HubToNodeFrame, TaskAttempt, TaskState};
use std::collections::BTreeSet;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn cancel_action(&self, id: &str) -> Result<bool, crate::TurnActionError> {
        self.cancel_task_tree(id)
            .map_err(|_| crate::TurnActionError::Uncertain)
    }

    pub fn cancel_task_tree(&self, root_task_id: &str) -> Result<bool, String> {
        let Some(root) = self.storage.get_task_state(root_task_id)? else {
            return Ok(false);
        };
        if root.is_terminal() && root != TaskState::Cancelled {
            return Ok(false);
        }
        // Project only scalar cancellation fields in a single recursive query so
        // 16 KB prompts and 32 KB terminal screens never cross into WASM memory.
        // Prepare the exact signals before committing, but never send one if
        // even a single live descendant couldn't be cancelled.
        let rows = self.storage.task_tree_cancel_rows(root_task_id)?;
        let now = self.clock.now_ms();
        let cap = rows.len();
        let mut freed_nodes = BTreeSet::new();
        let mut controls = Vec::with_capacity(cap);
        let mut pending = Vec::with_capacity(cap);
        let mut cascade = Vec::with_capacity(cap);
        for rec in rows {
            if rec.task_id == root_task_id && rec.state != root {
                return Err("inconsistent cancellation record".into());
            }
            if rec.state.is_terminal() {
                if rec.state == TaskState::Cancelled && root == TaskState::Cancelled {
                    if let Some(id) = rec.assigned_node_id {
                        freed_nodes.insert(id);
                    }
                    cascade.push(rec.task_id);
                }
                continue;
            }
            let attempt = TaskAttempt {
                turn_count: rec.turn_count,
                retry_count: rec.retry_count,
            };
            if let Some(nid) = rec.assigned_node_id {
                if matches!(rec.state, TaskState::Dispatched | TaskState::Running) {
                    freed_nodes.insert(nid.clone());
                }
                controls.push((
                    nid,
                    HubToNodeFrame::CancelTask {
                        task_id: rec.task_id.clone(),
                        created_at_ms: Some(rec.created_at_ms),
                        attempt: Some(attempt),
                        session_id: rec.session_id,
                    },
                ));
            }
            let summary = if rec.task_id != root_task_id {
                Some(format!(
                    "Cancelled: parent task '{root_task_id}' was cancelled"
                ))
            } else if rec.state == TaskState::AwaitingInput {
                Some("Cancelled while awaiting operator input".into())
            } else {
                rec.summary
            };
            pending.push((rec.task_id, rec.parent_task_id, rec.title, summary));
        }
        let changed = !pending.is_empty();
        if changed {
            self.storage
                .commit_cancellation(root_task_id, now, pending.len())?;
        }
        // Deliver every stop before a separate dependency or refill write
        // can fail. The receipt is not proof of process exit on the worker.
        for (nid, frame) in controls {
            self.signals.send_to_node(&nid, frame);
        }
        for (tid, parent_id, title, summary) in pending {
            self.notify_parent_of_subtask_fields(
                parent_id.as_deref(),
                &tid,
                &title,
                TaskState::Cancelled,
                summary.as_deref(),
                now,
            );
            cascade.push(tid);
        }
        // A failed skip can be recovered from orch_dag_repair. It must not
        // strand unrelated work on an otherwise idle connected node: there
        // may never be another completion event to drive a refill.
        let dependencies = cascade
            .into_iter()
            .try_for_each(|tid| self.advance_dag_dependents(&tid, TaskState::Cancelled));
        let refill = freed_nodes
            .into_iter()
            .try_for_each(|nid| self.flush_assigned_queue(&nid))
            .and_then(|_| self.drain_pending_queue());
        match (dependencies, refill) {
            (Err(a), Err(b)) => return Err(format!("dependency update: {a}; refill: {b}")),
            (Err(e), _) | (_, Err(e)) => return Err(e),
            _ => {}
        }
        Ok(changed)
    }
}
