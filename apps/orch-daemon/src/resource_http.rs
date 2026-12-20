use super::*;

pub(super) async fn refresh_google(
    form: String,
) -> Result<orch_engine::oauth::GoogleToken, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "cannot initialize OAuth client".to_string())
        })
        .as_ref()
        .map_err(Clone::clone)?;
    let mut resp = client
        .post(orch_engine::oauth::GOOGLE_ENDPOINT)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await
        .map_err(|_| "Google OAuth refresh unavailable")?;
    if resp.status() != StatusCode::OK {
        return Err(format!(
            "Google OAuth refresh rejected (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let mut body = orch_engine::oauth::GoogleReply::new(
        resp.headers()
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok()),
        resp.content_length(),
    )?;
    while let Some(bytes) = resp
        .chunk()
        .await
        .map_err(|_| orch_engine::oauth::INVALID_REPLY)?
    {
        body.append(bytes.len())?.copy_from_slice(&bytes);
    }
    body.finish()
}

pub(super) async fn handle_create_pairing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreatePairingCodeRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.create_pairing_code(req) {
        Ok(res) => Json(res).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_complete_pairing(
    State(state): State<AppState>,
    Json(req): Json<CompletePairingRequest>,
) -> Response {
    let _mutation = state.ws_registry.mutation();
    match state.engine.complete_pairing(req) {
        Ok(res) => {
            // The registry is empty after restart; SQLite may still own in-flight rows.
            state.ws_registry.remove(&res.node_id);
            if let Err(e) = state.engine.handle_node_disconnect(&res.node_id) {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": e })),
                )
                    .into_response();
            }
            Json(res).into_response()
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_list_nodes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.list_nodes() {
        Ok(nodes) => Json(nodes).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_delete_node(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(node_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    state.ws_registry.remove(&node_id);
    match state.engine.remove_node(&node_id) {
        Ok(removed) => Json(json!({ "node_id": node_id, "removed": removed })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_list_accounts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.list_accounts() {
        Ok(list) => Json(list).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_register_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RegisterAccountRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.register_account(req) {
        Ok(summary) => (StatusCode::CREATED, Json(summary)).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_edit_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<AccountEdit>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let req = match body {
        Ok(Json(edit)) => edit,
        Err(rejection) => {
            let status = match rejection.status() {
                StatusCode::UNPROCESSABLE_ENTITY => StatusCode::BAD_REQUEST,
                other => other,
            };
            return (status, Json(json!({"error":"invalid account operation"}))).into_response();
        }
    };
    match state.engine.edit_account(req) {
        Ok(receipt) => Json(receipt).into_response(),
        Err(err) => {
            let (code, message) = err.response();
            (
                StatusCode::from_u16(code).expect("account edit status"),
                Json(json!({"error":message})),
            )
                .into_response()
        }
    }
}

pub(super) async fn handle_delete_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(account_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.remove_account(&account_id) {
        Ok(removed) => {
            Json(json!({ "account_id": account_id, "removed": removed })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_acquire_lease(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AcquireLeaseRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }

    match state.engine.acquire_http_lease(req, refresh_google).await {
        Ok(grant) => Json(grant).into_response(),
        Err(e) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_report_cooldown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ReportAccountCooldownRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.report_cooldown(req) {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub(super) async fn handle_get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.get_settings() {
        Ok(settings) => Json(settings).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

pub(super) async fn handle_put_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<WorkspaceSettings>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state.engine.update_settings(req) {
        Ok(settings) => Json(settings).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}
