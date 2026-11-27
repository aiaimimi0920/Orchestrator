use crate::MAX_EVENTS_PER_TASK;
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn approve_task_internal(
        &self,
        task_id: &str,
        req: ApproveTaskRequest,
    ) -> Result<TaskRecord, String> {
        let now = self.clock.now_ms();
        let Some(mut rec) = self.storage.get_task(task_id)? else {
            return Err(format!("task '{task_id}' not found"));
        };
        if rec.state != TaskState::AwaitingApproval {
            return Err(format!(
                "task '{task_id}' is in state {:?}, not AwaitingApproval",
                rec.state
            ));
        }

        if !req.approved {
            rec.state = TaskState::Cancelled;
            rec.updated_at_ms = now;
            rec.summary = Some(
                req.reason
                    .unwrap_or_else(|| "Rejected at approval gate".into()),
            );
            self.storage.upsert_task(&rec)?;
            self.log_system(
                task_id,
                rec.summary.clone().unwrap_or_else(|| "Rejected".into()),
                now,
            )?;
            self.advance_dag_dependents(task_id, TaskState::Cancelled)?;
            return Ok(rec);
        }

        self.log_system(
            task_id,
            format!(
                "Approved{}",
                req.reason
                    .as_ref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default()
            ),
            now,
        )?;
        self.route_and_dispatch_existing(&mut rec, &[])?;
        Ok(rec)
    }

    pub fn apply_task_state_update(
        &self,
        caller_node_id: Option<&str>,
        task_id: &str,
        state: TaskState,
        exit_code: Option<i32>,
        summary: Option<String>,
        ts_ms: u64,
    ) -> Result<(), String> {
        let Some(mut rec) = self.storage.get_task(task_id)? else {
            return Ok(());
        };
        if rec.state.is_terminal() {
            return Ok(());
        }
        // Prevent split-brain stale worker updates on retried tasks & block cross-node state spoofing!
        if let Some(caller) = caller_node_id {
            if rec.assigned_node_id.as_deref() != Some(caller)
                || !matches!(rec.state, TaskState::Dispatched | TaskState::Running)
            {
                return Ok(());
            }
            if !(state == TaskState::Running || state.is_terminal()) {
                return Err("invalid worker task transition".into());
            }
        }
        let was_active = matches!(rec.state, TaskState::Dispatched | TaskState::Running);

        let max_retries = rec.req.max_retries.min(5);
        if state == TaskState::Failed && rec.retry_count < max_retries {
            if was_active {
                if let Some(ref old_nid) = rec.assigned_node_id {
                    self.adjust_node_active_tasks(old_nid, -1);
                }
            }
            rec.retry_count += 1;
            let prev_node = rec.assigned_node_id.clone().into_iter().collect::<Vec<_>>();
            self.log_system(
                task_id,
                format!(
                    "Task failed ({}); retrying attempt {}/{}",
                    summary.as_deref().unwrap_or("non-zero exit"),
                    rec.retry_count,
                    max_retries
                ),
                ts_ms,
            )?;
            return self.route_retry(&mut rec, &prev_node, self.clock.now_ms());
        }

        rec.state = state;
        rec.updated_at_ms = ts_ms;
        if exit_code.is_some() {
            rec.exit_code = exit_code;
        }
        if summary.is_some() {
            rec.summary = summary.clone();
        }
        self.storage.upsert_task(&rec)?;
        if was_active && state.is_terminal() {
            if let Some(ref old_nid) = rec.assigned_node_id {
                self.adjust_node_active_tasks(old_nid, -1);
            }
        }
        if let Some(s) = summary {
            self.log_system(task_id, s, ts_ms)?;
        }

        if state.is_terminal() {
            self.advance_dag_dependents(task_id, state)?;
            let _ = self.drain_pending_queue();
        }
        Ok(())
    }

    pub fn append_log_batch(&self, task_id: &str, entries: &[LogBatchEntry]) -> Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        self.storage
            .append_events_batch(task_id, entries, MAX_EVENTS_PER_TASK)
    }

    pub fn append_node_logs(
        &self,
        node_id: &str,
        task_id: &str,
        entries: &[LogBatchEntry],
    ) -> Result<(), String> {
        if self.storage.task_assigned_to(task_id, node_id)? {
            self.append_log_batch(task_id, entries)?;
        }
        Ok(())
    }
}
