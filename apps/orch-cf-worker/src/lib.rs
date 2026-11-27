//! Production Cloudflare Workers + SQLite Durable Objects + R2 Host Adapter (`orch-cf-worker`).
//!
//! Powered by `orch-engine` with:
//! - Direct Edge R2 `SNAPSHOT_BUCKET` streaming (`GET` / `PUT /v1/snapshots/*`) verified via HMAC tickets or Admin Bearer
//! - Full CORS + `OPTIONS` preflight support for browser-based MCP & dashboard clients
//! - `ORCH_DEFAULT_HUB_ID` multi-instance Durable Object routing + `ASSETS` Web UI serving
//! - WebCrypto `crypto.getRandomValues` CSPRNG, RFC3986-encoded Google OAuth2 refresh & quota accounting
//! - Full lifecycle CRUD (`DELETE /v1/nodes/:id`, `DELETE /v1/accounts/:id`) & DO `alarm()` stale-node reaper.

use orch_engine::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_mcp::{handle_mcp_request, JsonRpcRequest, McpBackend};
use orch_protocol::*;
use orch_vault::{
    constant_time_token_eq, percent_encode_component, EncryptedAccountRecord, EnvelopeVault,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::cell::{OnceCell, RefCell};
use worker::wasm_bindgen::JsCast;
use worker::*;

thread_local! {
    static EDGE_VAULT_CACHE: RefCell<Option<(String, EnvelopeVault)>> = const { RefCell::new(None) };
}

fn cached_edge_vault(master: &str) -> Option<EnvelopeVault> {
    EDGE_VAULT_CACHE.with(|cell| {
        if let Some((ref prev_secret, ref v)) = *cell.borrow() {
            if prev_secret == master {
                return Some(v.clone());
            }
        }
        let built = EnvelopeVault::from_master_secret(master).ok()?;
        *cell.borrow_mut() = Some((master.to_string(), built.clone()));
        Some(built)
    })
}

const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

mod sessions;
use sessions::{DoHibernatedSignals, WsNodeAttachment};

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

#[derive(Deserialize)]
struct SqlJsonRow {
    json_col: String,
}

#[derive(Deserialize)]
struct SqlNodeAuthRow {
    token_sha256: String,
    profile_json: String,
}

#[derive(Deserialize)]
struct SqlCodeRow {
    expires_at_ms: i64,
}

#[derive(Deserialize)]
struct SqlCountRow {
    total_cnt: i64,
    online_cnt: i64,
}

#[derive(Deserialize)]
struct SqlEventRow {
    seq: i64,
    timestamp_ms: i64,
    stream: String,
    message: String,
}

mod edge_http;
#[event(fetch)]
pub async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    edge_http::route_request(req, env).await
}

#[durable_object]
pub struct HubCoordinatorDo {
    state: State,
    env: Env,
    cached_vault: OnceCell<EnvelopeVault>,
    cached_admin_token: OnceCell<String>,
}

impl DurableObject for HubCoordinatorDo {
    fn new(state: State, env: Env) -> Self {
        let sql = state.storage().sql();
        for ddl in [
            "CREATE TABLE IF NOT EXISTS pairing_codes (
                code TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_pairing_exp ON pairing_codes(expires_at_ms)",
            "CREATE TABLE IF NOT EXISTS nodes (
                node_id TEXT PRIMARY KEY,
                online INTEGER NOT NULL DEFAULT 0,
                token_sha256 TEXT NOT NULL,
                profile_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_nodes_online ON nodes(online)",
            "CREATE TABLE IF NOT EXISTS node_sessions (node_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                state TEXT NOT NULL,
                assigned_node_id TEXT,
                workflow_id TEXT,
                record_json TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_tasks_state_node ON tasks(state, assigned_node_id)",
            "CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at_ms DESC)",
            "CREATE TABLE IF NOT EXISTS task_deps (
                upstream_task_id TEXT NOT NULL,
                downstream_task_id TEXT NOT NULL,
                PRIMARY KEY (upstream_task_id, downstream_task_id)
            )",
            "CREATE INDEX IF NOT EXISTS idx_task_deps_up ON task_deps(upstream_task_id)",
            "CREATE TABLE IF NOT EXISTS task_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                stream TEXT NOT NULL,
                message TEXT NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_task_events_tid ON task_events(task_id, seq)",
            "CREATE TABLE IF NOT EXISTS accounts (
                account_id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                priority INTEGER NOT NULL,
                encrypted_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_accounts_prov ON accounts(provider, priority DESC)",
            "CREATE TABLE IF NOT EXISTS lease_audit (
                lease_id TEXT PRIMARY KEY,
                account_id TEXT NOT NULL,
                task_id TEXT,
                scopes_json TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_lease_audit_created ON lease_audit(created_at_ms)",
        ] {
            sql.exec(ddl, None).expect("initialize hub SQLite schema");
        }
        Self {
            state,
            env,
            cached_vault: OnceCell::new(),
            cached_admin_token: OnceCell::new(),
        }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        let method = req.method();
        let url = req.url()?;

        if path == "/v1/health" && method == Method::Get {
            let (nodes_total, nodes_online) = self.fast_node_counts()?;
            return Response::from_json(&json!({
                "status": "ok",
                "edition": "cloudflare_edge",
                "role": "pure_task_router",
                "nodes_total": nodes_total,
                "nodes_online": nodes_online,
                "mcp_endpoint": "/mcp"
            }));
        }

        if path == "/mcp" && method == Method::Get {
            return Response::from_json(&json!({
                "service": "orchestrator-mcp",
                "transport": "streamable-http",
                "method": "POST /mcp"
            }));
        }

        if path == "/v1/nodes/ws" {
            let pair = WebSocketPair::new()?;
            let client = pair.client;
            let server = pair.server;
            server.serialize_attachment(WsNodeAttachment::default())?;
            self.state.accept_web_socket(&server);
            let _ = self
                .state
                .storage()
                .set_alarm(std::time::Duration::from_secs(60))
                .await;
            return Response::from_websocket(client);
        }

        let engine = match self.make_engine() {
            Ok(e) => e,
            Err(err) => return Response::error(err, 500),
        };

        if path == "/v1/pairing/complete" && method == Method::Post {
            let body: CompletePairingRequest = req.json().await?;
            return match engine.complete_pairing(body) {
                Ok(res) => {
                    self.revoke_sessions(&res.node_id, false)?;
                    engine
                        .handle_node_disconnect(&res.node_id)
                        .map_err(Error::RustError)?;
                    Response::from_json(&res)
                }
                Err(e) => Response::error(e, 400),
            };
        }

        let admin_secret = self.admin_secret();
        let bearer = Self::bearer_from_req(&req);

        if path == "/mcp" && method == Method::Post {
            if admin_secret.is_empty() {
                return Response::error("unauthorized", 401);
            }
            let Some(scopes) = engine.verify_mcp_bearer(&bearer, admin_secret) else {
                return Response::error("unauthorized", 401);
            };
            let rpc_req: JsonRpcRequest = req.json().await?;
            return match handle_mcp_request(&engine, &scopes, rpc_req) {
                Some(resp) => Response::from_json(&resp),
                None => Ok(Response::empty()?.with_status(202)),
            };
        }

        if admin_secret.is_empty() || !constant_time_token_eq(&bearer, admin_secret) {
            return Response::error("unauthorized", 401);
        }

        if let Some(node_id) = path.strip_prefix("/v1/nodes/") {
            if method == Method::Delete && !node_id.is_empty() && !node_id.contains('/') {
                self.revoke_sessions(node_id, false)?;
                return match engine.remove_node(node_id) {
                    Ok(removed) => {
                        Response::from_json(&json!({ "node_id": node_id, "removed": removed }))
                    }
                    Err(e) => Response::error(e, 500),
                };
            }
        }

        if let Some(acc_id) = path.strip_prefix("/v1/accounts/") {
            if method == Method::Delete
                && !acc_id.is_empty()
                && !acc_id.contains('/')
                && acc_id != "lease"
                && acc_id != "cooldown"
            {
                return match engine.remove_account(acc_id) {
                    Ok(removed) => {
                        Response::from_json(&json!({ "account_id": acc_id, "removed": removed }))
                    }
                    Err(e) => Response::error(e, 500),
                };
            }
        }

        if let Some(rest) = path.strip_prefix("/v1/tasks/") {
            if let Some(task_id) = rest.strip_suffix("/approve") {
                if method == Method::Post {
                    let body: ApproveTaskRequest = req.json().await?;
                    return match engine.approve_task_internal(task_id, body) {
                        Ok(rec) => Response::from_json(&rec),
                        Err(e) => Response::error(e, 400),
                    };
                }
            }
            if let Some(task_id) = rest.strip_suffix("/cancel") {
                if method == Method::Post {
                    return match engine.cancel_task(task_id) {
                        Ok(c) => {
                            Response::from_json(&json!({ "task_id": task_id, "cancelled": c }))
                        }
                        Err(e) => Response::error(e, 400),
                    };
                }
            }
            if let Some(task_id) = rest.strip_suffix("/events") {
                if method == Method::Get {
                    let after_seq = query_u64(&url, "after_seq").unwrap_or(0);
                    return match engine.get_task_events(task_id, after_seq) {
                        Ok(evs) => Response::from_json(&evs),
                        Err(e) => Response::error(e, 500),
                    };
                }
            }
            if method == Method::Get && !rest.contains('/') {
                return match engine.get_task(rest) {
                    Ok(Some(t)) => Response::from_json(&t),
                    Ok(None) => Response::error("not found", 404),
                    Err(e) => Response::error(e, 500),
                };
            }
        }

        match (method, path.as_str()) {
            (Method::Post, "/v1/mcp/tokens") => {
                let body: CreateMcpShareTokenRequest = req.json().await?;
                Ok(Response::from_json(&engine.create_mcp_share_token(body))?.with_status(201))
            }
            (Method::Post, "/v1/pairing/codes") => {
                let body: CreatePairingCodeRequest = req.json().await?;
                match engine.create_pairing_code(body) {
                    Ok(res) => Response::from_json(&res),
                    Err(e) => Response::error(e, 400),
                }
            }
            (Method::Get, "/v1/nodes") => match engine.list_nodes() {
                Ok(list) => Response::from_json(&list),
                Err(e) => Response::error(e, 500),
            },
            (Method::Get, "/v1/tasks") => {
                let limit = (query_u64(&url, "limit").unwrap_or(50) as usize).clamp(1, 200);
                match engine.list_tasks(limit) {
                    Ok(list) => Response::from_json(&list),
                    Err(e) => Response::error(e, 500),
                }
            }
            (Method::Post, "/v1/tasks") => {
                let body: SubmitTaskRequest = req.json().await?;
                match engine.dispatch_task(body) {
                    Ok(rec) => Ok(Response::from_json(&rec)?.with_status(201)),
                    Err(e) => Response::error(e, 422),
                }
            }
            (Method::Post, "/v1/workflows") => {
                let body: SubmitWorkflowDagRequest = req.json().await?;
                match engine.submit_workflow_dag(body) {
                    Ok(res) => Ok(Response::from_json(&res)?.with_status(201)),
                    Err(e) => Response::error(e, 422),
                }
            }
            (Method::Get, "/v1/accounts") => match engine.list_accounts() {
                Ok(list) => Response::from_json(&list),
                Err(e) => Response::error(e, 500),
            },
            (Method::Post, "/v1/accounts") => {
                let body: RegisterAccountRequest = req.json().await?;
                match engine.register_account(body) {
                    Ok(summary) => Ok(Response::from_json(&summary)?.with_status(201)),
                    Err(e) => Response::error(e, 400),
                }
            }
            (Method::Post, "/v1/accounts/lease") => {
                let body: AcquireLeaseRequest = req.json().await?;
                match self.acquire_lease_with_oauth_upgrade(&engine, body).await {
                    Ok(grant) => Response::from_json(&grant),
                    Err(e) => Response::error(e, 422),
                }
            }
            (Method::Post, "/v1/accounts/cooldown") => {
                let body: ReportAccountCooldownRequest = req.json().await?;
                match engine.report_cooldown(body) {
                    Ok(s) => Response::from_json(&s),
                    Err(e) => Response::error(e, 400),
                }
            }
            _ => Response::error("not found", 404),
        }
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let WebSocketIncomingMessage::String(text) = message else {
            return Ok(());
        };
        let Ok(frame) = serde_json::from_str::<NodeToHubFrame>(&text) else {
            return Ok(());
        };
        self.process_socket_frame(ws, frame)
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        _code: usize,
        _reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        self.finish_session(&ws)
    }

    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        self.finish_session(&ws)
    }

    async fn alarm(&self) -> Result<Response> {
        if let Ok(engine) = self.make_engine() {
            engine
                .reap_stale_nodes_with(90_000, |id| {
                    self.revoke_sessions(id, false).map_err(|e| e.to_string())
                })
                .map_err(Error::RustError)?;
        }
        if !self.state.get_websockets().is_empty() {
            let _ = self
                .state
                .storage()
                .set_alarm(std::time::Duration::from_secs(60))
                .await;
        }
        Response::ok("alarm_ok")
    }
}

fn query_u64(url: &Url, key: &str) -> Option<u64> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .and_then(|(_, v)| v.parse::<u64>().ok())
}

fn query_str(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

impl HubCoordinatorDo {
    fn bearer_from_req(req: &Request) -> String {
        req.headers()
            .get("Authorization")
            .ok()
            .flatten()
            .and_then(|v| v.strip_prefix("Bearer ").map(str::to_string))
            .unwrap_or_default()
    }

    fn fast_node_counts(&self) -> Result<(i64, i64)> {
        let row: SqlCountRow = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN online = 1 THEN 1 ELSE 0 END), 0) AS online_cnt FROM nodes",
                None,
            )?
            .one()?;
        Ok((row.total_cnt, row.online_cnt))
    }

    fn admin_secret(&self) -> &str {
        self.cached_admin_token.get_or_init(|| {
            self.env
                .secret("ORCH_ADMIN_TOKEN")
                .map(|s| s.to_string())
                .unwrap_or_default()
        })
    }

    fn make_engine(
        &self,
    ) -> std::result::Result<
        OrchestratorEngine<DoSqlStorage<'_>, DoHibernatedSignals<'_>, EdgeClock>,
        String,
    > {
        let vault = if let Some(v) = self.cached_vault.get() {
            v.clone()
        } else {
            let master = self
                .env
                .secret("ORCH_MASTER_SECRET")
                .map(|s| s.to_string())
                .map_err(|_| "missing ORCH_MASTER_SECRET Worker secret".to_string())?;
            let built = EnvelopeVault::from_master_secret(&master).map_err(|e| e.to_string())?;
            let _ = self.cached_vault.set(built.clone());
            built
        };
        Ok(OrchestratorEngine::new(
            DoSqlStorage { state: &self.state },
            DoHibernatedSignals { state: &self.state },
            EdgeClock,
            vault,
        ))
    }

    async fn acquire_lease_with_oauth_upgrade(
        &self,
        engine: &OrchestratorEngine<DoSqlStorage<'_>, DoHibernatedSignals<'_>, EdgeClock>,
        req: AcquireLeaseRequest,
    ) -> std::result::Result<ShortLivedLeaseGrant, String> {
        if matches!(
            req.provider,
            AccountProvider::Google | AccountProvider::GoogleDrive
        ) {
            let now = Date::now().as_millis();
            let mut pool = engine.storage.list_accounts(Some(&req.provider))?;
            for acc in &mut pool {
                acc.refresh_time_windows(now);
            }
            if let Ok(chosen) = engine.vault.select_pool_account(&pool, &req, now) {
                if let Ok(secret) = engine.vault.open_secret(chosen) {
                    if let Ok(oauth) = serde_json::from_str::<GoogleOAuthSecret>(&secret) {
                        let form_body = format!(
                            "client_id={}&client_secret={}&refresh_token={}&grant_type=refresh_token",
                            percent_encode_component(&oauth.client_id),
                            percent_encode_component(&oauth.client_secret),
                            percent_encode_component(&oauth.refresh_token),
                        );
                        let headers = Headers::new();
                        let _ = headers.set("Content-Type", "application/x-www-form-urlencoded");
                        let mut init = RequestInit::new();
                        init.with_method(Method::Post)
                            .with_headers(headers)
                            .with_body(Some(form_body.into()));
                        if let Ok(token_req) =
                            Request::new_with_init("https://oauth2.googleapis.com/token", &init)
                        {
                            if let Ok(mut resp) = Fetch::Request(token_req).send().await {
                                if resp.status_code() == 200 {
                                    if let Ok(tok) = resp.json::<GoogleTokenEndpointResp>().await {
                                        let chosen_id = chosen.account_id.clone();
                                        return engine.commit_oauth_access_token_lease(
                                            &chosen_id,
                                            req,
                                            tok.access_token,
                                            tok.expires_in.unwrap_or(3600),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        engine.acquire_lease_sync(req)
    }
}

struct EdgeClock;

impl EntropyClock for EdgeClock {
    fn now_ms(&self) -> u64 {
        Date::now().as_millis()
    }

    fn fill_entropy(&self, dest: &mut [u8]) {
        if fill_webcrypto_random_bytes(dest) {
            return;
        }
        let mut offset = 0;
        let mut counter = 0u64;
        while offset < dest.len() {
            let seed = format!("{}:{}:{}", Date::now().as_millis(), counter, js_uuid_seed());
            let digest = Sha256::digest(seed.as_bytes());
            let take = (dest.len() - offset).min(32);
            dest[offset..offset + take].copy_from_slice(&digest[..take]);
            offset += take;
            counter += 1;
        }
    }
}

mod storage;
use storage::DoSqlStorage;

fn fill_webcrypto_random_bytes(dest: &mut [u8]) -> bool {
    let Ok(crypto) = worker::js_sys::Reflect::get(&worker::js_sys::global(), &"crypto".into())
    else {
        return false;
    };
    let Ok(get_random_fn) = worker::js_sys::Reflect::get(&crypto, &"getRandomValues".into())
        .and_then(|v| v.dyn_into::<worker::js_sys::Function>())
    else {
        return false;
    };
    for chunk in dest.chunks_mut(65_536) {
        let arr = worker::js_sys::Uint8Array::new_with_length(chunk.len() as u32);
        if get_random_fn.call1(&crypto, &arr).is_err() {
            return false;
        }
        arr.copy_to(chunk);
    }
    true
}

fn js_uuid_seed() -> String {
    worker::js_sys::Reflect::get(&worker::js_sys::global(), &"crypto".into())
        .ok()
        .and_then(|crypto| {
            worker::js_sys::Reflect::get(&crypto, &"randomUUID".into())
                .ok()
                .and_then(|f| f.dyn_into::<worker::js_sys::Function>().ok())
                .and_then(|func| func.call0(&crypto).ok())
                .and_then(|v| v.as_string())
        })
        .unwrap_or_else(|| "fallback-seed".to_string())
}
