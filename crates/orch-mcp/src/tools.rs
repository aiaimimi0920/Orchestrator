use super::*;

pub(super) fn dispatch_denial(
    scopes: &[McpScope],
    task: &SubmitTaskRequest,
) -> Option<&'static str> {
    if !task.resource_leases.is_empty() && !has_scope(scopes, &McpScope::AccountsLease) {
        return Some("missing scope: accounts_lease");
    }
    if matches!(
        task.payload,
        orch_protocol::TaskPayload::AgentDispatch { .. }
    ) && !may_delegate_agent(scopes)
    {
        return Some(
            "missing scope: agent delegation requires nodes_read, tasks_read and tasks_write",
        );
    }
    None
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum MutationReceipt {
    Full(Box<TaskRecord>),
    Redacted {
        task_id: String,
        state: orch_protocol::TaskState,
    },
}

pub(super) fn mutation_receipt(task: TaskRecord, scopes: &[McpScope]) -> MutationReceipt {
    if has_scope(scopes, &McpScope::TasksRead) {
        MutationReceipt::Full(Box::new(task_view(task)))
    } else {
        // Never expose an existing prompt, screen, summary, worktree or lease
        // through a write or approval permission. Use a positive field list.
        MutationReceipt::Redacted {
            task_id: task.task_id,
            state: task.state,
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum WorkflowReceipt {
    Full {
        workflow_id: String,
        workflow_name: String,
        step_task_ids: std::collections::BTreeMap<String, String>,
        tasks: Vec<MutationReceipt>,
    },
    RedactedLookup {
        workflow_id: String,
        tasks: Vec<MutationReceipt>,
    },
}

pub(super) fn workflow_receipt(
    dag: SubmitWorkflowDagResponse,
    scopes: &[McpScope],
    lookup: bool,
) -> WorkflowReceipt {
    let tasks = dag
        .tasks
        .into_iter()
        .map(|t| mutation_receipt(t, scopes))
        .collect::<Vec<_>>();
    if lookup && !has_scope(scopes, &McpScope::TasksRead) {
        // A lookup does not supply names. They can contain private text.
        return WorkflowReceipt::RedactedLookup {
            workflow_id: dag.workflow_id,
            tasks,
        };
    }
    WorkflowReceipt::Full {
        workflow_id: dag.workflow_id,
        workflow_name: dag.workflow_name,
        step_task_ids: dag.step_task_ids,
        tasks,
    }
}

pub(super) fn dispatch_tool_call<B: McpBackend>(
    backend: &B,
    scopes: &[McpScope],
    id: Value,
    name: &str,
    args: Value,
) -> JsonRpcResponse {
    if !args.is_object() {
        return JsonRpcResponse::err(id, -32602, "tool arguments must be an object");
    }
    match name {
        "nodes_list" => {
            if !has_scope(scopes, &McpScope::NodesRead) {
                return JsonRpcResponse::err(id, -32003, "missing scope: nodes_read");
            }
            wrap_tool_result(id, backend.list_nodes())
        }
        "looms_list" if backend.supports_loom_domains() => {
            if !has_scope(scopes, &McpScope::NodesRead) {
                return JsonRpcResponse::err(id, -32003, "missing scope: nodes_read");
            }
            wrap_tool_result(id, backend.list_loom_domains())
        }
        "tasks_list" => {
            if !has_scope(scopes, &McpScope::TasksRead) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_read");
            }
            let limit = match args.get("limit") {
                None => 20,
                Some(n) => match n.as_u64() {
                    Some(n) => n.clamp(1, 200) as usize,
                    None => {
                        return JsonRpcResponse::err(
                            id,
                            -32602,
                            "limit must be a non-negative integer",
                        )
                    }
                },
            };
            wrap_tool_result(
                id,
                backend
                    .list_tasks(limit)
                    .map(|tasks| tasks.into_iter().map(task_view).collect::<Vec<_>>()),
            )
        }
        "tasks_status" => {
            if !has_scope(scopes, &McpScope::TasksRead) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_read");
            }
            let Some(task_id) = args.get("task_id").and_then(|v| v.as_str()) else {
                return JsonRpcResponse::err(id, -32602, "missing 'task_id'");
            };
            let after_seq = match args.get("after_seq") {
                None => 0,
                Some(n) => match n.as_u64() {
                    Some(n) => n,
                    None => {
                        return JsonRpcResponse::err(
                            id,
                            -32602,
                            "after_seq must be a non-negative integer",
                        )
                    }
                },
            };
            let limit = args
                .get("limit")
                .map_or(orch_protocol::EventLimit::MAX, |value| {
                    value.as_u64().unwrap_or(0)
                });
            let limit = match orch_protocol::EventLimit::parse(limit) {
                Ok(n) => n,
                Err(e) => return JsonRpcResponse::err(id, -32602, e),
            };
            match (
                backend.get_task(task_id),
                backend.task_event_page(task_id, after_seq, limit),
                backend.list_child_tasks(task_id),
            ) {
                (Ok(Some(task)), Ok(page), Ok(children)) => {
                    #[derive(Serialize)]
                    struct TaskStatusView {
                        task: TaskRecord,
                        events: Vec<TaskEvent>,
                        events_more: bool,
                        next_after_seq: u64,
                        children: Vec<ChildTaskSummary>,
                    }
                    wrap_tool_result(
                        id,
                        Ok(TaskStatusView {
                            task: task_view(task),
                            events: page.events,
                            events_more: page.more,
                            next_after_seq: page.next,
                            children,
                        }),
                    )
                }
                (Ok(None), _, _) => {
                    JsonRpcResponse::err(id, -32004, format!("task not found: {task_id}"))
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => {
                    JsonRpcResponse::err(id, -32000, e)
                }
            }
        }
        "tasks_dispatch" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            let parsed: SubmitTaskRequest = match serde_json::from_value(args) {
                Ok(r) => r,
                Err(e) => {
                    return JsonRpcResponse::err(id, -32602, format!("invalid task spec: {e}"))
                }
            };
            if let Some(reason) = dispatch_denial(scopes, &parsed) {
                return JsonRpcResponse::err(id, -32003, reason);
            }
            wrap_tool_result(
                id,
                backend
                    .dispatch_task(parsed)
                    .map(|t| mutation_receipt(t, scopes)),
            )
        }
        "workflows_submit_dag" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            let parsed: SubmitWorkflowDagRequest = match serde_json::from_value(args) {
                Ok(r) => r,
                Err(e) => {
                    return JsonRpcResponse::err(id, -32602, format!("invalid DAG spec: {e}"))
                }
            };
            if let Some(reason) = parsed
                .steps
                .iter()
                .find_map(|step| dispatch_denial(scopes, &step.task))
            {
                return JsonRpcResponse::err(id, -32003, reason);
            }
            wrap_tool_result(
                id,
                backend
                    .submit_workflow_dag(parsed)
                    .map(|dag| workflow_receipt(dag, scopes, false)),
            )
        }
        "tasks_approve" => {
            if !has_scope(scopes, &McpScope::TasksApprove) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_approve");
            }
            #[derive(Deserialize)]
            struct Approval {
                task_id: String,
                #[serde(flatten)]
                decision: ApproveTaskRequest,
            }
            match serde_json::from_value::<Approval>(args) {
                Ok(input) => wrap_tool_result(
                    id,
                    backend
                        .approve_task(&input.task_id, input.decision)
                        .map(|t| mutation_receipt(t, scopes)),
                ),
                Err(error) => {
                    JsonRpcResponse::err(id, -32602, format!("invalid approval: {error}"))
                }
            }
        }
        "tasks_request_input" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            #[derive(Deserialize)]
            struct InputReq {
                task_id: String,
                question: String,
            }
            match serde_json::from_value::<InputReq>(args) {
                Ok(input) => wrap_tool_result(
                    id,
                    backend
                        .request_task_input(
                            &input.task_id,
                            RequestTaskInputRequest {
                                question: input.question,
                            },
                        )
                        .map(|t| mutation_receipt(t, scopes)),
                ),
                Err(e) => JsonRpcResponse::err(id, -32602, format!("invalid input request: {e}")),
            }
        }
        "tasks_reply" => {
            if !may_delegate_agent(scopes) {
                return JsonRpcResponse::err(id, -32003, "missing scope: agent delegation requires nodes_read, tasks_read and tasks_write");
            }
            #[derive(Deserialize)]
            struct ReplyReq {
                task_id: String,
                message: String,
            }
            match serde_json::from_value::<ReplyReq>(args) {
                Ok(input) => {
                    // A follow-up executes the original immutable resource requirements.
                    if !has_scope(scopes, &McpScope::AccountsLease) {
                        match backend.get_task(&input.task_id) {
                            Ok(Some(task)) if !task.req.resource_leases.is_empty() => {
                                return JsonRpcResponse::err(
                                    id,
                                    -32003,
                                    "missing scope: accounts_lease",
                                )
                            }
                            Err(e) => return JsonRpcResponse::err(id, -32000, e),
                            Ok(None) => return JsonRpcResponse::err(id, -32004, "task not found"),
                            _ => {}
                        }
                    }
                    wrap_tool_result(
                        id,
                        backend
                            .continue_task(
                                &input.task_id,
                                ContinueTaskRequest {
                                    message: input.message,
                                },
                            )
                            .map(task_view),
                    )
                }
                Err(e) => JsonRpcResponse::err(id, -32602, format!("invalid reply request: {e}")),
            }
        }
        "tasks_terminal_read" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            let Some(task_id) = args.get("task_id").and_then(|v| v.as_str()) else {
                return JsonRpcResponse::err(id, -32602, "missing 'task_id'");
            };
            let lines = match args.get("lines") {
                None => 80,
                Some(n) => match n.as_u64().and_then(|n| u32::try_from(n).ok()) {
                    Some(n) => n,
                    None => {
                        return JsonRpcResponse::err(
                            id,
                            -32602,
                            "lines must be an unsigned 32-bit integer",
                        )
                    }
                },
            };
            wrap_tool_result(
                id,
                backend
                    .request_terminal_snapshot(task_id, lines)
                    .map(|t| mutation_receipt(t, scopes)),
            )
        }
        "tasks_interrupt" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            let Some(task_id) = args.get("task_id").and_then(|v| v.as_str()) else {
                return JsonRpcResponse::err(id, -32602, "missing 'task_id'");
            };
            wrap_tool_result(
                id,
                backend
                    .interrupt_task_turn(task_id)
                    .map(|t| mutation_receipt(t, scopes)),
            )
        }
        "tasks_cancel" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            let Some(task_id) = args.get("task_id").and_then(|v| v.as_str()) else {
                return JsonRpcResponse::err(id, -32602, "missing 'task_id'");
            };
            #[derive(Serialize)]
            struct CancelReceipt<'a> {
                task_id: &'a str,
                cancelled: bool,
            }
            wrap_tool_result(
                id,
                backend
                    .cancel_task(task_id)
                    .map(|cancelled| CancelReceipt { task_id, cancelled }),
            )
        }
        "tasks_turn_action" => turn_action::handle(backend, scopes, id, args),
        "accounts_list_pools" => {
            if !has_scope(scopes, &McpScope::AccountsRead) {
                return JsonRpcResponse::err(id, -32003, "missing scope: accounts_read");
            }
            wrap_tool_result(id, backend.list_accounts())
        }
        "accounts_acquire_lease" => {
            if !has_scope(scopes, &McpScope::AccountsLease) {
                return JsonRpcResponse::err(id, -32003, "missing scope: accounts_lease");
            }
            let parsed: AcquireLeaseRequest = match serde_json::from_value(args) {
                Ok(r) => r,
                Err(e) => {
                    return JsonRpcResponse::err(id, -32602, format!("invalid lease spec: {e}"))
                }
            };
            wrap_tool_result(id, backend.acquire_lease(parsed))
        }
        "accounts_report_cooldown" => {
            if !has_scope(scopes, &McpScope::AccountsLease) {
                return JsonRpcResponse::err(id, -32003, "missing scope: accounts_lease");
            }
            let parsed: ReportAccountCooldownRequest = match serde_json::from_value(args) {
                Ok(r) => r,
                Err(e) => {
                    return JsonRpcResponse::err(id, -32602, format!("invalid cooldown spec: {e}"))
                }
            };
            wrap_tool_result(id, backend.report_account_cooldown(parsed))
        }
        _ => JsonRpcResponse::err(id, -32602, format!("unknown tool: {name}")),
    }
}

/// Task inspection and dispatch receipts are not credential issuance endpoints.
fn task_view(mut task: TaskRecord) -> TaskRecord {
    task.redact_grants();
    task
}

pub(super) fn wrap_tool_result<T: Serialize>(id: Value, res: Result<T, String>) -> JsonRpcResponse {
    match res {
        Ok(val) => JsonRpcResponse::ok(
            id,
            json!({
                "content": [{
                    "type": "text",
                    "text": serde_json::to_string_pretty(&val).unwrap_or_default()
                }],
                "isError": false
            }),
        ),
        Err(err_msg) => JsonRpcResponse::ok(
            id,
            json!({
                "content": [{
                    "type": "text",
                    "text": err_msg
                }],
                "isError": true
            }),
        ),
    }
}
