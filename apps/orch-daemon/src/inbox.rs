use super::*;
use orch_engine::inbox;

pub(super) async fn review(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    method: Method,
    change: Option<Json<inbox::Review>>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let value = if method == Method::POST {
        let Some(Json(body)) = change else {
            return (StatusCode::BAD_REQUEST, "expected reviewed boolean").into_response();
        };
        Some(body.reviewed)
    } else {
        None
    };
    let _mutation = value.map(|_| state.ws_registry.mutation());
    match state.engine.storage.failure_review(&id, value) {
        Ok(Some(reviewed)) => Json(json!({ "reviewed": reviewed })).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, "failed task not found").into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub(super) async fn turn_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<TurnActionRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.apply_turn_action(&id, body) {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => action_error(error),
    }
}

pub(super) fn action_error(error: orch_engine::TurnActionError) -> Response {
    let status = StatusCode::from_u16(error.status()).expect("action status");
    (status, Json(json!({"error":error.message()}))).into_response()
}

pub(super) async fn handle(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<inbox::Query>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let sql = match q.sql() {
        Ok(sql) => sql,
        Err(e) => return (StatusCode::BAD_REQUEST, e).into_response(),
    };
    match state.engine.storage.inbox_bytes(sql, &q) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json")], bytes).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}
