//! Production Cloudflare Workers + SQLite Durable Objects + R2 Host Adapter (`orch-cf-worker`).
//!
//! Powered by `orch-engine` with:
//! - Direct Edge R2 `SNAPSHOT_BUCKET` streaming (`GET` / `PUT /v1/snapshots/*`) verified via HMAC tickets or Admin Bearer
//! - Full CORS + `OPTIONS` preflight support for browser-based MCP & dashboard clients
//! - `ORCH_DEFAULT_HUB_ID` multi-instance Durable Object routing + `ASSETS` Web UI serving
//! - WebCrypto `crypto.getRandomValues` CSPRNG, RFC3986-encoded Google OAuth2 refresh & quota accounting
//! - Full lifecycle CRUD (`DELETE /v1/nodes/:id`, `DELETE /v1/accounts/:id`) & DO `alarm()` stale-node reaper.

use orch_engine::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_mcp::{JsonRpcRequest, McpBackend};
use orch_protocol::*;
use orch_vault::{
    constant_time_bytes_eq, constant_time_token_eq, EncryptedAccountRecord, EnvelopeVault,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::cell::{OnceCell, RefCell};
use worker::*;

thread_local! {
    static EDGE_VAULT_CACHE: RefCell<Option<([u8; 32], EnvelopeVault)>> = const { RefCell::new(None) };
}

fn cached_edge_vault(master: &str) -> Option<EnvelopeVault> {
    let digest: [u8; 32] = Sha256::digest(master.as_bytes()).into();
    EDGE_VAULT_CACHE.with(|cell| {
        if let Some((ref prev_digest, ref v)) = *cell.borrow() {
            if constant_time_bytes_eq(prev_digest, &digest) {
                return Some(v.clone());
            }
        }
        let built = EnvelopeVault::from_master_secret(master).ok()?;
        *cell.borrow_mut() = Some((digest, built.clone()));
        Some(built)
    })
}

mod schema;
mod sessions;
use sessions::DoHibernatedSignals;

#[derive(Deserialize)]
struct SqlJsonRow {
    json_col: String,
}

#[derive(Deserialize)]
struct SqlNodeAuthRawRow {
    token_sha256: String,
    profile_json: String,
}

#[derive(Deserialize)]
struct SqlNodeAuthRow {
    token_sha256: String,
    profile_json: String,
    active_cnt: i64,
}

#[derive(Deserialize)]
struct SqlNodeProfileRow {
    profile_json: String,
    active_cnt: i64,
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
mod events;
mod inbox;
// Request::json routes through JS Number, rounding full-width JSON-RPC
// cursors and IDs. Parse bytes in Rust and classify invalid input as 400.
macro_rules! request_json {
    ($req:expr) => {{
        let bytes = $req.bytes().await?;
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
            return Response::error("expected a JSON object", 400);
        }
        match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => return Response::error("invalid JSON request", 400),
        }
    }};
}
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
    cached_workspace: OnceCell<Option<String>>,
    cached_state_id: OnceCell<String>,
}

impl DurableObject for HubCoordinatorDo {
    fn new(state: State, env: Env) -> Self {
        schema::initialize(&state);
        Self {
            state,
            env,
            cached_vault: OnceCell::new(),
            cached_admin_token: OnceCell::new(),
            cached_workspace: OnceCell::new(),
            cached_state_id: OnceCell::new(),
        }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        let method = req.method();
        if let Some(key) = path.strip_prefix("/v1/snapshots/") {
            // Only the account entrypoint constructs this binding. Its vault
            // verifies tickets with the same per-workspace key that issued them.
            return edge_http::handle_edge_r2_snapshot(
                &mut req,
                &self.env,
                key,
                Some(self.state_id()),
                self.vault().ok(),
                Some(self.admin_secret()),
            )
            .await;
        }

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
            if method != Method::Get
                || !req
                    .headers()
                    .get("Upgrade")?
                    .is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
            {
                return Response::error("WebSocket upgrade required", 426);
            }
            return self.accept_worker().await;
        }

        let engine = match self.make_engine() {
            Ok(e) => e,
            Err(err) => return Response::error(err, 500),
        };

        if path == "/v1/pairing/complete" && method == Method::Post {
            let body: CompletePairingRequest = request_json!(req);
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
            let Some(dispatch) = engine.authenticate_mcp(&bearer, admin_secret) else {
                return Response::error("unauthorized", 401);
            };
            let rpc_req: JsonRpcRequest = request_json!(req);
            // dispatch rechecks live authority after all body and alarm waits.
            self.arm_tool(&rpc_req).await?;
            return match dispatch(rpc_req) {
                Some(resp) => Response::from_json(&resp),
                None => Ok(Response::empty()?.with_status(202)),
            };
        }

        if admin_secret.is_empty() || !constant_time_token_eq(&bearer, admin_secret) {
            return Response::error("unauthorized", 401);
        }

        if let Some(id) = path.strip_prefix("/v1/mcp/tokens/") {
            if method == Method::Delete {
                return match engine.revoke_mcp_client(id) {
                    Ok(revoked) => Response::from_json(&json!({"token_id":id,"revoked":revoked})),
                    Err(e) => client_error(e),
                };
            }
        }

        if let Some(node_id) = path.strip_prefix("/v1/nodes/") {
            if method == Method::Delete && !node_id.is_empty() && !node_id.contains('/') {
                let Ok(node_id) = js_sys::decode_uri_component(node_id).map(String::from) else {
                    return Response::error("invalid node id", 400);
                };
                self.revoke_sessions(&node_id, false)?;
                return match engine.remove_node(&node_id) {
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
                let Ok(acc_id) = js_sys::decode_uri_component(acc_id).map(String::from) else {
                    return Response::error("invalid account id", 400);
                };
                return match engine.remove_account(&acc_id) {
                    Ok(removed) => {
                        Response::from_json(&json!({ "account_id": acc_id, "removed": removed }))
                    }
                    Err(e) => Response::error(e, 500),
                };
            }
        }

        if let Some(rest) = path.strip_prefix("/v1/tasks/") {
            if let Some(resp) = self
                .handle_task_subroute(&engine, &mut req, &method, rest)
                .await
            {
                return resp;
            }
        }

        self.handle_collection_route(&engine, &mut req, method, path.as_str())
            .await
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        if let WebSocketIncomingMessage::String(text) = message {
            if text.len() <= 4 * 1024 * 1024 {
                if let Ok(frame) = serde_json::from_str::<NodeToHubFrame>(&text) {
                    return self.process_socket_frame(ws, frame);
                }
            }
        }
        self.finish_session(&ws)?;
        ws.close(Some(NODE_FRAME_REJECTED), Some("invalid node frame"))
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
        self.maintain_sessions().await?;
        Response::ok("alarm_ok")
    }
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

    fn state_id(&self) -> &str {
        self.cached_state_id
            .get_or_init(|| self.state.id().to_string())
    }

    fn admin_secret(&self) -> &str {
        self.cached_admin_token.get_or_init(|| {
            self.env
                .secret("ORCH_ADMIN_TOKEN")
                .map(|s| s.to_string())
                .unwrap_or_default()
        })
    }

    fn vault(&self) -> std::result::Result<&EnvelopeVault, String> {
        if let Some(v) = self.cached_vault.get() {
            return Ok(v);
        }
        let mut master = self
            .env
            .secret("ORCH_MASTER_SECRET")
            .map(|s| s.to_string())
            .map_err(|_| "missing ORCH_MASTER_SECRET Worker secret".to_string())?;
        let built = EnvelopeVault::from_master_secret(&master).map_err(|e| e.to_string());
        unsafe {
            master.as_bytes_mut().fill(0);
        }
        core::hint::black_box(&master);
        let built = built?;
        let _ = self.cached_vault.set(built);
        Ok(self.cached_vault.get().expect("initialized vault"))
    }

    fn workspace(&self) -> Option<&str> {
        self.cached_workspace
            .get_or_init(|| self.env.var("ORCH_WORKSPACE").ok().map(|v| v.to_string()))
            .as_deref()
    }

    fn make_engine(
        &self,
    ) -> std::result::Result<
        OrchestratorEngine<DoSqlStorage<'_>, DoHibernatedSignals<'_>, EdgeClock>,
        String,
    > {
        let vault = self.vault()?.clone();
        let workspace = self.workspace().map(str::to_owned);
        let loom_enabled = workspace.is_some();
        Ok(OrchestratorEngine::new(
            DoSqlStorage { state: &self.state },
            DoHibernatedSignals::new(&self.state),
            EdgeClock,
            vault,
        )
        .with_snapshot_workspace(workspace)
        .with_loom_domains_enabled(loom_enabled))
    }
}

mod entropy;
mod routes;
mod storage;
use entropy::EdgeClock;
use routes::client_error;
use storage::DoSqlStorage;
