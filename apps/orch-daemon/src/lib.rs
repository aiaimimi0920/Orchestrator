//! Native 3-Edition Orchestrator Control Plane (`local` | `api` | `web`).
//!
//! Zero-outer-mutex `Arc<NativeHubEngine>`:
//! - Concurrent HTTP & MCP reads scale across the 4-way SQLite WAL reader pool without blocking writes
//! - Native HMAC-signed `/v1/snapshots/*key` endpoint for zero-config WAN workspace snapshot transfer
//! - Full CRUD lifecycle (`DELETE /v1/nodes/:id`, `DELETE /v1/accounts/:id`), CORS preflight, and live Google OAuth refresh
//! - 2 MiB bounded JSON body limit (`32 MiB` dedicated limit on snapshot uploads) & 30s stale-heartbeat reaper.

pub mod store;

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, Request as AxumRequest, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use orch_engine::{EntropyClock, HubStorage};
use orch_mcp::{handle_mcp_request, JsonRpcRequest, McpBackend};
use orch_protocol::*;
use orch_vault::{constant_time_token_eq, percent_encode_component};
use serde::Deserialize;
use serde_json::json;
use std::net::SocketAddr;
use std::path::{Component, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use store::{now_ms, open_native_engine, HealthMetrics, NativeHubEngine, WsHubRegistry};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};

const EMBEDDED_WEB_UI: &str = include_str!("../../web/dist/index.html");
const MAX_HTTP_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_WS_FRAME_BYTES: usize = 4 * 1024 * 1024;
const STALE_NODE_TIMEOUT_MS: u64 = 90_000;

fn oauth_http_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

#[derive(Deserialize)]
struct GoogleOAuthSecret {
    client_id: String,
    client_secret: String,
    refresh_token: String,
}

#[derive(Deserialize)]
struct GoogleTokenEndpointResp {
    access_token: String,
    expires_in: Option<u64>,
}

#[derive(Clone)]
pub struct DaemonConfig {
    pub edition: RuntimeEdition,
    pub admin_token: String,
    pub master_secret: String,
    pub db_path: String,
}

#[derive(Clone)]
pub struct AppState {
    pub engine: Arc<NativeHubEngine>,
    pub ws_registry: WsHubRegistry,
    pub health: HealthMetrics,
    pub event_tx: broadcast::Sender<TaskEvent>,
    pub edition: RuntimeEdition,
    pub admin_token: String,
    pub snapshot_dir: PathBuf,
}

pub fn build_router(cfg: DaemonConfig) -> Result<Router> {
    let (engine, ws_registry, health, event_tx) =
        open_native_engine(&cfg.db_path, &cfg.master_secret)?;

    let snapshot_dir = if cfg.db_path == ":memory:" {
        std::env::temp_dir().join(format!("orch_hub_snaps_{}", engine.clock.random_hex(12)))
    } else {
        PathBuf::from(".tmp").join("hub-snapshots")
    };
    if tokio::runtime::Handle::try_current().is_ok() {
        let weak_engine = Arc::downgrade(&engine);
        let registry = ws_registry.clone();
        let dir = snapshot_dir.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(30));
            let mut last_prune = None;
            loop {
                ticker.tick().await;
                let Some(reaper_engine) = weak_engine.upgrade() else {
                    break;
                };
                {
                    let _mutation = registry.mutation();
                    if let Err(e) =
                        reaper_engine.reap_stale_nodes_with(STALE_NODE_TIMEOUT_MS, |id| {
                            registry.remove(id);
                            Ok(())
                        })
                    {
                        eprintln!("reap stale nodes: {e}");
                    }
                }
                let now = now_ms();
                if last_prune.is_none_or(|t| now.saturating_sub(t) >= 1_800_000) {
                    last_prune = Some(now);
                    let dir = dir.clone();
                    match tokio::task::spawn_blocking(move || {
                        snapshot_files::prune_staged(&dir, now)
                    })
                    .await
                    {
                        Ok(Ok(())) => {}
                        other => eprintln!("snapshot retention: {other:?}"),
                    }
                }
            }
        });
    }

    let state = AppState {
        engine,
        ws_registry,
        health,
        event_tx,
        edition: cfg.edition,
        admin_token: cfg.admin_token,
        snapshot_dir,
    };

    let snapshot_routes = Router::new()
        .route(
            "/v1/snapshots/*key",
            get(handle_get_snapshot).put(handle_put_snapshot),
        )
        .layer(DefaultBodyLimit::max(MAX_SNAPSHOT_BODY_BYTES));

    let mut api_routes = Router::new()
        .route("/v1/health", get(handle_health))
        .route("/v1/pairing/codes", post(handle_create_pairing))
        .route("/v1/pairing/complete", post(handle_complete_pairing))
        .route("/v1/mcp/tokens", post(handle_create_mcp_share_token))
        .route("/v1/nodes", get(handle_list_nodes))
        .route("/v1/nodes/:node_id", delete(handle_delete_node))
        .route("/v1/nodes/ws", get(handle_node_ws))
        .route("/v1/tasks", get(handle_list_tasks).post(handle_submit_task))
        .route("/v1/workflows", post(handle_submit_workflow))
        .route("/v1/tasks/:task_id", get(handle_get_task))
        .route("/v1/tasks/:task_id/events", get(handle_get_task_events))
        .route("/v1/tasks/:task_id/stream", get(handle_stream_task_events))
        .route("/v1/tasks/:task_id/approve", post(handle_approve_task))
        .route("/v1/tasks/:task_id/cancel", post(handle_cancel_task))
        .route(
            "/v1/accounts",
            get(handle_list_accounts).post(handle_register_account),
        )
        .route("/v1/accounts/:account_id", delete(handle_delete_account))
        .route("/v1/accounts/lease", post(handle_acquire_lease))
        .route("/v1/accounts/cooldown", post(handle_report_cooldown))
        .route("/mcp", post(handle_mcp_http).get(handle_mcp_info))
        .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES));

    if matches!(cfg.edition, RuntimeEdition::Web | RuntimeEdition::Local) {
        api_routes = api_routes
            .route("/", get(handle_web_ui))
            .route("/ui", get(handle_web_ui))
            .route("/ui/", get(handle_web_ui));
    }

    Ok(api_routes
        .merge(snapshot_routes)
        .layer(middleware::from_fn(cors_middleware))
        .with_state(state))
}

async fn cors_middleware(req: AxumRequest, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(resp.headers_mut());
        return resp;
    }
    let mut resp = next.run(req).await;
    apply_cors_headers(resp.headers_mut());
    resp
}

fn apply_cors_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type, X-Orch-Hub-Id"),
    );
}

pub async fn spawn_daemon_server(
    bind_addr: SocketAddr,
    cfg: DaemonConfig,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let router = build_router(cfg)?;
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((local_addr, handle))
}

fn extract_bearer(headers: &HeaderMap) -> &str {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or_default()
}

fn is_admin_authorized(headers: &HeaderMap, expected: &str) -> bool {
    constant_time_token_eq(extract_bearer(headers), expected)
}

#[cold]
fn unauthorized_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "unauthorized" })),
    )
        .into_response()
}

async fn handle_web_ui() -> Html<&'static str> {
    Html(EMBEDDED_WEB_UI)
}

async fn handle_health(State(state): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "edition": state.edition,
        "role": "pure_task_router",
        "nodes_total": state.health.nodes_total.load(Ordering::Relaxed),
        "nodes_online": state.health.nodes_online.load(Ordering::Relaxed),
        "mcp_endpoint": "/mcp"
    }))
}

async fn handle_mcp_info() -> impl IntoResponse {
    Json(json!({
        "service": "orchestrator-mcp",
        "transport": "streamable-http",
        "method": "POST /mcp"
    }))
}

async fn handle_create_mcp_share_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateMcpShareTokenRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    (
        StatusCode::CREATED,
        Json(state.engine.create_mcp_share_token(req)),
    )
        .into_response()
}

async fn handle_create_pairing(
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

async fn handle_complete_pairing(
    State(state): State<AppState>,
    Json(req): Json<CompletePairingRequest>,
) -> Response {
    let _mutation = state.ws_registry.mutation();
    match state.engine.complete_pairing(req) {
        Ok(res) => {
            if state.ws_registry.remove(&res.node_id) {
                if let Err(e) = state.engine.handle_node_disconnect(&res.node_id) {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": e })),
                    )
                        .into_response();
                }
            }
            Json(res).into_response()
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

async fn handle_list_nodes(State(state): State<AppState>, headers: HeaderMap) -> Response {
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

async fn handle_delete_node(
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

#[derive(Deserialize)]
struct ListTasksQuery {
    limit: Option<usize>,
}

async fn handle_list_tasks(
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

async fn handle_submit_task(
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

async fn handle_submit_workflow(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SubmitWorkflowDagRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.submit_workflow_dag(req) {
        Ok(res) => (StatusCode::CREATED, Json(res)).into_response(),
        Err(e) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn handle_approve_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Json(req): Json<ApproveTaskRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.approve_task(&task_id, req) {
        Ok(rec) => Json(rec).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

async fn handle_get_task(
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

#[derive(Deserialize)]
struct EventsQuery {
    after_seq: Option<u64>,
}

async fn handle_get_task_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    match state
        .engine
        .get_task_events(&task_id, q.after_seq.unwrap_or(0))
    {
        Ok(ev) => Json(ev).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

mod event_stream;
use event_stream::handle_stream_task_events;

async fn handle_cancel_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state.engine.cancel_task(&task_id) {
        Ok(cancelled) => {
            Json(json!({ "task_id": task_id, "cancelled": cancelled })).into_response()
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

async fn handle_list_accounts(State(state): State<AppState>, headers: HeaderMap) -> Response {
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

async fn handle_register_account(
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

async fn handle_delete_account(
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

async fn handle_acquire_lease(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AcquireLeaseRequest>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }

    if matches!(
        req.provider,
        AccountProvider::Google | AccountProvider::GoogleDrive
    ) {
        let now = now_ms();
        if let Ok(mut pool) = state.engine.storage.list_accounts(Some(&req.provider)) {
            for acc in &mut pool {
                acc.refresh_time_windows(now);
            }
            if let Ok(chosen) = state.engine.vault.select_pool_account(&pool, &req, now) {
                if let Ok(secret) = state.engine.vault.open_secret(chosen) {
                    if let Ok(oauth) = serde_json::from_str::<GoogleOAuthSecret>(&secret) {
                        let form_body = format!(
                            "client_id={}&client_secret={}&refresh_token={}&grant_type=refresh_token",
                            percent_encode_component(&oauth.client_id),
                            percent_encode_component(&oauth.client_secret),
                            percent_encode_component(&oauth.refresh_token),
                        );
                        if let Ok(resp) = oauth_http_client()
                            .post("https://oauth2.googleapis.com/token")
                            .header("Content-Type", "application/x-www-form-urlencoded")
                            .body(form_body)
                            .send()
                            .await
                        {
                            if resp.status().is_success() {
                                if let Ok(tok) = resp.json::<GoogleTokenEndpointResp>().await {
                                    let chosen_id = chosen.account_id.clone();
                                    if let Ok(grant) = state.engine.commit_oauth_access_token_lease(
                                        &chosen_id,
                                        req,
                                        tok.access_token,
                                        tok.expires_in.unwrap_or(3600),
                                    ) {
                                        return Json(grant).into_response();
                                    }
                                    return (
                                        StatusCode::INTERNAL_SERVER_ERROR,
                                        Json(json!({ "error": "failed recording oauth lease" })),
                                    )
                                        .into_response();
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    match state.engine.acquire_lease_sync(req) {
        Ok(grant) => Json(grant).into_response(),
        Err(e) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn handle_report_cooldown(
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

async fn handle_mcp_http(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(rpc_req): Json<JsonRpcRequest>,
) -> Response {
    let bearer = extract_bearer(&headers);
    let Some(granted_scopes) = state.engine.verify_mcp_bearer(bearer, &state.admin_token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized mcp token" })),
        )
            .into_response();
    };

    let read_only = matches!(
        rpc_req.params.get("name").and_then(|v| v.as_str()),
        Some("nodes_list" | "tasks_list" | "tasks_status" | "accounts_list_pools")
    );
    let _mutation =
        (rpc_req.method == "tools/call" && !read_only).then(|| state.ws_registry.mutation());
    match handle_mcp_request(&*state.engine, &granted_scopes, rpc_req) {
        Some(rpc_resp) => Json(rpc_resp).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

mod node_ws;
mod snapshot_files;
mod snapshot_http;
use node_ws::handle_node_ws;
use snapshot_http::{handle_get_snapshot, handle_put_snapshot};
