use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn request_task_input_internal(
        &self,
        task_id: &str,
        req: RequestTaskInputRequest,
    ) -> Result<TaskRecord, String> {
        let question = req.question.trim().to_string();
        if question.is_empty() {
            return Err("question cannot be empty".into());
        }
        if question.chars().count() > 2000 {
            return Err("question exceeds 2000 characters".into());
        }
        let now = self.clock.now_ms();
        let Some(mut rec) = self.storage.get_task(task_id)? else {
            return Err(format!("task '{task_id}' not found"));
        };
        if !matches!(
            rec.state,
            TaskState::Dispatched | TaskState::Running | TaskState::AwaitingInput
        ) {
            return Err(format!(
                "task '{task_id}' is in state {:?}, cannot request operator input",
                rec.state
            ));
        }
        let was_active = matches!(rec.state, TaskState::Dispatched | TaskState::Running);
        if rec.req.is_resident() {
            return Err("resident question requires its current turn grant".into());
        }
        let default_mode = match &rec.req.payload {
            TaskPayload::AgentDispatch { session_mode, .. } => *session_mode,
            _ => return Err("only coding agent tasks support operator input".into()),
        };
        let node_id = rec.assigned_node_id.clone().unwrap_or_default();
        match &mut rec.session {
            Some(s) => s.pending_question = Some(question.clone()),
            None => {
                rec.session = Some(AgentSessionHandle {
                    mode: default_mode,
                    resident_release: None,
                    session_id: None,
                    node_id,
                    turn_count: 0,
                    pending_question: Some(question.clone()),
                    follow_up_prompt: None,
                    last_screen: None,
                    last_screen_at_ms: None,
                });
            }
        }
        // An MCP call happens inside the running turn. Its worker still owns
        // the workspace and cannot accept a second dispatch for this task.
        if !was_active {
            rec.summary = Some(question.clone());
        }
        rec.updated_at_ms = now;
        self.storage.upsert_task(&rec)?;
        if was_active {
            self.log_committed(
                task_id,
                format!("Question saved; finish this turn to await input: {question}"),
                now,
            );
        } else {
            self.log_committed(task_id, format!("Awaiting operator input: {question}"), now);
            self.notify_parent_of_subtask(&rec, now);
        }
        Ok(rec)
    }

    pub fn continue_task_internal(
        &self,
        task_id: &str,
        req: ContinueTaskRequest,
    ) -> Result<TaskRecord, String> {
        let msg = Self::validate_continue_message(&req.message)?;
        let Some(rec) = self.storage.get_task(task_id)? else {
            return Err(format!("task '{task_id}' not found"));
        };
        self.continue_task_record(rec, msg)
    }

    fn validate_continue_message(raw: &str) -> Result<String, String> {
        let msg = raw.trim().to_string();
        if msg.is_empty() {
            return Err("reply / follow-up message cannot be empty".into());
        }
        if msg.chars().count() > 16_000 {
            return Err("message exceeds 16000 characters".into());
        }
        Ok(msg)
    }

    pub(super) fn continue_task_with_record(
        &self,
        rec: TaskRecord,
        req: ContinueTaskRequest,
    ) -> Result<TaskRecord, String> {
        let msg = Self::validate_continue_message(&req.message)?;
        self.continue_task_record(rec, msg)
    }

    fn continue_task_record(&self, mut rec: TaskRecord, msg: String) -> Result<TaskRecord, String> {
        let now = self.clock.now_ms();
        let session_mode = match &rec.req.payload {
            TaskPayload::AgentDispatch { session_mode, .. } => *session_mode,
            _ => return Err("only coding agent tasks support multi-turn continuation".into()),
        };
        if !matches!(
            rec.state,
            TaskState::AwaitingInput | TaskState::Succeeded | TaskState::Failed
        ) {
            return Err(format!(
                "task '{}' is in state {:?}, cannot reply or continue right now",
                rec.task_id, rec.state
            ));
        }
        let node_id = rec
            .assigned_node_id
            .clone()
            .or_else(|| rec.session.as_ref().map(|s| s.node_id.clone()))
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "task has no assigned session node".to_string())?;

        if rec.req.is_resident() {
            let (_, node) = self
                .storage
                .get_node_auth_raw(&node_id)?
                .ok_or("missing original Herdr worker")?;
            if node_id.starts_with("orch-loom-") {
                self.build_service()?.require_loom_task(&node, &rec.req)?;
            }
            rec.validate_resident_target(&node)?;
            if rec.state == TaskState::Failed
                || !rec
                    .session
                    .as_ref()
                    .and_then(|s| s.session_id.as_deref())
                    .is_some_and(valid_resident_handle)
            {
                return Err("Herdr turn not confirmed; inspect original terminal before starting another task".into());
            }
        }
        rec.req.pinned_node_id = Some(node_id.clone());
        rec.req.affinity = AffinityMode::PinLocalOnly;

        let turn_num = match &mut rec.session {
            Some(s) => {
                s.turn_count = s
                    .turn_count
                    .checked_add(1)
                    .ok_or("session turn limit reached")?;
                s.pending_question = None;
                s.last_screen = None;
                s.last_screen_at_ms = None;
                s.follow_up_prompt = Some(msg.clone());
                s.node_id = node_id.clone();
                s.turn_count
            }
            None => {
                rec.session = Some(AgentSessionHandle {
                    mode: session_mode,
                    resident_release: None,
                    session_id: None,
                    node_id: node_id.clone(),
                    turn_count: 1,
                    pending_question: None,
                    follow_up_prompt: Some(msg.clone()),
                    last_screen: None,
                    last_screen_at_ms: None,
                });
                1
            }
        };

        self.storage.clear_task_failure_review(&rec.task_id)?;
        rec.state = TaskState::Queued;
        rec.assigned_node_id = Some(node_id.clone());
        rec.exit_code = None;
        rec.summary = None;
        rec.retry_count = 0;
        rec.updated_at_ms = now;
        self.log_system(
            &rec.task_id,
            format!("Operator follow-up (turn #{turn_num}): {msg}"),
            now,
        )?;

        let has_slot = self.signals.is_node_connected(&node_id)
            && self
                .storage
                .get_node_with_token_hash(&node_id)?
                .is_some_and(|(_, p)| p.metrics.active_tasks < p.metrics.max_concurrency);
        if has_slot {
            self.deliver_task(&mut rec, &node_id, now)?;
        } else {
            self.storage.upsert_task(&rec)?;
        }
        Ok(rec)
    }
}
