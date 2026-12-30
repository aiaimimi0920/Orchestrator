use super::*;

pub(super) fn build_tool_catalog(
    category: &str,
    granted: &[McpScope],
    supports_looms: bool,
    supports_submissions: bool,
) -> Vec<Value> {
    let mut tools = Vec::new();
    if (category == "all" || category == "nodes") && has_scope(granted, &McpScope::NodesRead) {
        tools.push(json!({
            "name": "nodes_list",
            "description": "List all authenticated worker computers, their OS/hardware tags, primary project worktrees, installed coding agents (Codex, Claude Code, Gemini CLI), and local apps (Loom, Beaver, Generic).",
            "inputSchema": { "type": "object", "properties": {} }
        }));
    }
    if supports_looms
        && (category == "all" || category == "looms")
        && has_scope(granted, &McpScope::NodesRead)
    {
        tools.push(json!({
            "name": "looms_list",
            "description": "List enrolled Loom domains and read-only device/app catalogs for the current account workspace (registration and catalog only; does not authorize task execution).",
            "inputSchema": { "type": "object", "properties": {} }
        }));
    }
    if category == "all" || category == "tasks" {
        if has_scope(granted, &McpScope::TasksWrite) {
            let first = tools.len();
            tools.push(json!({
                "name": "tasks_dispatch",
                "description": "Legacy dispatch without deduplication. Agents require nodes_read and tasks_read for delegation. Explicit resource_leases require accounts_lease. Without tasks_read the receipt has only task_id and state. Supports app_action payloads for EasyEmail (app_id:\"easyemail\", actions: list_mailboxes|sync|list_messages|read_message|send_email|reply_email) and NAccount-connected Loom nodes (app_id:\"loom\", actions: status|devices|hosted_accounts|invoke). Outbound send actions execute directly by default unless workspace require_send_approval is enabled. Experimental herdr_interactive requires Codex (read-only unless role_template is implementer on a pinned, write-enabled managed Loom project), an enabled project_id, requires_approval:true, max_retries:0, no extra_args or leases; no headless fallback.",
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
                        "parent_task_id": { "type": "string" },
                        "requires_approval": { "type": "boolean" },
                        "max_retries": { "type": "integer", "minimum":0, "maximum":5, "description":"Use 0 for non-idempotent operations, including timeouts." },
                        "retry_on_disconnect": { "type":"boolean", "default":true, "description":"Allow retries when the worker disconnects and side effects are unknown. Set false to require manual verification." },
                        "resource_leases": { "type": "array", "items": { "type": "object" } },
                        "timeout_secs": { "type": "integer" },
                        "payload": { "type": "object" }
                    }
                }
            }));
            tools.push(json!({
                "name": "workflows_submit_dag",
                "description": "Legacy DAG submission without deduplication. Checks dependencies and tasks_dispatch permissions for every step.",
                "inputSchema": {
                    "type": "object",
                    "required": ["workflow_name", "steps"],
                    "properties": {
                        "workflow_name": { "type": "string" },
                        "steps": { "type": "array", "items": { "type": "object" } }
                    }
                }
            }));
            if supports_submissions {
                let task = submission_tool("tasks_submit", "task", &tools[first]["inputSchema"]);
                let dag = submission_tool(
                    "workflows_submit",
                    "workflow",
                    &tools[first + 1]["inputSchema"],
                );
                tools.splice(first..first, [task, dag]);
            }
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
                "description": "Inspect routing, state and one page of incremental events. While events_more, pass next_after_seq as after_seq.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "after_seq": { "type": "integer", "minimum": 0 },
                        "limit":{"type":"integer","minimum":1,"maximum":orch_protocol::EventLimit::MAX}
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
            if has_scope(granted, &McpScope::TasksWrite)
                || has_scope(granted, &McpScope::TasksApprove)
            {
                tools.push(turn_action::schema());
            }
        }
        if has_scope(granted, &McpScope::TasksWrite) {
            tools.push(json!({
                "name": "tasks_terminal_read",
                "description": "Request a terminal snapshot. Without tasks_read only task_id and state are returned. With tasks_read, poll tasks_status for a newer session.last_screen_at_ms than the receipt.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "lines": { "type": "integer", "minimum": 0, "maximum": 4294967295u64, "default": 80 }
                    }
                }
            }));
            tools.push(json!({
                "name": "tasks_request_input",
                "description": "Save a question for the operator. Finish the current turn successfully after this call; the task becomes awaiting_input only after the worker confirms the turn has stopped.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id", "question"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "question": { "type": "string" }
                    }
                }
            }));
            if may_delegate_agent(granted) {
                tools.push(json!({
                "name": "tasks_reply",
                "description": "Reply to a paused or completed/failed agent on its assigned node. Tasks with explicit resource_leases also require accounts_lease.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id", "message"],
                    "properties": {
                        "task_id": { "type": "string" },
                        "message": { "type": "string" }
                    }
                }
              }));
            }
            tools.push(json!({
                "name": "tasks_interrupt",
                "description": "Interrupt the active turn of a coding agent session while keeping its workspace and session alive in `awaiting_input`.",
                "inputSchema": {
                    "type": "object",
                    "required": ["task_id"],
                    "properties": { "task_id": { "type": "string" } }
                }
            }));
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
                "description": "Acquire a scoped credential with explicit non-wildcard scopes. R2 object_key requires Cloudflare and exactly snapshot:read (GET) or snapshot:write (PUT).",
                "inputSchema": {
                    "type": "object",
                    "required": ["provider", "scopes", "ttl_secs"],
                    "properties": {
                        "provider": { "type": "string", "enum": ["google", "google_drive", "cloudflare", "generic_o_auth"] },
                        "scopes": { "type": "array", "minItems": 1, "items": { "type": "string", "minLength": 1 } },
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

fn submission_tool(name: &str, field: &str, body: &Value) -> Value {
    json!({
        "name": name,
        "description": format!("Submit a {field} once per key and authority. Use a fresh random key per request. On timeout, lookup using the same key and credential, omitting {field}. Not found does not rule out an in-flight write. Agents also require nodes_read and tasks_read; explicit leases require accounts_lease."),
        "inputSchema": {
            "type":"object","additionalProperties":false,"required":["action","key"],
            "properties":{"action":{"enum":["submit","lookup"],"type":"string"},
                "key":{"type":"string","pattern":"^[0-9a-f]{32}$"},(field):body},
            "if":{"properties":{"action":{"const":"submit"}}},
            "then":{"required":[field]},"else":{"not":{"required":[field]}}
        }
    })
}
