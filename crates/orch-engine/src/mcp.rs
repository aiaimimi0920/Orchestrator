use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_mcp::McpBackend;
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> McpBackend for OrchestratorEngine<S, N, C> {
    fn list_nodes(&self) -> Result<Vec<NodeProfile>, String> {
        self.storage.list_nodes(false)
    }

    fn list_tasks(&self, limit: usize) -> Result<Vec<TaskRecord>, String> {
        self.storage.list_recent_tasks(limit)
    }

    fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String> {
        self.storage.get_task(task_id)
    }

    fn get_task_events(&self, task_id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, String> {
        self.storage.get_events(task_id, after_seq)
    }

    fn dispatch_task(&self, req: SubmitTaskRequest) -> Result<TaskRecord, String> {
        self.submit_task_with_workflow(req, None)
    }

    fn submit_workflow_dag(
        &self,
        req: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String> {
        self.submit_workflow_dag_internal(req)
    }

    fn approve_task(&self, task_id: &str, req: ApproveTaskRequest) -> Result<TaskRecord, String> {
        self.approve_task_internal(task_id, req)
    }

    fn cancel_task(&self, task_id: &str) -> Result<bool, String> {
        let Some(mut rec) = self.storage.get_task(task_id)? else {
            return Ok(false);
        };
        if rec.state.is_terminal() {
            return Ok(false);
        }
        let was_active = matches!(rec.state, TaskState::Dispatched | TaskState::Running);
        rec.state = TaskState::Cancelled;
        rec.updated_at_ms = self.clock.now_ms();
        self.storage.upsert_task(&rec)?;
        if let Some(ref nid) = rec.assigned_node_id {
            if was_active {
                self.adjust_node_active_tasks(nid, -1);
            }
            let _ = self.signals.send_to_node(
                nid,
                &HubToNodeFrame::CancelTask {
                    task_id: task_id.to_string(),
                },
            );
        }
        let _ = self.advance_dag_dependents(task_id, TaskState::Cancelled);
        let _ = self.drain_pending_queue();
        Ok(true)
    }

    fn list_accounts(&self) -> Result<Vec<AccountSummary>, String> {
        let now = self.clock.now_ms();
        Ok(self
            .storage
            .list_accounts(None)?
            .into_iter()
            .map(|mut a| {
                a.refresh_time_windows(now);
                a.to_summary()
            })
            .collect())
    }

    fn acquire_lease(&self, req: AcquireLeaseRequest) -> Result<ShortLivedLeaseGrant, String> {
        self.acquire_lease_sync(req)
    }

    fn report_account_cooldown(
        &self,
        req: ReportAccountCooldownRequest,
    ) -> Result<AccountSummary, String> {
        self.report_cooldown(req)
    }
}
