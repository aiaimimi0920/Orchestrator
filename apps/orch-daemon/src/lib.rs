//! Native 3-Edition Orchestrator Control Plane (`local` | `api` | `web`).
//!
//! Zero-outer-mutex `Arc<NativeHubEngine>`:
//! - Concurrent HTTP & MCP reads scale across the 4-way SQLite WAL reader pool without blocking writes
//! - Native HMAC-signed `/v1/snapshots/*key` endpoint for zero-config WAN workspace snapshot transfer
//! - Full CRUD lifecycle (`DELETE /v1/nodes/:id`, `DELETE /v1/accounts/:id`), CORS preflight, and live Google OAuth refresh
//! - 2 MiB bounded JSON body limit (`32 MiB` dedicated limit on snapshot uploads) & 30s stale-heartbeat reaper.

mod inbox;
mod ssh;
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
use orch_engine::EntropyClock;
use orch_mcp::{JsonRpcRequest, McpBackend};
use orch_protocol::*;
use orch_vault::constant_time_token_eq;
use serde::Deserialize;
use serde_json::json;
use std::net::SocketAddr;
use std::path::{Component, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use store::{now_ms, HealthMetrics, NativeHubEngine, WsHubRegistry};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};

const EMBEDDED_WEB_UI: &str = include_str!("../../web/dist/index.html");
const MAX_HTTP_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BODY_BYTES: usize = MAX_SNAPSHOT_BYTES;
const MAX_WS_FRAME_BYTES: usize = 4 * 1024 * 1024;
const STALE_NODE_TIMEOUT_MS: u64 = 90_000;

#[derive(Clone)]
pub struct DaemonConfig {
    pub edition: RuntimeEdition,
    pub admin_token: String,
    pub master_secret: String,
    pub db_path: String,
}

impl DaemonConfig {
    pub fn validate_bind(&self, addr: SocketAddr) -> Result<()> {
        anyhow::ensure!(
            !matches!(self.edition, RuntimeEdition::Local) || addr.ip().is_loopback(),
            "local edition requires loopback; configure api or web for remote access"
        );
        Ok(())
    }

    fn validate(&self) -> Result<()> {
        anyhow::ensure!(!self.db_path.trim().is_empty(), "empty database path");
        anyhow::ensure!(
            self.admin_token.len() >= 16
                && self.admin_token.bytes().all(|b| b.is_ascii_graphic())
                && self.admin_token != "orch_dev_admin_token_change_me",
            "set a private ORCH_ADMIN_TOKEN (at least 16 visible ASCII characters)"
        );
        anyhow::ensure!(
            self.master_secret.trim().len() >= 16
                && self.master_secret != "orch_dev_master_secret_kek_2026"
                && self.master_secret != self.admin_token,
            "set a distinct private ORCH_MASTER_SECRET (at least 16 bytes)"
        );
        Ok(())
    }
}

#[derive(Clone)]
pub struct AppState {
    ssh: Arc<ssh::Targets>,
    cloud_imports: Arc<orch_engine::builds::CloudImports>,
    pub engine: Arc<NativeHubEngine>,
    pub ws_registry: WsHubRegistry,
    pub health: HealthMetrics,
    pub event_tx: broadcast::Sender<TaskEvent>,
    pub edition: RuntimeEdition,
    pub admin_token: Arc<str>,
    pub snapshot_dir: Arc<PathBuf>,
}

pub fn build_router(cfg: DaemonConfig) -> Result<Router> {
    Ok(build_router_for_hub(cfg, None)?.0)
}

pub fn build_router_for_hub(cfg: DaemonConfig, expected: Option<&str>) -> Result<(Router, String)> {
    cfg.validate()?;
    let cloud_imports = match std::env::var("ORCH_CLOUD_IMPORTS") {
        Ok(input) => {
            orch_engine::builds::CloudImports::from_json(&input).map_err(anyhow::Error::msg)?
        }
        Err(std::env::VarError::NotPresent) => Default::default(),
        Err(_) => anyhow::bail!("invalid ORCH_CLOUD_IMPORTS"),
    };
    let (engine, ws_registry, health, event_tx) =
        store::open_bound_engine(&cfg.db_path, &cfg.master_secret, expected)?;
    let hub_id = engine.storage.hub_id()?.to_owned();

    let snapshot_dir = Arc::new(engine.storage.snapshot_dir()?);
    if tokio::runtime::Handle::try_current().is_ok() {
        let weak_engine = Arc::downgrade(&engine);
        let registry = ws_registry.clone();
        let dir = snapshot_dir.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(30));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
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
                    if let Err(e) = store::repair_pending(&reaper_engine) {
                        eprintln!("repair pending task transitions: {e}");
                    }
                }
                let now = now_ms();
                reaper_engine.storage.sample_node_counts();
                if let Err(tables) = reaper_engine.storage.prune_expired(now) {
                    eprintln!("orch_retention_failed: {tables}");
                }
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

    let ssh = ssh::Targets::load()?;
    ssh.restore(&engine, &ws_registry)?;
    let state = AppState {
        ssh: Arc::new(ssh),
        cloud_imports: Arc::new(cloud_imports),
        engine,
        ws_registry,
        health,
        event_tx,
        edition: cfg.edition,
        admin_token: Arc::from(cfg.admin_token),
        snapshot_dir,
    };

    let snapshot_routes = Router::new()
        .route(
            "/v1/snapshots/*key",
            get(handle_get_snapshot).put(handle_put_snapshot),
        )
        .layer(DefaultBodyLimit::max(MAX_SNAPSHOT_BODY_BYTES));

    let mut api_routes = Router::new()
        .route(
            "/auth/session",
            get(|| async { Json(json!({"mode":"local-admin"})) }),
        )
        .route("/v1/health", get(handle_health))
        .route("/v1/builds", get(build_dashboard).post(build_action))
        .route(
            "/v1/settings",
            get(handle_get_settings).put(handle_put_settings),
        )
        .route("/v1/pairing/codes", post(handle_create_pairing))
        .route("/v1/pairing/ssh", post(ssh::pair))
        .route("/v1/pairing/complete", post(handle_complete_pairing))
        .route(
            "/v1/mcp/tokens",
            get(mcp_clients::list).post(mcp_clients::issue),
        )
        .route("/v1/mcp/tokens/:id", delete(mcp_clients::revoke))
        .route("/v1/nodes", get(handle_list_nodes))
        .route("/v1/nodes/:node_id", delete(handle_delete_node))
        .route("/v1/nodes/ws", get(handle_node_ws))
        .route("/v1/tasks", get(handle_list_tasks).post(handle_submit_task))
        .route("/v1/task-submissions", post(handle_submission))
        .route("/v1/workflow-submissions", post(handle_workflow_submission))
        .route("/v1/task-inbox", get(inbox::handle))
        .route(
            "/v1/tasks/:task_id/review",
            get(inbox::review).post(inbox::review),
        )
        .route("/v1/workflows", post(handle_submit_workflow))
        .route("/v1/tasks/:task_id", get(handle_get_task))
        .route("/v1/tasks/:task_id/children", get(handle_list_child_tasks))
        .route("/v1/tasks/:task_id/events", get(handle_get_task_events))
        .route("/v1/tasks/:task_id/stream", get(handle_stream_task_events))
        .route("/v1/tasks/:task_id/approve", post(handle_approve_task))
        .route(
            "/v1/tasks/:task_id/request-input",
            post(handle_request_task_input),
        )
        .route("/v1/tasks/:task_id/turn-action", post(inbox::turn_action))
        .route("/v1/tasks/:task_id/reply", post(handle_reply_task))
        .route("/v1/tasks/:task_id/terminal", post(handle_read_terminal))
        .route("/v1/tasks/:task_id/interrupt", post(handle_interrupt_task))
        .route("/v1/tasks/:task_id/cancel", post(handle_cancel_task))
        .route(
            "/v1/accounts",
            get(handle_list_accounts).post(handle_register_account),
        )
        .route("/v1/accounts/:account_id", delete(handle_delete_account))
        .route("/v1/account-changes", post(handle_edit_account))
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

    Ok((
        api_routes
            .merge(snapshot_routes)
            .layer(middleware::from_fn(response_policy))
            .with_state(state),
        hub_id,
    ))
}

async fn response_policy(req: AxumRequest, next: Next) -> Response {
    let mut resp = if req.method() == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let headers = resp.headers_mut();
    // Include failed requests, signed snapshots and one-time credentials.
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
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
    resp
}

pub async fn spawn_daemon_server(
    bind_addr: SocketAddr,
    cfg: DaemonConfig,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    cfg.validate_bind(bind_addr)?;
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let router = build_router(cfg)?;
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

async fn build_dashboard(State(state): State<AppState>, headers: HeaderMap) -> Response {
    build_request(state, headers, None)
}
async fn build_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    build_request(state, headers, Some(body))
}
fn build_request(state: AppState, headers: HeaderMap, body: Option<serde_json::Value>) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let _mutation = state.ws_registry.mutation();
    match state
        .engine
        .build_service()
        .map(|b| b.with_cloud_imports(&state.cloud_imports))
        .and_then(|b| match body {
            Some(data) => b.manage(data),
            None => b.dashboard().map(|mut dashboard| {
                dashboard["ssh_targets"] = state.ssh.catalog();
                dashboard
            }),
        }) {
        Ok(value) => Json(value).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({"error":e}))).into_response(),
    }
}

async fn handle_health(State(state): State<AppState>) -> Response {
    let Some((total, online)) = state.health.node_counts() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status":"unavailable","edition":state.edition})),
        )
            .into_response();
    };
    Json(json!({
        "status": "ok",
        "edition": state.edition,
        "role": "pure_task_router",
        "nodes_total": total,
        "nodes_online": online,
        "mcp_endpoint": "/mcp"
    }))
    .into_response()
}

async fn handle_mcp_info() -> impl IntoResponse {
    Json(json!({
        "service": "orchestrator-mcp",
        "transport": "streamable-http",
        "method": "POST /mcp"
    }))
}

mod mcp_clients;
mod resource_http;
use resource_http::*;

mod task_http;
use task_http::*;

mod event_stream;
use event_stream::{handle_get_task_events, handle_stream_task_events};

async fn handle_mcp_http(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(rpc_req): Json<JsonRpcRequest>,
) -> Response {
    let bearer = extract_bearer(&headers);
    let Some(dispatch) = state.engine.authenticate_mcp(bearer, &state.admin_token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized mcp token" })),
        )
            .into_response();
    };

    let _mutation =
        (!orch_mcp::is_read_only_mcp_request(&rpc_req)).then(|| state.ws_registry.mutation());
    match dispatch(rpc_req) {
        Some(rpc_resp) => Json(rpc_resp).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

mod node_ws;
mod snapshot_files;
mod snapshot_http;
use node_ws::handle_node_ws;
use snapshot_http::{handle_get_snapshot, handle_put_snapshot};
