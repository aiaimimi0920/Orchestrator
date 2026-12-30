use crate::submission::{Domain, Error};
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_mcp::McpBackend;
use orch_mcp::{handle_authorized_request, JsonRpcRequest, JsonRpcResponse, SubmissionBackend};
use orch_protocol::*;
use orch_vault::{constant_time_token_eq, AttemptGrant};
use serde_json::json;

enum Authority {
    Admin,
    Share(McpClient),
    Agent(AttemptGrant),
    Question(AttemptGrant),
}

struct Admissions<'a, S: HubStorage, N: NodeSignalSink, C: EntropyClock> {
    hub: &'a OrchestratorEngine<S, N, C>,
    domain: Domain,
}

fn submission_error(err: Error) -> String {
    let (status, message) = err.response();
    // Validation errors can include internal route and storage details.
    let message = if status == 422 {
        "submission rejected"
    } else {
        message
    };
    format!("submission {status}: {message}")
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> SubmissionBackend
    for Admissions<'_, S, N, C>
{
    fn supports_builds(&self) -> bool {
        !matches!(self.domain, Domain::Agent { .. }) && self.hub.storage.build_store().is_some()
    }

    fn build(&self, name: &str, args: serde_json::Value) -> Result<serde_json::Value, String> {
        let principal = match &self.domain {
            Domain::Owner => "owner",
            Domain::Client(id) => id,
            Domain::Agent { .. } => return Err("build authority required".into()),
        };
        self.hub.build_service()?.tool(principal, name, args)
    }

    fn task(&self, command: TaskSubmission) -> Result<TaskSubmissionReceipt, String> {
        self.hub
            .scoped_task_submission(&self.domain, command)
            .map_err(submission_error)
    }

    fn workflow(&self, command: WorkflowSubmission) -> Result<WorkflowSubmissionReceipt, String> {
        self.hub
            .scoped_workflow_submission(&self.domain, command)
            .map_err(submission_error)
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    fn mcp_authority(&self, token: &str, admin: &str) -> Option<Authority> {
        let now = self.clock.now_ms();
        if !admin.is_empty() && constant_time_token_eq(token, admin) {
            return Some(Authority::Admin);
        }
        if let Some(grant) = self.vault.verify_agent_grant(token, now) {
            return Some(Authority::Agent(grant));
        }
        if let Some(grant) = self.vault.verify_resident_grant(token, now) {
            return Some(Authority::Question(grant));
        }
        self.vault
            .verify_mcp_share(token, now)
            .map(Authority::Share)
    }

    fn live_access(
        &self,
        authority: Authority,
    ) -> Result<Option<(Vec<McpTokenScope>, Domain)>, String> {
        Ok(match authority {
            Authority::Admin => Some((vec![McpTokenScope::Admin], Domain::Owner)),
            Authority::Share(client) => (self.storage.client_active(&client)?
                && self.clock.now_ms() < client.expires_at_ms)
                .then_some((client.scopes, Domain::Client(client.token_id))),
            Authority::Agent(grant) => {
                let Some(task) = self.storage.get_task(grant.task_id())? else {
                    return Ok(None);
                };
                (grant.matches(&task, self.clock.now_ms())
                    && matches!(task.state, TaskState::Running | TaskState::Dispatched)
                    && matches!(task.req.payload, TaskPayload::AgentDispatch { .. })
                    && !task.req.is_resident())
                .then(|| {
                    let attempt = task.attempt();
                    (
                        orch_mcp::AGENT_SCOPES.to_vec(),
                        Domain::Agent {
                            task: task.task_id,
                            created: task.created_at_ms,
                            node: task.assigned_node_id.expect("matched assigned node"),
                            attempt,
                        },
                    )
                })
            }
            Authority::Question(_) => None,
        })
    }

    pub fn verify_mcp_bearer(&self, token: &str, admin: &str) -> Option<Vec<McpTokenScope>> {
        self.live_access(self.mcp_authority(token, admin)?)
            .ok()
            .flatten()
            .map(|(scopes, _)| scopes)
    }

    /// Validate the signature before queueing for the writer. Perform the live
    /// turn check *inside* the same serialized mutation as the question.
    pub fn authenticate_mcp(
        &self,
        token: &str,
        admin: &str,
    ) -> Option<impl FnOnce(JsonRpcRequest) -> Option<JsonRpcResponse> + '_> {
        let authority = self.mcp_authority(token, admin)?;
        Some(move |req: JsonRpcRequest| {
            let Authority::Question(grant) = authority else {
                // A request can wait for the Native mutation lock or for a
                // Worker body read. Authorization must still hold at dispatch.
                return match self.live_access(authority) {
                    Ok(Some((scopes, domain))) => handle_authorized_request(
                        self,
                        &scopes,
                        req,
                        Some(&Admissions { hub: self, domain }),
                    ),
                    Ok(None) => Some(JsonRpcResponse::err(
                        req.id?,
                        -32003,
                        "inactive MCP authority",
                    )),
                    Err(_) => Some(JsonRpcResponse::err(
                        req.id?,
                        -32000,
                        "cannot verify MCP authority",
                    )),
                };
            };
            let id = req.id.clone()?;
            let denied = || {
                Some(JsonRpcResponse::err(
                    id.clone(),
                    -32003,
                    "inactive or mismatched resident question grant",
                ))
            };
            if req.jsonrpc != "2.0"
                || !(id.is_number() || id.is_string())
                || req.method != "tools/call"
                || req.params["name"] != "tasks_request_input"
                || req.params["arguments"]["task_id"] != grant.task_id()
            {
                return denied();
            }
            let Some(question) = req.params["arguments"]["question"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.chars().count() <= 2000)
            else {
                return Some(JsonRpcResponse::err(
                    id,
                    -32602,
                    "expected a question of 1..2000 characters",
                ));
            };
            let mut task = match self.storage.get_task(grant.task_id()) {
                Ok(Some(t)) => t,
                Ok(None) => return denied(),
                Err(_) => {
                    return Some(JsonRpcResponse::err(
                        id,
                        -32000,
                        "cannot verify resident task",
                    ))
                }
            };
            if !grant.matches(&task, self.clock.now_ms())
                || !task.req.is_resident()
                || !matches!(task.state, TaskState::Running | TaskState::Dispatched)
                || task
                    .session
                    .as_ref()
                    .is_none_or(|s| s.pending_question.is_some())
            {
                return denied();
            }
            // This domain never enters generic MCP dispatch or gains TasksWrite.
            // Saving the question consumes the grant in a single record write.
            task.session
                .as_mut()
                .expect("checked session")
                .pending_question = Some(question.to_owned());
            task.updated_at_ms = self.clock.now_ms();
            if self.storage.upsert_task(&task).is_err() {
                return Some(JsonRpcResponse::err(
                    id,
                    -32000,
                    "cannot save resident question",
                ));
            }
            let receipt = json!({"task_id":task.task_id,"state":task.state});
            Some(JsonRpcResponse::ok(
                id,
                json!({"isError":false,"content":[{"type":"text","text":receipt.to_string()}]}),
            ))
        })
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> McpBackend for OrchestratorEngine<S, N, C> {
    fn list_nodes(&self) -> Result<Vec<NodeProfile>, String> {
        let mut nodes = self.storage.list_nodes(false)?;
        if nodes.iter().any(|n| n.node_id.starts_with("orch-loom-")) {
            self.build_service()?.mask_inactive_loom_nodes(&mut nodes);
        }
        Ok(nodes)
    }

    fn supports_loom_domains(&self) -> bool {
        self.loom_domains_enabled
    }

    fn list_loom_domains(&self) -> Result<Vec<LoomDomainEntry>, String> {
        OrchestratorEngine::list_loom_domains(self)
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

    fn task_event_page(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: EventLimit,
    ) -> Result<EventPage, String> {
        self.storage
            .get_event_rows(task_id, after_seq, limit.fetch_rows(), limit.is_tail())
            .map(|events| limit.page(after_seq, events))
    }

    fn list_child_tasks(&self, parent_task_id: &str) -> Result<Vec<ChildTaskSummary>, String> {
        OrchestratorEngine::list_child_tasks(self, parent_task_id)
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

    fn request_task_input(
        &self,
        task_id: &str,
        req: RequestTaskInputRequest,
    ) -> Result<TaskRecord, String> {
        self.request_task_input_internal(task_id, req)
    }

    fn continue_task(&self, task_id: &str, req: ContinueTaskRequest) -> Result<TaskRecord, String> {
        self.continue_task_internal(task_id, req)
    }

    fn request_terminal_snapshot(&self, task_id: &str, lines: u32) -> Result<TaskRecord, String> {
        self.request_terminal_snapshot_internal(task_id, lines)
    }

    fn interrupt_task_turn(&self, task_id: &str) -> Result<TaskRecord, String> {
        self.interrupt_task_turn_internal(task_id)
    }

    fn apply_turn_action(
        &self,
        task_id: &str,
        req: TurnActionRequest,
    ) -> Result<TurnReceipt, String> {
        OrchestratorEngine::apply_turn_action(self, task_id, req)
            .map_err(|e| format!("turn_action {}: {}", e.status(), e.message()))
    }

    fn cancel_task(&self, task_id: &str) -> Result<bool, String> {
        self.cancel_action(task_id)
            .map_err(|e| e.message().to_owned())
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
