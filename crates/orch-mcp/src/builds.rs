use super::*;
const TOOLS: &[(&str, &str)] = &[
    ("list_build_resources", "List authorized manual cloud and Loom build profiles and measured capabilities. No local fallback."),
    ("submit_build", "Queue an approved commit for manual handoff. Loom requires an explicit resource_id. Reuse the same random 32-hex key after an uncertain response."),
    ("get_build_status", "Read your build state. Handoff is not proof of remote execution."),
    ("get_build_logs", "Read your sanitized build log lines from cursor."),
    ("cancel_build", "Cancel a queued request or ask the operator to verify remote cancellation."),
    ("fetch_build_artifacts", "Fetch your verified ZIP as base64 and manifest. Verify SHA-256 before use."),
    ("get_build_history", "Read your recent cloud builds, newest first."),
];

pub(super) fn known(name: &str) -> bool {
    TOOLS.iter().any(|t| t.0 == name)
}

pub(super) fn allowed(auth: Option<&dyn SubmissionBackend>, scopes: &[McpScope]) -> bool {
    auth.is_some_and(|a| a.supports_builds()) && has_scope(scopes, &McpScope::BuildsUse)
}

pub(super) fn catalog() -> Vec<Value> {
    TOOLS.iter().map(|&(name,description)| {
        let (fields,optional):(&[&str],&[&str])=match name {
            "submit_build"=>(&["key","project","commit","target","profile"], &["resource_id"]),
            "get_build_logs"=>(&["id"], &["cursor"]),
            "list_build_resources"|"get_build_history"=>(&[],&[]),
            _=>(&["id"],&[]),
        };
        let mut properties=json!({});
        for &field in fields.iter().chain(optional) {
            properties[field]=if field=="cursor" {json!({"type":"integer","minimum":0})} else {json!({"type":"string"})};
        }
        json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":fields,"additionalProperties":false}})
    }).collect()
}

pub(super) fn call(
    auth: Option<&dyn SubmissionBackend>,
    scopes: &[McpScope],
    id: Value,
    name: &str,
    args: Value,
) -> JsonRpcResponse {
    if !allowed(auth, scopes) {
        return JsonRpcResponse::err(id, -32003, "build authority required");
    }
    tools::wrap_tool_result(id, auth.expect("authorized").build(name, args))
}
