use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine, MAX_EVENTS_PER_TASK};
use orch_protocol::{
    CloudAppCompletionRequest, EventStreamKind, LogBatchEntry, TaskPayload, TaskRecord, TaskState,
    WorkspaceSettings,
};

pub fn is_cloud_delegated_payload(payload: &TaskPayload) -> bool {
    matches!(
        payload,
        TaskPayload::AppAction { app_id, .. }
            if app_id.trim().eq_ignore_ascii_case("easyemail")
                || app_id.trim().eq_ignore_ascii_case("neuromail")
    )
}

pub fn is_outbound_send_payload(payload: &TaskPayload) -> bool {
    let TaskPayload::AppAction { action, .. } = payload else {
        return false;
    };
    let normalized = action.trim().to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "send" | "send_email" | "reply" | "reply_email"
    ) || normalized.ends_with("_send")
        || normalized.ends_with(":send")
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn get_settings(&self) -> Result<WorkspaceSettings, String> {
        self.storage.get_workspace_settings()
    }

    pub fn update_settings(
        &self,
        settings: WorkspaceSettings,
    ) -> Result<WorkspaceSettings, String> {
        let now = self.clock.now_ms();
        self.storage.set_workspace_settings(&settings, now)?;
        Ok(settings)
    }

    pub fn complete_cloud_app_task(
        &self,
        req: CloudAppCompletionRequest,
    ) -> Result<TaskRecord, String> {
        let Some(mut task) = self.storage.get_task(&req.task_id)? else {
            return Err(format!("task not found: {}", req.task_id));
        };
        let app_id = match &task.req.payload {
            TaskPayload::AppAction { app_id, .. } => app_id.trim().to_ascii_lowercase(),
            _ => return Err("cloud completion requires an app_action task".into()),
        };
        if task.state != TaskState::Queued {
            return Ok(task);
        }
        let now = self.clock.now_ms();
        task.assigned_node_id = Some(format!("cloud:{app_id}"));
        task.state = if req.succeeded {
            TaskState::Succeeded
        } else {
            TaskState::Failed
        };
        task.exit_code = Some(if req.succeeded { 0 } else { 1 });
        task.summary = Some(orch_protocol::log_preview(req.summary.clone()));
        task.updated_at_ms = now;
        self.storage.upsert_task(&task)?;

        let mut logs = Vec::with_capacity(2);
        if let Some(output) = req.output.filter(|s| !s.trim().is_empty()) {
            logs.push(LogBatchEntry {
                stream: if req.succeeded {
                    EventStreamKind::Stdout
                } else {
                    EventStreamKind::Stderr
                },
                message: orch_protocol::log_preview(output),
                ts_ms: now,
            });
        }
        logs.push(LogBatchEntry {
            stream: EventStreamKind::System,
            message: orch_protocol::log_preview(req.summary),
            ts_ms: now,
        });
        let _ = self
            .storage
            .append_events_batch(&task.task_id, &logs, MAX_EVENTS_PER_TASK);
        self.advance_dag_dependents(&task.task_id, task.state)?;
        Ok(task)
    }
}
