use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeEdition {
    Local,
    Api,
    Web,
    CloudflareEdge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OsFamily {
    Windows,
    Linux,
    Macos,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LanFingerprint {
    /// Logical LAN segment or gateway hash used to match co-located machines safely.
    pub lan_segment_id: String,
    /// RFC1918 / ULA addresses bound on local interfaces (e.g. `192.168.1.10`).
    pub local_ips: Vec<String>,
    /// Optional port exposed on trusted LAN for peer reachability probe.
    pub peer_probe_port: Option<u16>,
    /// Optional `.project-origin.json` origin UUID if present on this machine.
    pub project_origin_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Codex,
    ClaudeCode,
    GeminiCli,
    CustomCli,
}

impl AgentKind {
    pub fn as_tag(&self) -> &'static str {
        match self {
            Self::Codex => "agent:codex",
            Self::ClaudeCode => "agent:claude-code",
            Self::GeminiCli => "agent:gemini-cli",
            Self::CustomCli => "agent:custom",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalAppDescriptor {
    pub app_id: String,
    pub display_name: String,
    pub protocol: AppTriggerProtocol,
    pub healthy: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppTriggerProtocol {
    LoomHttp,
    BeaverHttp,
    HttpWebhook,
    LocalIpc,
    ManagedCli,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceDescriptor {
    /// Canonical project name, e.g. `"Otter"`, `"Loom"`, `"AppA"`.
    pub project_id: String,
    /// Local path on this node (never mutated directly across machines).
    pub root_path: String,
    /// Whether this machine owns the primary working tree for the project.
    pub is_primary_worktree: bool,
    /// Current Git branch if tracked.
    pub git_branch: Option<String>,
    /// Optional LAN-accessible Git remote or share path for peer worktree fetch.
    pub lan_git_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeMetrics {
    /// CPU utilization percentage `0.0..=100.0`.
    pub cpu_usage_pct: f32,
    /// Available RAM in MiB.
    pub free_mem_mib: u64,
    /// Available disk space in GiB on the workspace volume.
    pub free_disk_gib: u64,
    /// Number of tasks currently running on this node.
    pub active_tasks: u32,
    /// Maximum concurrent tasks permitted on this node.
    pub max_concurrency: u32,
}

impl Default for NodeMetrics {
    fn default() -> Self {
        Self {
            cpu_usage_pct: 10.0,
            free_mem_mib: 16_384,
            free_disk_gib: 100,
            active_tasks: 0,
            max_concurrency: 4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeProfile {
    pub node_id: String,
    pub display_name: String,
    pub os: OsFamily,
    /// Capability tags such as `["rust", "msvc", "node", "gpu", "docker", "godot"]`.
    pub tags: Vec<String>,
    pub agents: Vec<AgentKind>,
    pub apps: Vec<LocalAppDescriptor>,
    pub workspaces: Vec<WorkspaceDescriptor>,
    pub lan: LanFingerprint,
    pub metrics: NodeMetrics,
    pub online: bool,
    pub last_heartbeat_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePairingCodeRequest {
    pub label: String,
    pub ttl_secs: u64,
}

impl CreatePairingCodeRequest {
    pub fn lifetime_ms(&self) -> u64 {
        self.ttl_secs.clamp(60, 86_400) * 1000
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePairingCodeResponse {
    pub pairing_code: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletePairingRequest {
    pub pairing_code: String,
    pub profile: NodeProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletePairingResponse {
    pub node_id: String,
    pub node_token: String,
}

/// Native-only virtual workers. Never authenticate these via a pairing code or WebSocket.
pub fn is_ssh_node(id: &str) -> bool {
    id.strip_prefix("orch-ssh-").is_some_and(|s| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

/// A Hub-issued pairing binds both routing metadata and a random installation ID.
pub fn cloud_node(id: &str) -> Option<(&str, &str)> {
    let mut parts = id.strip_prefix("orch-cloud-")?.splitn(3, '-');
    let (provider, nonce, env) = (parts.next()?, parts.next()?, parts.next()?);
    (matches!(provider, "codex_cloud" | "antigravity_remote" | "muse_vm")
        && nonce.len() == 32
        && nonce
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && (1..=80).contains(&env.len())
        && !env.starts_with(['-', '.'])
        && env
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !(provider == "antigravity_remote" && env.eq_ignore_ascii_case("outside-of-project")))
    .then_some((provider, env))
}

pub fn is_restricted_node(id: &str) -> bool {
    is_ssh_node(id) || id.starts_with("orch-cloud-")
}

pub fn valid_node_id(id: &str) -> bool {
    !matches!(id, "" | "." | ".." | "ws")
        && id.trim() == id
        && id.len() <= 255
        && !id.contains(['/', '\\'])
        && !id.chars().any(char::is_control)
}

pub fn valid_task_id(id: &str) -> bool {
    !matches!(id, "" | "." | "..")
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}
