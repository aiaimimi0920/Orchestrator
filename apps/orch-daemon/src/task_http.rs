use super::*;

#[derive(Deserialize)]
pub(super) struct ListTasksQuery {
    limit: Option<usize>,
}

pub(super) async fn handle_list_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListTasksQuery>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.list_tasks(q.limit.unwrap_or(50).clamp(1, 200)) {
        Ok(tasks) => Json(tasks).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_submit_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SubmitTaskRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.dispatch_task(req) {
        Ok(rec) => (StatusCode::CREATED, Json(rec)).into_response(),
        Err(e) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_submission(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(cmd): Json<orch_engine::submission::Command>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = (!matches!(cmd, orch_engine::submission::Command::Lookup { .. }))
        .then(|| state.ws_registry.mutation());
    match state.engine.task_submission(cmd) {
        Ok(receipt) => {
            let status = if receipt.created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(receipt)).into_response()
        }
        Err(e) => submission_error(e),
    }
}

fn submission_error(e: orch_engine::submission::Error) -> Response {
    let (code, message) = e.response();
    (
        StatusCode::from_u16(code).expect("submission status"),
        Json(json!({"error":message})),
    )
        .into_response()
}

pub(super) async fn handle_workflow_submission(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(cmd): Json<orch_engine::workflow_submission::Command>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = (!matches!(
        cmd,
        orch_engine::workflow_submission::Command::Lookup { .. }
    ))
    .then(|| state.ws_registry.mutation());
    match state.engine.workflow_submission(cmd) {
        Ok(receipt) => {
            let status = if receipt.created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(receipt)).into_response()
        }
        Err(e) => submission_error(e),
    }
}

pub(super) async fn handle_submit_workflow(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SubmitWorkflowDagRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.unkeyed_workflow(req) {
        Ok(res) => (StatusCode::CREATED, Json(res)).into_response(),
        Err(e) => submission_error(e),
    }
}

pub(super) async fn handle_approve_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Json(req): Json<ApproveTaskRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.approve_action(&task_id, req) {
        Ok(rec) => Json(rec).into_response(),
        Err(e) => inbox::action_error(e),
    }
}

pub(super) async fn handle_request_task_input(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Json(req): Json<RequestTaskInputRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.request_task_input_internal(&task_id, req) {
        Ok(rec) => Json(rec).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_reply_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Json(req): Json<ContinueTaskRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.continue_task_internal(&task_id, req) {
        Ok(rec) => Json(rec).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_read_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    body: axum::body::Bytes,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let lines = match orch_engine::terminal_lines(&body) {
        Ok(lines) => lines,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({"error":e}))).into_response(),
    };
    let initial = {
        let _mutation = state.ws_registry.mutation();
        state
            .engine
            .request_terminal_snapshot_internal(&task_id, lines)
    };
    let rec = match initial {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    };
    // Compare with the pre-send record from the same scheduling mutation.
    let prev_ts = rec.session.as_ref().and_then(|s| s.last_screen_at_ms);
    let deadline = tokio::time::Instant::now() + Duration::from_millis(800);
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(40)).await;
        match state.engine.storage.task_screen_timestamp(&task_id) {
            Ok(Some(Some(cur_ts))) if Some(cur_ts) != prev_ts => {
                return match state.engine.get_task(&task_id) {
                    Ok(Some(latest)) => Json(latest).into_response(),
                    Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" })))
                        .into_response(),
                    Err(e) => (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": e })),
                    )
                        .into_response(),
                };
            }
            Ok(Some(_)) => {}
            Ok(None) => {
                return (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" })))
                    .into_response()
            }
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": e })),
                )
                    .into_response()
            }
        }
    }
    Json(rec).into_response()
}

pub(super) async fn handle_interrupt_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.interrupt_task_turn_internal(&task_id) {
        Ok(rec) => Json(rec).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_list_child_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.list_child_tasks(&task_id) {
        Ok(children) => Json(children).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_get_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.get_task(&task_id) {
        Ok(Some(rec)) => Json(rec).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" }))).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_cancel_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.cancel_action(&task_id) {
        Ok(cancelled) => {
            Json(json!({ "task_id": task_id, "cancelled": cancelled })).into_response()
        }
        Err(e) => inbox::action_error(e),
    }
}
