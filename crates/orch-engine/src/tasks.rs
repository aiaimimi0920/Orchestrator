use crate::MAX_EVENTS_PER_TASK;
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn approve_task_internal(
        &self,
        task_id: &str,
        req: ApproveTaskRequest,
    ) -> Result<TaskRecord, String> {
        self.approve_action(task_id, req)
            .map_err(|e| e.message().to_owned())
    }

    pub fn approve_action(
        &self,
        task_id: &str,
        req: ApproveTaskRequest,
    ) -> Result<TaskRecord, crate::TurnActionError> {
        use crate::TurnActionError::{Invalid, Storage};
        let Some(rec) = self.storage.get_task(task_id).map_err(|_| Storage)? else {
            return Err(Invalid(format!("task '{task_id}' not found")));
        };
        if rec.task_id != task_id {
            return Err(Storage);
        }
        self.approve_task_record(rec, req)
    }

    pub(super) fn approve_task_record(
        &self,
        mut rec: TaskRecord,
        req: ApproveTaskRequest,
    ) -> Result<TaskRecord, crate::TurnActionError> {
        use crate::TurnActionError::{Invalid, Storage, Uncertain};
        let now = self.clock.now_ms();
        if rec.state != TaskState::AwaitingApproval {
            return Err(Invalid(format!(
                "task '{}' is in state {:?}, not AwaitingApproval",
                rec.task_id, rec.state
            )));
        }

        if !req.approved {
            rec.state = TaskState::Cancelled;
            rec.updated_at_ms = now;
            let reason = req
                .reason
                .unwrap_or_else(|| "Rejected at approval gate".into());
            rec.summary = Some(reason.clone());
            self.storage.upsert_task(&rec).map_err(|_| Uncertain)?;
            self.log_committed(&rec.task_id, reason, now);
            self.advance_dag_dependents(&rec.task_id, TaskState::Cancelled)
                .map_err(|_| Uncertain)?;
            return Ok(rec);
        }

        // Do not write an approval event for a route we already know is
        // impossible. Storage faults are not malformed operator requests.
        let nodes = self.storage.list_nodes(false).map_err(|_| Storage)?;
        // Offline profiles retain their projects. Do not let the ordinary FIFO
        // turn a revoked approval into work for a future connection.
        if let Some(id) = rec
            .req
            .pinned_node_id
            .as_deref()
            .filter(|id| id.starts_with("orch-loom-"))
        {
            let node = nodes.iter().find(|node| node.node_id == id);
            if let Err(reason) = self.check_loom_delivery(&rec, node) {
                self.fail_preparation(&mut rec, now, reason)
                    .map_err(|_| Uncertain)?;
                return Ok(rec);
            }
        }
        let route = self
            .select_route_for_nodes(&nodes, &rec, &[])
            .map_err(Invalid)?;
        self.log_system(
            &rec.task_id,
            format!(
                "Approved{}",
                req.reason
                    .as_ref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default()
            ),
            now,
        )
        .map_err(|_| Uncertain)?;
        self.apply_route(&mut rec, route).map_err(|_| Uncertain)?;
        Ok(rec)
    }

    pub fn list_child_tasks(&self, parent_task_id: &str) -> Result<Vec<ChildTaskSummary>, String> {
        self.storage.list_child_tasks(parent_task_id)
    }

    pub(super) fn notify_parent_of_subtask(&self, child: &TaskRecord, now: u64) {
        self.notify_parent_of_subtask_fields(
            child.req.parent_task_id.as_deref(),
            &child.task_id,
            &child.req.title,
            child.state,
            child.summary.as_deref(),
            now,
        );
    }

    pub(super) fn notify_parent_of_subtask_fields(
        &self,
        parent_task_id: Option<&str>,
        task_id: &str,
        title: &str,
        state: TaskState,
        summary: Option<&str>,
        now: u64,
    ) {
        let Some(pid) = parent_task_id else {
            return;
        };
        let parent_id = pid.trim();
        if parent_id.is_empty() {
            return;
        }
        let detail = summary.unwrap_or(state.as_str());
        let msg = format!(
            "<subtask id=\"{}\" title=\"{}\" state=\"{}\">{}</subtask>",
            task_id,
            title,
            state.as_str(),
            detail
        );
        if self
            .storage
            .append_events_batch(
                parent_id,
                &[LogBatchEntry {
                    stream: EventStreamKind::AgentEvent,
                    message: log_preview(msg),
                    ts_ms: now,
                }],
                MAX_EVENTS_PER_TASK,
            )
            .is_err()
        {
            self.storage.diagnostic_failure();
        }
    }

    fn refill_slots(&self, node_id: Option<&str>) -> Result<(), String> {
        if let Some(id) = node_id {
            self.flush_assigned_queue(id)?;
        }
        self.drain_pending_queue()?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn apply_task_state_update(
        &self,
        caller_node_id: Option<&str>,
        task_id: &str,
        state: TaskState,
        exit_code: Option<i32>,
        summary: Option<String>,
        session_id: Option<String>,
        ts_ms: u64,
    ) -> Result<(), String> {
        self.apply_attempt_update(
            caller_node_id,
            task_id,
            None,
            state,
            exit_code,
            summary,
            session_id,
            ts_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_attempt_update(
        &self,
        caller_node_id: Option<&str>,
        task_id: &str,
        attempt: Option<TaskAttempt>,
        state: TaskState,
        exit_code: Option<i32>,
        summary: Option<String>,
        session_id: Option<String>,
        ts_ms: u64,
    ) -> Result<(), String> {
        let Some(mut rec) = self.storage.get_task(task_id)? else {
            return Ok(());
        };
        if rec.state.is_terminal() || attempt.is_some_and(|a| a != rec.attempt()) {
            return Ok(());
        }
        // Prevent split-brain stale worker updates on retried tasks & block cross-node state spoofing!
        if let Some(caller) = caller_node_id {
            if rec.assigned_node_id.as_deref() != Some(caller) {
                return Ok(());
            }
            if !matches!(rec.state, TaskState::Dispatched | TaskState::Running) {
                return Ok(());
            }
            if !(state == TaskState::Running
                || state == TaskState::AwaitingInput
                || state.is_terminal())
            {
                return Err("invalid worker task transition".into());
            }
        }
        if state == TaskState::AwaitingInput
            && !matches!(rec.req.payload, TaskPayload::AgentDispatch { .. })
        {
            return Err("only coding agent tasks support operator input".into());
        }
        let was_active = matches!(rec.state, TaskState::Dispatched | TaskState::Running);

        if rec.req.is_resident() {
            let previous = rec.session.as_ref().and_then(|s| s.session_id.as_deref());
            if attempt.is_none()
                || (state == TaskState::Succeeded && exit_code != Some(0))
                || (state == TaskState::AwaitingInput && exit_code.is_some_and(|c| c != 0))
                || session_id.as_deref().is_some_and(|id| {
                    !valid_resident_handle(id) || previous.is_some_and(|old| old != id)
                })
                || (matches!(state, TaskState::Succeeded | TaskState::AwaitingInput)
                    && session_id.is_none())
            {
                return Err("missing or mismatched Herdr turn receipt".into());
            }
        }
        if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
            let default_mode = match &rec.req.payload {
                TaskPayload::AgentDispatch { session_mode, .. } => *session_mode,
                _ => AgentSessionMode::HeadlessResume,
            };
            match &mut rec.session {
                Some(s) => s.session_id = Some(sid),
                None => {
                    rec.session = Some(AgentSessionHandle {
                        resident_release: None,
                        mode: default_mode,
                        session_id: Some(sid),
                        node_id: rec.assigned_node_id.clone().unwrap_or_default(),
                        turn_count: 0,
                        pending_question: None,
                        follow_up_prompt: None,
                        last_screen: None,
                        last_screen_at_ms: None,
                    });
                }
            }
        }

        // The worker removes its controls and finishes workspace retention
        // before this exit frame. Publish the question and session together.
        let pending = rec
            .session
            .as_ref()
            .and_then(|s| s.pending_question.as_ref());
        if state == TaskState::AwaitingInput || (state == TaskState::Succeeded && pending.is_some())
        {
            let question = pending
                .cloned()
                .or(summary)
                .unwrap_or_else(|| "Agent requested operator input".into());
            if let Some(ref mut sess) = rec.session {
                sess.pending_question = Some(question.clone());
            }
            rec.state = TaskState::AwaitingInput;
            rec.updated_at_ms = ts_ms;
            rec.summary = Some(question.clone());
            self.storage.upsert_task(&rec)?;
            if was_active {
                self.refill_slots(rec.assigned_node_id.as_deref())?;
            }
            self.log_committed(
                task_id,
                format!("Awaiting operator input: {question}"),
                ts_ms,
            );
            self.notify_parent_of_subtask(&rec, ts_ms);
            return Ok(());
        }

        if state.is_terminal() {
            if let Some(ref mut sess) = rec.session {
                sess.pending_question = None;
            }
        }
        let max_retries = rec.req.retry_limit();
        if state == TaskState::Failed && rec.retry_count < max_retries {
            rec.retry_count += 1;
            let prev_node = rec.assigned_node_id.clone();
            self.log_committed(
                task_id,
                format!(
                    "Task failed ({}); retrying attempt {}/{}",
                    summary.as_deref().unwrap_or("non-zero exit"),
                    rec.retry_count,
                    max_retries
                ),
                ts_ms,
            );
            self.route_retry(&mut rec, prev_node.as_slice(), self.clock.now_ms())?;
            // A retry can move to another worker, leaving the old slot free
            // without any future completion event on that worker.
            if rec.assigned_node_id != prev_node || rec.state == TaskState::Failed {
                self.refill_slots(prev_node.as_deref())?;
            }
            return Ok(());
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
        if let Some(s) = summary {
            self.log_committed(task_id, s, ts_ms);
        }

        if state.is_terminal() {
            self.notify_parent_of_subtask(&rec, ts_ms);
            self.advance_dag_dependents(task_id, state)?;
            self.refill_slots(if was_active {
                rec.assigned_node_id.as_deref()
            } else {
                None
            })?;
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
        self.append_attempt_logs(node_id, task_id, None, entries)
    }

    pub(super) fn append_attempt_logs(
        &self,
        node_id: &str,
        task_id: &str,
        attempt: Option<TaskAttempt>,
        entries: &[LogBatchEntry],
    ) -> Result<(), String> {
        if self.storage.task_assigned_to(task_id, node_id, attempt)? {
            self.append_log_batch(task_id, entries)?;
        }
        Ok(())
    }
}
