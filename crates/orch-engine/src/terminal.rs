use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

/// Both hosts allow an absent body or {}. A supplied value must be a u32;
/// never silently trigger a capture when a client sent invalid options.
pub fn terminal_lines(bytes: &[u8]) -> Result<u32, &'static str> {
    const INVALID: &str = "expected a JSON object with optional unsigned 32-bit lines";
    #[derive(serde::Deserialize)]
    struct Terminal {
        #[serde(default = "default_lines")]
        lines: u32,
    }
    fn default_lines() -> u32 {
        80
    }
    if bytes.is_empty() {
        return Ok(default_lines());
    }
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(INVALID);
    }
    serde_json::from_slice::<Terminal>(bytes)
        .map(|body| body.lines)
        .map_err(|_| INVALID)
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn request_terminal_snapshot_internal(
        &self,
        task_id: &str,
        lines: u32,
    ) -> Result<TaskRecord, String> {
        let Some(rec) = self.storage.get_task(task_id)? else {
            return Err(format!("task '{task_id}' not found"));
        };
        self.request_terminal_record(rec, lines)
    }

    pub(super) fn request_terminal_record(
        &self,
        rec: TaskRecord,
        lines: u32,
    ) -> Result<TaskRecord, String> {
        if rec.resident_release().is_some() {
            return Err("Herdr session release requested; no further captures".into());
        }
        let node_id = rec
            .assigned_node_id
            .as_deref()
            .or_else(|| rec.session.as_ref().map(|s| s.node_id.as_str()))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "task has not been assigned to a worker node yet".to_string())?;
        if !self.signals.is_node_connected(node_id) {
            return Err(format!("assigned node '{node_id}' is currently offline"));
        }
        let session_id = rec.session.as_ref().and_then(|s| s.session_id.clone());
        let sent = self.signals.send_to_node(
            node_id,
            HubToNodeFrame::ReadTerminal {
                task_id: rec.task_id.clone(),
                attempt: Some(rec.attempt()),
                session_id,
                lines: lines.clamp(10, 200),
            },
        );
        if !sent {
            return Err(format!("failed sending ReadTerminal to node '{node_id}'"));
        }
        Ok(rec)
    }

    pub fn interrupt_task_turn_internal(&self, task_id: &str) -> Result<TaskRecord, String> {
        let Some(rec) = self.storage.get_task(task_id)? else {
            return Err(format!("task '{task_id}' not found"));
        };
        self.interrupt_task_record(rec)
    }

    pub(super) fn interrupt_task_record(&self, rec: TaskRecord) -> Result<TaskRecord, String> {
        let now = self.clock.now_ms();
        if !matches!(rec.state, TaskState::Dispatched | TaskState::Running) {
            return Err(format!(
                "task '{}' is in state {:?}, not actively running",
                rec.task_id, rec.state
            ));
        }
        if !matches!(rec.req.payload, TaskPayload::AgentDispatch { .. }) {
            return Err("only coding agent sessions support non-destructive turn interrupt".into());
        }
        let node_id = rec
            .assigned_node_id
            .as_deref()
            .ok_or_else(|| "running task has no assigned node".to_string())?;
        let session_id = rec.session.as_ref().and_then(|s| s.session_id.clone());
        if !self.signals.send_to_node(
            node_id,
            HubToNodeFrame::InterruptTask {
                task_id: rec.task_id.clone(),
                attempt: Some(rec.attempt()),
                session_id,
            },
        ) {
            return Err(format!("assigned node '{node_id}' is unreachable"));
        }
        self.log_committed(
            &rec.task_id,
            format!("Operator requested turn interrupt on '{node_id}' (preserving session)"),
            now,
        );
        Ok(rec)
    }

    pub fn apply_terminal_snapshot(
        &self,
        caller_node_id: &str,
        task_id: &str,
        screen: String,
        osc_status: Option<String>,
        _ts_ms: u64,
    ) -> Result<(), String> {
        self.apply_attempt_snapshot(caller_node_id, task_id, None, screen, osc_status)
    }

    pub(super) fn apply_attempt_snapshot(
        &self,
        caller_node_id: &str,
        task_id: &str,
        attempt: Option<TaskAttempt>,
        mut screen: String,
        osc_status: Option<String>,
    ) -> Result<(), String> {
        let Some(mut rec) = self.storage.get_task(task_id)? else {
            return Ok(());
        };
        if rec.assigned_node_id.as_deref() != Some(caller_node_id)
            || rec.resident_release().is_some()
            || (rec.req.is_resident() && attempt.is_none())
            || attempt.is_some_and(|a| a != rec.attempt())
        {
            return Ok(());
        }
        const MAX_SCREEN_BYTES: usize = 32 * 1024;
        if screen.len() > MAX_SCREEN_BYTES {
            let mut cut = MAX_SCREEN_BYTES;
            while !screen.is_char_boundary(cut) && cut > 0 {
                cut -= 1;
            }
            screen.truncate(cut);
            screen.push_str("\n...[truncated]");
        }
        // This is a receipt cursor, not the node's wall clock. Two frames may
        // arrive in one millisecond or after a clock correction.
        let previous = rec.session.as_ref().and_then(|s| s.last_screen_at_ms);
        let now = self
            .clock
            .now_ms()
            .max(previous.map_or(0, |t| t.saturating_add(1)));
        let default_mode = match &rec.req.payload {
            TaskPayload::AgentDispatch { session_mode, .. } => *session_mode,
            _ => AgentSessionMode::HeadlessResume,
        };
        match &mut rec.session {
            Some(s) => {
                s.last_screen = Some(screen);
                s.last_screen_at_ms = Some(now);
            }
            None => {
                rec.session = Some(AgentSessionHandle {
                    mode: default_mode,
                    resident_release: None,
                    session_id: None,
                    node_id: caller_node_id.to_string(),
                    turn_count: 0,
                    pending_question: None,
                    follow_up_prompt: None,
                    last_screen: Some(screen),
                    last_screen_at_ms: Some(now),
                });
            }
        }
        rec.updated_at_ms = now;
        self.storage.upsert_task(&rec)?;
        let status_note = osc_status
            .filter(|s| !s.is_empty())
            .map(|s| format!(" (status: {s})"))
            .unwrap_or_default();
        self.log_committed(
            task_id,
            format!("Captured on-demand terminal snapshot{status_note}"),
            now,
        );
        Ok(())
    }
}
