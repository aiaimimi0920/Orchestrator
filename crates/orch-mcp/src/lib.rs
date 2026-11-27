//! Platform-agnostic Model Context Protocol (MCP) JSON-RPC 2.0 Server Engine.
//!
//! Supports:
//! - Tools (`nodes_list`, `tasks_dispatch`, `workflows_submit_dag`, `tasks_approve`,
//!   `tasks_status`, `tasks_list`, `tasks_cancel`, `accounts_list_pools`,
//!   `accounts_acquire_lease`, `accounts_report_cooldown`)
//! - Progressive tool disclosure (`category`: `nodes` | `tasks` | `accounts` | `all`)
//! - Resources (`orch://topology/nodes`, `orch://accounts/pools`)
//! - Prompts (`prompts/list`, `prompts/get` for multi-PC task planning)
//! - Fine-grained `McpTokenScope` authorization.

use orch_protocol::{
    AccountSummary, AcquireLeaseRequest, ApproveTaskRequest, McpTokenScope, NodeProfile,
    ReportAccountCooldownRequest, ShortLivedLeaseGrant, SubmitTaskRequest,
    SubmitWorkflowDagRequest, SubmitWorkflowDagResponse, TaskEvent, TaskRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

pub type McpScope = McpTokenScope;

pub trait McpBackend {
    fn list_nodes(&self) -> Result<Vec<NodeProfile>, String>;
    fn list_tasks(&self, limit: usize) -> Result<Vec<TaskRecord>, String>;
    fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String>;
    fn get_task_events(&self, task_id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, String>;
    fn dispatch_task(&self, req: SubmitTaskRequest) -> Result<TaskRecord, String>;
    fn submit_workflow_dag(
        &self,
        req: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String>;
    fn approve_task(&self, task_id: &str, req: ApproveTaskRequest) -> Result<TaskRecord, String>;
    fn cancel_task(&self, task_id: &str) -> Result<bool, String>;
    fn list_accounts(&self) -> Result<Vec<AccountSummary>, String>;
    fn acquire_lease(&self, req: AcquireLeaseRequest) -> Result<ShortLivedLeaseGrant, String>;
    fn report_account_cooldown(
        &self,
        req: ReportAccountCooldownRequest,
    ) -> Result<AccountSummary, String>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
}

impl JsonRpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

pub fn handle_mcp_request<B: McpBackend>(
    backend: &B,
    granted_scopes: &[McpScope],
    req: JsonRpcRequest,
) -> Option<JsonRpcResponse> {
    let id = req.id?;

    match req.method.as_str() {
        "initialize" => Some(JsonRpcResponse::ok(
            id,
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "listChanged": false },
                    "prompts": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "orchestrator-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        )),
        "ping" | "initialized" | "notifications/initialized" => {
            Some(JsonRpcResponse::ok(id, json!({})))
        }
        "tools/list" => {
            let category_filter = req
                .params
                .get("category")
                .and_then(|v| v.as_str())
                .unwrap_or("all");
            Some(JsonRpcResponse::ok(
                id,
                json!({ "tools": build_tool_catalog(category_filter, granted_scopes) }),
            ))
        }
        "prompts/list" => Some(JsonRpcResponse::ok(
            id,
            json!({
                "prompts": [
                    {
                        "name": "plan_multi_pc_workflow",
                        "description": "Inspect online computers and synthesize a locality-first multi-step DAG workflow.",
                        "arguments": [
                            { "name": "project_id", "description": "Target project name", "required": true },
                            { "name": "goal", "description": "High-level engineering goal", "required": true }
                        ]
                    }
                ]
            }),
        )),
        "prompts/get" => {
            let project_id = req
                .params
                .pointer("/arguments/project_id")
                .and_then(|v| v.as_str())
                .unwrap_or("MyProject");
            let goal = req
                .params
                .pointer("/arguments/goal")
                .and_then(|v| v.as_str())
                .unwrap_or("Build and verify");
            Some(JsonRpcResponse::ok(
                id,
                json!({
                    "description": "Locality-first multi-machine orchestration prompt",
                    "messages": [{
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!(
                                "First call `nodes_list` to inspect which machine holds the primary worktree for `{project_id}` and which coding agents are installed. Then submit a DAG via `workflows_submit_dag` to accomplish: {goal}. Prefer `prefer_local` affinity so code, assets, and builds stay on the primary machine unless OS/load constraints require cross-node fallback."
                            )
                        }
                    }]
                }),
            ))
        }
        "resources/list" => Some(JsonRpcResponse::ok(
            id,
            json!({
                "resources": [
                    {
                        "uri": "orch://topology/nodes",
                        "name": "Authenticated Worker Machines",
                        "mimeType": "application/json",
                        "description": "Live inventory of paired PCs, workspaces, agents, and local apps."
                    },
                    {
                        "uri": "orch://accounts/pools",
                        "name": "Reusable Platform Account Pools",
                        "mimeType": "application/json",
                        "description": "Google, Google Drive, and Cloudflare pooled accounts, quotas, and cooldowns."
                    }
                ]
            }),
        )),
        "resources/read" => {
            let uri = req
                .params
                .get("uri")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            match uri {
                "orch://topology/nodes" => {
                    if !has_scope(granted_scopes, &McpScope::NodesRead) {
                        return Some(JsonRpcResponse::err(
                            id,
                            -32003,
                            "missing scope: nodes_read",
                        ));
                    }
                    match backend.list_nodes() {
                        Ok(nodes) => Some(JsonRpcResponse::ok(
                            id,
                            json!({
                                "contents": [{
                                    "uri": uri,
                                    "mimeType": "application/json",
                                    "text": serde_json::to_string_pretty(&nodes).unwrap_or_default()
                                }]
                            }),
                        )),
                        Err(e) => Some(JsonRpcResponse::err(id, -32000, e)),
                    }
                }
                "orch://accounts/pools" => {
                    if !has_scope(granted_scopes, &McpScope::AccountsRead) {
                        return Some(JsonRpcResponse::err(
                            id,
                            -32003,
                            "missing scope: accounts_read",
                        ));
                    }
                    match backend.list_accounts() {
                        Ok(accs) => Some(JsonRpcResponse::ok(
                            id,
                            json!({
                                "contents": [{
                                    "uri": uri,
                                    "mimeType": "application/json",
                                    "text": serde_json::to_string_pretty(&accs).unwrap_or_default()
                                }]
                            }),
                        )),
                        Err(e) => Some(JsonRpcResponse::err(id, -32000, e)),
                    }
                }
                _ => Some(JsonRpcResponse::err(
                    id,
                    -32602,
                    format!("unknown resource uri: {uri}"),
                )),
            }
        }
        "tools/call" => {
            let tool_name = match req.params.get("name").and_then(|v| v.as_str()) {
                Some(n) => n,
                None => return Some(JsonRpcResponse::err(id, -32602, "missing tool 'name'")),
            };
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            Some(dispatch_tool_call(
                backend,
                granted_scopes,
                id,
                tool_name,
                args,
            ))
        }
        other => Some(JsonRpcResponse::err(
            id,
            -32601,
            format!("method not found: {other}"),
        )),
    }
}

fn dispatch_tool_call<B: McpBackend>(
    backend: &B,
    scopes: &[McpScope],
    id: Value,
    name: &str,
    args: Value,
) -> JsonRpcResponse {
    match name {
        "nodes_list" => {
            if !has_scope(scopes, &McpScope::NodesRead) {
                return JsonRpcResponse::err(id, -32003, "missing scope: nodes_read");
            }
            wrap_tool_result(id, backend.list_nodes())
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
            let after_seq = args.get("after_seq").and_then(|v| v.as_u64()).unwrap_or(0);
            match (
                backend.get_task(task_id),
                backend.get_task_events(task_id, after_seq),
            ) {
                (Ok(Some(task)), Ok(events)) => {
                    wrap_tool_result(id, Ok(json!({ "task": task_view(task), "events": events })))
                }
                (Ok(None), _) => {
                    JsonRpcResponse::err(id, -32004, format!("task not found: {task_id}"))
                }
                (Err(e), _) | (_, Err(e)) => JsonRpcResponse::err(id, -32000, e),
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
            wrap_tool_result(id, backend.dispatch_task(parsed).map(task_view))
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
            wrap_tool_result(
                id,
                backend.submit_workflow_dag(parsed).map(|mut dag| {
                    dag.tasks = dag.tasks.into_iter().map(task_view).collect();
                    dag
                }),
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
                        .map(task_view),
                ),
                Err(error) => {
                    JsonRpcResponse::err(id, -32602, format!("invalid approval: {error}"))
                }
            }
        }
        "tasks_cancel" => {
            if !has_scope(scopes, &McpScope::TasksWrite) {
                return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
            }
            let Some(task_id) = args.get("task_id").and_then(|v| v.as_str()) else {
                return JsonRpcResponse::err(id, -32602, "missing 'task_id'");
            };
            wrap_tool_result(
                id,
                backend
                    .cancel_task(task_id)
                    .map(|cancelled| json!({ "task_id": task_id, "cancelled": cancelled })),
            )
        }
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
    for grant in &mut task.granted_leases {
        grant.credential_value.clear();
    }
    task
}

fn wrap_tool_result<T: Serialize>(id: Value, res: Result<T, String>) -> JsonRpcResponse {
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

fn has_scope(granted: &[McpScope], required: &McpScope) -> bool {
    granted.iter().any(|s| s.allows(required))
}

mod catalog;
use catalog::build_tool_catalog;

#[cfg(test)]
mod tests {
    use super::*;

    struct DummyBackend;
    impl McpBackend for DummyBackend {
        fn list_nodes(&self) -> Result<Vec<NodeProfile>, String> {
            Ok(vec![])
        }
        fn list_tasks(&self, _limit: usize) -> Result<Vec<TaskRecord>, String> {
            Ok(vec![])
        }
        fn get_task(&self, _task_id: &str) -> Result<Option<TaskRecord>, String> {
            Ok(None)
        }
        fn get_task_events(
            &self,
            _task_id: &str,
            _after_seq: u64,
        ) -> Result<Vec<TaskEvent>, String> {
            Ok(vec![])
        }
        fn dispatch_task(&self, _req: SubmitTaskRequest) -> Result<TaskRecord, String> {
            Err("no nodes".into())
        }
        fn submit_workflow_dag(
            &self,
            _req: SubmitWorkflowDagRequest,
        ) -> Result<SubmitWorkflowDagResponse, String> {
            Err("no nodes".into())
        }
        fn approve_task(
            &self,
            _task_id: &str,
            req: ApproveTaskRequest,
        ) -> Result<TaskRecord, String> {
            Err(format!("received approved={}", req.approved))
        }
        fn cancel_task(&self, _task_id: &str) -> Result<bool, String> {
            Ok(false)
        }
        fn list_accounts(&self) -> Result<Vec<AccountSummary>, String> {
            Ok(vec![])
        }
        fn acquire_lease(&self, _req: AcquireLeaseRequest) -> Result<ShortLivedLeaseGrant, String> {
            Err("empty pool".into())
        }
        fn report_account_cooldown(
            &self,
            _req: ReportAccountCooldownRequest,
        ) -> Result<AccountSummary, String> {
            Err("not found".into())
        }
    }

    #[test]
    fn approval_requires_an_explicit_boolean_even_with_scope() {
        let call = |args| {
            dispatch_tool_call(
                &DummyBackend,
                &[McpScope::TasksApprove],
                json!(1),
                "tasks_approve",
                args,
            )
        };
        for args in [
            json!({"task_id":"t"}),
            json!({"task_id":"t","approved":"false"}),
            json!({"task_id":"t","approved":null}),
        ] {
            assert_eq!(call(args).error.unwrap().code, -32602);
        }
        for decision in [true, false] {
            let result = call(json!({"task_id":"t","approved":decision}))
                .result
                .unwrap();
            assert_eq!(
                result["content"][0]["text"],
                format!("received approved={decision}")
            );
        }
    }

    #[test]
    fn mcp_enforces_scopes_and_supports_prompts() {
        let backend = DummyBackend;
        let init_resp = handle_mcp_request(
            &backend,
            &[McpScope::NodesRead],
            JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: Some(json!(1)),
                method: "tools/list".into(),
                params: json!({ "category": "nodes" }),
            },
        )
        .unwrap();
        let tools = init_resp.result.unwrap()["tools"].as_array().unwrap().len();
        assert_eq!(tools, 1);

        let prompts_resp = handle_mcp_request(
            &backend,
            &[McpScope::NodesRead],
            JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: Some(json!(2)),
                method: "prompts/list".into(),
                params: json!({}),
            },
        )
        .unwrap();
        assert_eq!(
            prompts_resp.result.unwrap()["prompts"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let denied = handle_mcp_request(
            &backend,
            &[McpScope::NodesRead],
            JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: Some(json!(3)),
                method: "tools/call".into(),
                params: json!({ "name": "tasks_approve", "arguments": { "task_id": "t1", "approved": true } }),
            },
        )
        .unwrap();
        assert_eq!(denied.error.unwrap().code, -32003);
    }
}
