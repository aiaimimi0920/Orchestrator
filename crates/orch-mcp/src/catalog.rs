use super::*;

pub(super) fn build_tool_catalog(category: &str, granted: &[McpScope]) -> Vec<Value> {
    let mut tools = Vec::new();
    if (category == "all" || category == "nodes") && has_scope(granted, &McpScope::NodesRead) {
        tools.push(json!({
            "name": "nodes_list",
            "description": "List all authenticated worker computers, their OS/hardware tags, primary project worktrees, installed coding agents (Codex, Claude Code, Gemini CLI), and local apps (Loom, Beaver, Generic).",
            "inputSchema": { "type": "object", "properties": {} }
        }));
    }
    if category == "all" || category == "tasks" {
        if has_scope(granted, &McpScope::TasksWrite) {
            tools.push(json!({
                "name": "tasks_dispatch",
                "description": "Route and dispatch a build/test command, coding agent session, or local app action across worker computers using locality-first soft affinity, optional DAG dependencies, retries, and approval gates.",
                "inputSchema": {
                    "type": "object",
                    "required": ["title", "payload"],
                    "properties": {
                        "title": { "type": "string" },
                        "project_id": { "type": "string" },
                        "pinned_node_id": { "type": "string" },
                        "affinity": { "type": "string", "enum": ["prefer_local", "pin_local_only", "any_capable"] },
                        "required_os": { "type": "string", "enum": ["windows", "linux", "macos"] },
                        "required_tags": { "type": "array", "items": { "type": "string" } },
                        "depends_on": { "type": "array", "items": { "type": "string" } },
                        "requires_approval": { "type": "boolean" },
                        "max_retries": { "type": "integer" },
                        "timeout_secs": { "type": "integer" },
                        "payload": { "type": "object" }
                    }
                }
            }));
            tools.push(json!({
                "name": "workflows_submit_dag",
                "description": "Validate dependencies before submitting a multi-step DAG pipeline across worker machines and agents.",
                "inputSchema": {
                    "type": "object",
                    "required": ["workflow_name", "steps"],
                    "properties": {
                        "workflow_name": { "type": "string" },
                        "steps": { "type": "array", "items": { "type": "object" } }
                    }
                }
            }));
        }
        if has_scope(granted, &McpScope::TasksApprove) {
            tools.push(json!({
                "name": "tasks_approve",
                "description": "Approve or reject a task paused at a human-in-the-loop approval gate.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id", "approved"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "approved": { "type": "boolean" },
                        "reason": { "type": "string" }
                    }
                }
            }));
        }
        if has_scope(granted, &McpScope::TasksRead) {
            tools.push(json!({
                "name": "tasks_status",
                "description": "Inspect task routing decision, execution state, and incremental stdout/stderr/agent events.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "after_seq": { "type": "integer" }
                    }
                }
            }));
            tools.push(json!({
                "name": "tasks_list",
                "description": "List recent tasks managed by the Orchestrator control plane.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "limit": { "type": "integer" } }
                }
            }));
        }
        if has_scope(granted, &McpScope::TasksWrite) {
            tools.push(json!({
                "name": "tasks_cancel",
                "description": "Cancel a queued or running task and terminate its remote subprocess.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id"],
                    "properties": { "task_id": { "type": "string" } }
                }
            }));
        }
    }
    if category == "all" || category == "accounts" {
        if has_scope(granted, &McpScope::AccountsRead) {
            tools.push(json!({
                "name": "accounts_list_pools",
                "description": "List pooled platform accounts (Google, Google Drive, Cloudflare) with quota headroom and cooldown status.",
                "inputSchema": { "type": "object", "properties": {} }
            }));
        }
        if has_scope(granted, &McpScope::AccountsLease) {
            tools.push(json!({
                "name": "accounts_acquire_lease",
                "description": "Acquire a short-lived scoped access token or R2 presigned URL from the encrypted Cloudflare credential pool.",
                "inputSchema": {
                    "type": "object",
                    "required": ["provider", "scopes", "ttl_secs"],
                    "properties": {
                        "provider": { "type": "string", "enum": ["google", "google_drive", "cloudflare", "generic_o_auth"] },
                        "scopes": { "type": "array", "items": { "type": "string" } },
                        "task_id": { "type": "string" },
                        "object_key": { "type": "string" },
                        "ttl_secs": { "type": "integer" }
                    }
                }
            }));
            tools.push(json!({
                "name": "accounts_report_cooldown",
                "description": "Report an HTTP 429 rate-limit cooldown or revoked status on a pooled account so subsequent leases automatically fail over.",
                "inputSchema": {
                    "type": "object",
                    "required": ["account_id", "cooldown_secs"],
                    "properties": {
                        "account_id": { "type": "string" },
                        "cooldown_secs": { "type": "integer" },
                        "mark_unhealthy": { "type": "boolean" },
                        "reason": { "type": "string" }
                    }
                }
            }));
        }
    }
    tools
}
