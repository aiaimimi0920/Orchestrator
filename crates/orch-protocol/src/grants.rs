use super::*;

#[derive(Clone, Serialize, Deserialize)]
pub struct RegisterAccountRequest {
    pub account_id: String,
    pub label: String,
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    /// Root secret payload (e.g. OAuth refresh_token JSON or Cloudflare API token).
    /// Encrypted immediately via Envelope Encryption; never persisted or returned in plaintext.
    pub secret_payload: String,
    /// Quota units per window (`0` = unlimited).
    pub quota_limit: u64,
    /// Optional rolling reset interval in seconds (e.g. `86400` for daily quota reset).
    #[serde(default)]
    pub quota_window_secs: Option<u64>,
    pub priority: u32,
}

/// Browser operations are conditional, never a fallback to an unconditional upsert.
/// Neither the request nor the nested registration may log the root credential.
#[derive(Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum AccountEdit {
    Create {
        account: RegisterAccountRequest,
    },
    Rotate {
        account_id: String,
        provider: AccountProvider,
        expected_revision: String,
        secret_payload: String,
    },
    Remove {
        account_id: String,
        expected_revision: String,
    },
    Cooldown {
        account_id: String,
        expected_revision: String,
        cooldown_secs: u64,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum AccountEditReceipt {
    Create(AccountSummary),
    Rotate(AccountSummary),
    Remove {
        account_id: String,
        credential_revision: String,
        removed: bool,
    },
    Cooldown(AccountSummary),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSummary {
    pub account_id: String,
    /// Opaque generation of the wrapped key; independent of quota consumption.
    pub credential_revision: String,
    pub label: String,
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    pub quota_used: u64,
    pub quota_limit: u64,
    pub quota_reset_at_ms: Option<u64>,
    pub priority: u32,
    pub cooldown_until_ms: Option<u64>,
    pub healthy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportAccountCooldownRequest {
    pub account_id: String,
    /// Cooldown duration in seconds (e.g. `60` on HTTP 429 rate limit).
    pub cooldown_secs: u64,
    /// If true (e.g. HTTP 401/403 revoked token), marks the account unhealthy until re-registered.
    #[serde(default)]
    pub mark_unhealthy: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AcquireLeaseRequest {
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    pub task_id: Option<String>,
    pub object_key: Option<String>,
    pub ttl_secs: u64,
    pub preferred_account_label: Option<String>,
}

impl AcquireLeaseRequest {
    /// Never infer write permission from a substring such as "output:read".
    pub fn snapshot_method(&self) -> Option<&'static str> {
        match self.scopes.as_slice() {
            [s] if s == "snapshot:read" => Some("GET"),
            [s] if s == "snapshot:write" => Some("PUT"),
            _ => None,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShortLivedLeaseGrant {
    pub lease_id: String,
    pub account_id: String,
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    /// Short-lived access token or presigned URL; root credential is NEVER included.
    pub credential_kind: IssuedCredentialKind,
    pub credential_value: String,
    pub expires_at_ms: u64,
}

impl std::fmt::Debug for ShortLivedLeaseGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShortLivedLeaseGrant")
            .field("lease_id", &self.lease_id)
            .field("credential_kind", &self.credential_kind)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IssuedCredentialKind {
    OAuthAccessToken,
    PresignedUploadUrl,
    PresignedDownloadUrl,
    ScopedBearerToken,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpTokenScope {
    NodesRead,
    TasksRead,
    TasksWrite,
    TasksApprove,
    AccountsRead,
    AccountsLease,
    BuildsUse,
    Admin,
}

impl McpTokenScope {
    pub fn allows(&self, required: &McpTokenScope) -> bool {
        *self == McpTokenScope::Admin || self == required
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateMcpShareTokenRequest {
    pub label: String,
    pub scopes: Vec<McpTokenScope>,
    pub ttl_secs: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateMcpShareTokenResponse {
    pub token_id: String,
    pub label: String,
    pub mcp_token: String,
    pub scopes: Vec<McpTokenScope>,
    pub expires_at_ms: u64,
}

/// Safe to persist and display to the owner. Never include a bearer or MAC.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct McpClient {
    pub token_id: String,
    pub label: String,
    pub scopes: Vec<McpTokenScope>,
    pub expires_at_ms: u64,
}

impl McpClient {
    pub const LIMIT: usize = 128;

    pub fn valid_id(id: &str) -> bool {
        id.strip_prefix("mcp_").is_some_and(|s| {
            s.len() == 32
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        })
    }

    pub fn validate_permissions(label: &str, scopes: &[McpTokenScope]) -> Result<(), &'static str> {
        if label.trim().is_empty()
            || label.chars().count() > 128
            || label.chars().any(char::is_control)
            || label.trim_start().starts_with("subagent:")
            || label.contains("orch_mcp_")
        {
            return Err("invalid MCP client label");
        }
        if scopes.is_empty()
            || scopes
                .iter()
                .enumerate()
                .any(|(i, s)| scopes[..i].contains(s))
        {
            return Err("expected non-empty, unique MCP scopes");
        }
        Ok(())
    }

    pub fn valid(&self) -> bool {
        Self::valid_id(&self.token_id)
            && (1..=8_640_000_000_000_000).contains(&self.expires_at_ms)
            && Self::validate_permissions(&self.label, &self.scopes).is_ok()
    }
}

impl From<&CreateMcpShareTokenResponse> for McpClient {
    fn from(issued: &CreateMcpShareTokenResponse) -> Self {
        Self {
            token_id: issued.token_id.clone(),
            label: issued.label.clone(),
            scopes: issued.scopes.clone(),
            expires_at_ms: issued.expires_at_ms,
        }
    }
}
