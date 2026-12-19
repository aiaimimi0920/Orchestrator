use super::*;
use orch_engine::mcp_clients::ClientError;

fn error(err: ClientError) -> Response {
    let (status, message) = err.response();
    (
        StatusCode::from_u16(status).expect("MCP status"),
        Json(json!({"error":message})),
    )
        .into_response()
}

pub(super) async fn issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateMcpShareTokenRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.create_mcp_share_token(req) {
        Ok(token) => (StatusCode::CREATED, Json(token)).into_response(),
        Err(e) => error(e),
    }
}

pub(super) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.mcp_clients() {
        Ok(entries) => Json(entries).into_response(),
        Err(e) => error(e),
    }
}

pub(super) async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.revoke_mcp_client(&id) {
        Ok(revoked) => Json(json!({"token_id":id,"revoked":revoked})).into_response(),
        Err(e) => error(e),
    }
}
