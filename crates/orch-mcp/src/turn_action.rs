use super::*;
use crate::tools::wrap_tool_result;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpTurnActionArgs {
    task_id: String,
    expected: TurnTarget,
    action: TurnAction,
}

pub(super) fn schema() -> Value {
    json!({
        "name": "tasks_turn_action",
        "description": "Execute a conditional task control action (approve, reply, interrupt, terminal, cancel, release, review) guarded by the exact TurnTarget snapshot observed via tasks_status. Rejects stale state/attempt/question with 409 instead of overwriting concurrent updates.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["task_id", "expected", "action"],
            "properties": {
                "task_id": { "type": "string" },
                "expected": {
                    "type": "object",
                    "required": ["task_id", "created_at_ms", "state", "attempt", "assigned_node_id", "session_id", "pending_question"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "created_at_ms": { "type": "integer", "minimum": 0 },
                        "state": { "type": "string" },
                        "attempt": {
                            "type": "object",
                            "required": ["turn_count", "retry_count"],
                            "properties": {
                                "turn_count": { "type": "integer", "minimum": 0 },
                                "retry_count": { "type": "integer", "minimum": 0 }
                            }
                        },
                        "assigned_node_id": { "type": ["string", "null"] },
                        "session_id": { "type": ["string", "null"] },
                        "pending_question": { "type": ["string", "null"] },
                        "resident_release": { "type": ["string", "null"] }
                    }
                },
                "action": {
                    "type": "object",
                    "required": ["kind"],
                    "properties": {
                        "kind": {
                            "type": "string",
                            "enum": ["approve", "reply", "interrupt", "terminal", "cancel", "release", "review"]
                        }
                    }
                }
            }
        }
    })
}

pub(super) fn handle<B: McpBackend>(
    backend: &B,
    scopes: &[McpScope],
    id: Value,
    args: Value,
) -> JsonRpcResponse {
    // TurnTarget compares and returns pending_question, session_id, and assigned_node_id;
    // never allow write-only or approve-only tokens to probe private task state via 409.
    if !has_scope(scopes, &McpScope::TasksRead) {
        return JsonRpcResponse::err(id, -32003, "missing scope: tasks_read");
    }
    let input: McpTurnActionArgs = match serde_json::from_value(args) {
        Ok(parsed) => parsed,
        Err(e) => {
            return JsonRpcResponse::err(id, -32602, format!("invalid turn_action spec: {e}"))
        }
    };
    if !orch_protocol::valid_task_id(&input.task_id) {
        return JsonRpcResponse::err(id, -32602, "invalid task_id");
    }
    match &input.action {
        TurnAction::Approve { .. } => {
            if !has_scope(scopes, &McpScope::TasksApprove) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_approve");
            }
        }
        TurnAction::Reply { .. } => {
            if !may_delegate_agent(scopes) {
                return JsonRpcResponse::err(
                    id,
                    -32003,
                    "missing scope: agent delegation requires nodes_read, tasks_read and tasks_write",
                );
            }
            if !has_scope(scopes, &McpScope::AccountsLease) {
                match backend.get_task(&input.task_id) {
                    Ok(Some(task)) if !task.req.resource_leases.is_empty() => {
                        return JsonRpcResponse::err(id, -32003, "missing scope: accounts_lease");
                    }
                    Err(e) => return JsonRpcResponse::err(id, -32000, e),
                    Ok(None) => return JsonRpcResponse::err(id, -32004, "task not found"),
                    _ => {}
                }
            }
        }
        TurnAction::Interrupt {}
        | TurnAction::Terminal { .. }
        | TurnAction::Cancel {}
        | TurnAction::Release {}
        | TurnAction::Review { .. } => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
        }
    }
    wrap_tool_result(
        id,
        backend.apply_turn_action(
            &input.task_id,
            TurnActionRequest {
                expected: input.expected,
                action: input.action,
            },
        ),
    )
}
