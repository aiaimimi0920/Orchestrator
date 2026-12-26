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
    AccountSummary, AcquireLeaseRequest, AgentRoleTemplate, ApproveTaskRequest, ChildTaskSummary,
    ContinueTaskRequest, LoomDomainEntry, McpTokenScope, NodeProfile, ReportAccountCooldownRequest,
    RequestTaskInputRequest, ShortLivedLeaseGrant, SubmitTaskRequest, SubmitWorkflowDagRequest,
    SubmitWorkflowDagResponse, TaskEvent, TaskRecord, TurnAction, TurnActionRequest, TurnReceipt,
    TurnTarget,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

pub fn is_read_only_mcp_request(req: &JsonRpcRequest) -> bool {
    if req.method != "tools/call" {
        return true;
    }
    match req.params.get("name").and_then(Value::as_str) {
        Some(
            "nodes_list" | "looms_list" | "tasks_list" | "tasks_status" | "accounts_list_pools",
        ) => true,
        Some("tasks_submit" | "workflows_submit") => req
            .params
            .get("arguments")
            .and_then(|a| a.get("action"))
            .and_then(Value::as_str)
            .is_some_and(|act| act == "lookup"),
        _ => false,
    }
}

pub type McpScope = McpTokenScope;

/// Keep issuance and submission checks tied to a single permission set.
pub const AGENT_SCOPES: &[McpScope] = &[
    McpScope::NodesRead,
    McpScope::TasksRead,
    McpScope::TasksWrite,
];

fn may_delegate_agent(granted: &[McpScope]) -> bool {
    AGENT_SCOPES.iter().all(|scope| has_scope(granted, scope))
}

pub trait McpBackend {
    fn list_nodes(&self) -> Result<Vec<NodeProfile>, String>;
    fn supports_loom_domains(&self) -> bool {
        false
    }
    fn list_loom_domains(&self) -> Result<Vec<LoomDomainEntry>, String> {
        Ok(Vec::new())
    }
    fn list_tasks(&self, limit: usize) -> Result<Vec<TaskRecord>, String>;
    fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String>;
    fn get_task_events(&self, task_id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, String>;
    fn task_event_page(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: orch_protocol::EventLimit,
    ) -> Result<orch_protocol::EventPage, String> {
        self.get_task_events(task_id, after_seq)
            .map(|events| limit.page(after_seq, events))
    }
    fn list_child_tasks(&self, _parent_task_id: &str) -> Result<Vec<ChildTaskSummary>, String> {
        Ok(Vec::new())
    }
    fn dispatch_task(&self, req: SubmitTaskRequest) -> Result<TaskRecord, String>;
    fn submit_workflow_dag(
        &self,
        req: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String>;
    fn approve_task(&self, task_id: &str, req: ApproveTaskRequest) -> Result<TaskRecord, String>;
    fn request_task_input(
        &self,
        _task_id: &str,
        _req: RequestTaskInputRequest,
    ) -> Result<TaskRecord, String> {
        Err("request_task_input not supported by this backend".into())
    }
    fn continue_task(
        &self,
        _task_id: &str,
        _req: ContinueTaskRequest,
    ) -> Result<TaskRecord, String> {
        Err("continue_task not supported by this backend".into())
    }
    fn request_terminal_snapshot(&self, _task_id: &str, _lines: u32) -> Result<TaskRecord, String> {
        Err("request_terminal_snapshot not supported by this backend".into())
    }
    fn interrupt_task_turn(&self, _task_id: &str) -> Result<TaskRecord, String> {
        Err("interrupt_task_turn not supported by this backend".into())
    }
    fn apply_turn_action(
        &self,
        _task_id: &str,
        _req: TurnActionRequest,
    ) -> Result<TurnReceipt, String> {
        Err("apply_turn_action not supported by this backend".into())
    }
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
    // Scopes alone cannot identify the owner of a recoverable submission.
    handle_authorized_request(backend, granted_scopes, req, None)
}

pub fn handle_authorized_request<B: McpBackend>(
    backend: &B,
    granted_scopes: &[McpScope],
    req: JsonRpcRequest,
    submissions: Option<&dyn SubmissionBackend>,
) -> Option<JsonRpcResponse> {
    let id = req.id?;
    if !(id.is_i64() || id.is_u64() || id.is_string()) {
        return Some(JsonRpcResponse::err(
            Value::Null,
            -32600,
            "invalid request id",
        ));
    }
    if req.jsonrpc != "2.0" || (!req.params.is_null() && !req.params.is_object()) {
        return Some(JsonRpcResponse::err(id, -32600, "invalid MCP request"));
    }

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
            let mut tools = build_tool_catalog(
                category_filter,
                granted_scopes,
                backend.supports_loom_domains(),
                submissions.is_some(),
            );
            if matches!(category_filter, "all" | "builds")
                && builds::allowed(submissions, granted_scopes)
            {
                tools.extend(builds::catalog());
            }
            Some(JsonRpcResponse::ok(id, json!({"tools":tools})))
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
            let workflow_tool = if submissions.is_some() {
                "`workflows_submit` with a fresh random 32-character lowercase hex key; if the response is lost, look up the same key"
            } else {
                "`workflows_submit_dag`"
            };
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
                                "First call `nodes_list` to inspect which machine holds the primary worktree for `{project_id}` and which coding agents are installed. Then submit a DAG via {workflow_tool} to accomplish: {goal}. Prefer `prefer_local` affinity so code, assets, and builds stay on the primary machine unless OS/load constraints require cross-node fallback."
                            )
                        }
                    }]
                }),
            ))
        }
        "resources/list" => {
            let mut resources = vec![
                json!({
                    "uri": "orch://topology/nodes",
                    "name": "Authenticated Worker Machines",
                    "mimeType": "application/json",
                    "description": "Live inventory of paired PCs, workspaces, agents, and local apps."
                }),
                json!({
                    "uri": "orch://accounts/pools",
                    "name": "Reusable Platform Account Pools",
                    "mimeType": "application/json",
                    "description": "Google, Google Drive, and Cloudflare pooled accounts, quotas, and cooldowns."
                }),
                json!({
                    "uri": "orch://templates/roles",
                    "name": "Built-in Coding Agent Role Templates",
                    "mimeType": "application/json",
                    "description": "Herdr-style specialized role presets (reviewer, investigator, implementer, verifier)."
                }),
            ];
            resources.retain(|resource| match resource["uri"].as_str() {
                Some("orch://topology/nodes") => has_scope(granted_scopes, &McpScope::NodesRead),
                Some("orch://accounts/pools") => has_scope(granted_scopes, &McpScope::AccountsRead),
                Some("orch://templates/roles") => {
                    has_scope(granted_scopes, &McpScope::TasksRead)
                        || has_scope(granted_scopes, &McpScope::TasksWrite)
                }
                _ => false,
            });
            if backend.supports_loom_domains() && has_scope(granted_scopes, &McpScope::NodesRead) {
                resources.push(json!({
                    "uri": "orch://topology/looms",
                    "name": "Enrolled Loom Domains (Read-Only)",
                    "mimeType": "application/json",
                    "description": "Read-only Loom registration records and device/app resource catalogs for this account."
                }));
            }
            Some(JsonRpcResponse::ok(id, json!({ "resources": resources })))
        }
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
                "orch://topology/looms" if backend.supports_loom_domains() => {
                    if !has_scope(granted_scopes, &McpScope::NodesRead) {
                        return Some(JsonRpcResponse::err(
                            id,
                            -32003,
                            "missing scope: nodes_read",
                        ));
                    }
                    match backend.list_loom_domains() {
                        Ok(looms) => Some(JsonRpcResponse::ok(
                            id,
                            json!({
                                "contents": [{
                                    "uri": uri,
                                    "mimeType": "application/json",
                                    "text": serde_json::to_string_pretty(&looms).unwrap_or_default()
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
                "orch://templates/roles" => {
                    if !has_scope(granted_scopes, &McpScope::TasksRead)
                        && !has_scope(granted_scopes, &McpScope::TasksWrite)
                    {
                        return Some(JsonRpcResponse::err(
                            id,
                            -32003,
                            "missing scope: tasks_read",
                        ));
                    }
                    let roles = [
                        AgentRoleTemplate::Reviewer,
                        AgentRoleTemplate::Investigator,
                        AgentRoleTemplate::Implementer,
                        AgentRoleTemplate::Verifier,
                    ]
                    .into_iter()
                    .map(|r| json!({ "role": r.as_str(), "instructions": r.instructions() }))
                    .collect::<Vec<_>>();
                    Some(JsonRpcResponse::ok(
                        id,
                        json!({
                            "contents": [{
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": serde_json::to_string_pretty(&roles).unwrap_or_default()
                            }]
                        }),
                    ))
                }
                _ => Some(JsonRpcResponse::err(
                    id,
                    -32602,
                    format!("unknown resource uri: {uri}"),
                )),
            }
        }
        "tools/call" => {
            let mut params = match req.params {
                Value::Object(map) => map,
                _ => serde_json::Map::new(),
            };
            let Some(Value::String(tool_name)) = params.remove("name") else {
                return Some(JsonRpcResponse::err(id, -32602, "missing tool 'name'"));
            };
            let args = params
                .remove("arguments")
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
            if builds::known(&tool_name) {
                return Some(builds::call(
                    submissions,
                    granted_scopes,
                    id,
                    &tool_name,
                    args,
                ));
            }
            if matches!(tool_name.as_str(), "tasks_submit" | "workflows_submit") {
                return Some(submission::call(
                    submissions,
                    granted_scopes,
                    id,
                    &tool_name,
                    args,
                ));
            }
            Some(dispatch_tool_call(
                backend,
                granted_scopes,
                id,
                &tool_name,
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

mod builds;
mod submission;
pub use submission::SubmissionBackend;
mod tools;
use tools::dispatch_tool_call;

fn has_scope(granted: &[McpScope], required: &McpScope) -> bool {
    granted.iter().any(|s| s.allows(required))
}

mod catalog;
mod turn_action;
use catalog::build_tool_catalog;

#[cfg(test)]
mod tests;
