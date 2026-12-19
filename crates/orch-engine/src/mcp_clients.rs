//! External clients only. Task delegations have separate signing domains
//! and are checked against the live assignment, not this registry.
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::{CreateMcpShareTokenRequest, CreateMcpShareTokenResponse, McpClient};

pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS mcp_clients (
    token_id TEXT PRIMARY KEY NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    metadata TEXT NOT NULL
)";
pub const PRUNE: &str = "DELETE FROM mcp_clients WHERE expires_at_ms <= ?1";
// Admission and capacity check are one SQLite write on either host. No
// REPLACE: even an entropy collision may not overwrite an existing client.
pub const INSERT: &str = "INSERT INTO mcp_clients(token_id,expires_at_ms,metadata)
    SELECT ?1,?2,?3 WHERE (SELECT COUNT(*) FROM mcp_clients)<128
    RETURNING token_id AS json_col";
pub const ACTIVE: &str = "SELECT metadata AS json_col FROM mcp_clients
    WHERE token_id=?1 AND expires_at_ms=?2";
pub const LIST: &str = "SELECT token_id,expires_at_ms,metadata FROM mcp_clients
    WHERE expires_at_ms>?1 ORDER BY expires_at_ms,token_id LIMIT 129";
pub const REVOKE: &str = "DELETE FROM mcp_clients WHERE token_id=?1 RETURNING token_id AS json_col";

pub trait Registry {
    fn register_client(&self, client: &McpClient, now: u64) -> Result<bool, String>;
    fn client_active(&self, client: &McpClient) -> Result<bool, String>;
    fn clients(&self, now: u64) -> Result<Vec<McpClient>, String>;
    fn revoke_client(&self, id: &str) -> Result<bool, String>;
}

pub fn decode(id: &str, expires: i64, metadata: &str) -> Result<McpClient, String> {
    let c: McpClient = serde_json::from_str(metadata).map_err(|_| "invalid MCP registration")?;
    // The access check uses the canonical registration bytes. Do not
    // present a damaged or non-canonical entry as a working credential.
    if !c.valid()
        || c.token_id != id
        || u64::try_from(expires) != Ok(c.expires_at_ms)
        || encode(&c) != metadata
    {
        return Err("inconsistent MCP registration".into());
    }
    Ok(c)
}

pub fn encode(c: &McpClient) -> String {
    serde_json::to_string(c).expect("serializable MCP registration")
}

#[derive(Debug)]
pub enum ClientError {
    Invalid(&'static str),
    Full,
    Unavailable,
}

impl ClientError {
    pub fn response(&self) -> (u16, &'static str) {
        match self {
            Self::Invalid(msg) => (400, msg),
            Self::Full => (409, "128 active MCP clients; revoke an unused token first"),
            Self::Unavailable => (503, "MCP registry unavailable"),
        }
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn create_mcp_share_token(
        &self,
        req: CreateMcpShareTokenRequest,
    ) -> Result<CreateMcpShareTokenResponse, ClientError> {
        McpClient::validate_permissions(&req.label, &req.scopes).map_err(ClientError::Invalid)?;
        if !(60..=86_400 * 30).contains(&req.ttl_secs) {
            return Err(ClientError::Invalid(
                "MCP lifetime must be between 60 seconds and 30 days",
            ));
        }
        let tid = format!("mcp_{}", self.clock.random_hex(16));
        let now = self.clock.now_ms();
        let token = self.vault.mint_mcp_share_token(&tid, &req, now);
        match self.storage.register_client(&McpClient::from(&token), now) {
            Ok(true) => Ok(token),
            Ok(false) => Err(ClientError::Full),
            Err(_) => Err(ClientError::Unavailable),
        }
    }

    pub fn mcp_clients(&self) -> Result<Vec<McpClient>, ClientError> {
        let list = self
            .storage
            .clients(self.clock.now_ms())
            .map_err(|_| ClientError::Unavailable)?;
        if list.len() > McpClient::LIMIT {
            return Err(ClientError::Unavailable);
        }
        Ok(list)
    }

    pub fn revoke_mcp_client(&self, id: &str) -> Result<bool, ClientError> {
        if !McpClient::valid_id(id) {
            return Err(ClientError::Invalid("invalid MCP token id"));
        }
        self.storage
            .revoke_client(id)
            .map_err(|_| ClientError::Unavailable)
    }
}
