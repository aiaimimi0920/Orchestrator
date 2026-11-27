//! Canonical wire protocol, state contracts, and capability schemas shared across
//! Cloudflare Workers (`wasm32`), native control plane (`orch-daemon`), `orch-node`, and `orch-cli`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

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

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AffinityMode {
    /// Strongly prefer primary workspace machine; fall back to peer nodes if overloaded/incompatible.
    #[default]
    PreferLocal,
    /// Strictly execute only on the primary or explicitly pinned node; queue/fail rather than cross-node.
    PinLocalOnly,
    /// Route freely across any capable machine based on load & tags.
    AnyCapable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TaskPayload {
    /// Compile, test, or run build scripts in the target project workspace.
    BuildTest {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
    /// Dispatch a development subtask to a coding AI agent CLI on the worker node.
    AgentDispatch {
        agent: AgentKind,
        prompt: String,
        extra_args: Vec<String>,
        inject_mcp_url: Option<String>,
    },
    /// Notify or invoke a controlled local application (Loom, Beaver, or Generic App).
    AppAction {
        app_id: String,
        action: String,
        params: serde_json::Value,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountProvider {
    Google,
    GoogleDrive,
    Cloudflare,
    GenericOAuth,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceLeaseRequirement {
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    pub preferred_account_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitTaskRequest {
    pub title: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub pinned_node_id: Option<String>,
    #[serde(default)]
    pub affinity: AffinityMode,
    #[serde(default)]
    pub required_os: Option<OsFamily>,
    #[serde(default)]
    pub required_tags: Vec<String>,
    pub payload: TaskPayload,
    #[serde(default)]
    pub resource_leases: Vec<ResourceLeaseRequirement>,
    /// Upstream `task_id`s that must reach `Succeeded` before this task can be routed & dispatched.
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// Optional human-in-the-loop gate (LangGraph-style interrupt before dispatch).
    #[serde(default)]
    pub requires_approval: bool,
    /// Maximum automatic retry attempts upon transient failure or node disconnect (`0..=5`).
    #[serde(default)]
    pub max_retries: u32,
    /// Optional execution timeout on the worker node in seconds (`10..=7200`).
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

/// Submits a multi-step Directed Acyclic Graph (DAG) in one request. Invalid
/// references are rejected before dispatch; execution is not a storage transaction.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitWorkflowDagRequest {
    pub workflow_name: String,
    pub steps: Vec<WorkflowStepSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowStepSpec {
    /// Local step key. Surrounding whitespace is trimmed before checking uniqueness.
    pub step_key: String,
    /// Local `step_key`s that must succeed first. Whitespace is trimmed; repeated
    /// references count as one parent, retaining the first occurrence.
    #[serde(default)]
    pub after_steps: Vec<String>,
    pub task: SubmitTaskRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitWorkflowDagResponse {
    pub workflow_id: String,
    pub workflow_name: String,
    /// Map from `step_key` to created `task_id`.
    pub step_task_ids: BTreeMap<String, String>,
    pub tasks: Vec<TaskRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApproveTaskRequest {
    pub approved: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

pub const STAGED_SNAPSHOT_PREFIX: &str = "orch-staging/";
pub const NODE_SESSION_REPLACED: u16 = 4002;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub enum SyncPlan {
    /// Executed directly on the machine that already holds the primary working tree.
    LocalClosedLoop { workspace_path: String },
    /// Co-located on the same verified LAN: check out an isolated Git branch / worktree.
    LanGitWorktree {
        source_node_id: String,
        lan_git_url: Option<String>,
        peer_probe_addr: Option<String>,
        worktree_branch: String,
    },
    /// Cross-network fallback: stage compressed workspace snapshot via R2 or Google Drive.
    WanSnapshot {
        source_node_id: Option<String>,
        provider: SnapshotProvider,
        object_key: String,
    },
    /// Stateless task requiring no existing project working tree.
    StatelessScratch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotProvider {
    CloudflareR2,
    GoogleDrive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    /// Waiting for upstream DAG `depends_on` tasks to succeed.
    BlockedByDependencies,
    /// Paused at human-in-the-loop gate awaiting explicit approval.
    AwaitingApproval,
    /// Ready to run, waiting for a capable online node slot.
    Queued,
    /// Assigned and pushed down a worker's WebSocket channel.
    Dispatched,
    /// Actively executing on the worker computer.
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl TaskState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }

    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BlockedByDependencies => "blocked_by_dependencies",
            Self::AwaitingApproval => "awaiting_approval",
            Self::Queued => "queued",
            Self::Dispatched => "dispatched",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    #[inline]
    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s {
            "blocked_by_dependencies" => Some(Self::BlockedByDependencies),
            "awaiting_approval" => Some(Self::AwaitingApproval),
            "queued" => Some(Self::Queued),
            "dispatched" => Some(Self::Dispatched),
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskRecord {
    pub task_id: String,
    #[serde(default)]
    pub workflow_id: Option<String>,
    pub req: SubmitTaskRequest,
    pub state: TaskState,
    pub assigned_node_id: Option<String>,
    pub sync_plan: Option<SyncPlan>,
    pub score_breakdown: Option<String>,
    pub granted_leases: Vec<ShortLivedLeaseGrant>,
    #[serde(default)]
    pub retry_count: u32,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub exit_code: Option<i32>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskEvent {
    pub seq: u64,
    pub task_id: String,
    pub timestamp_ms: u64,
    pub stream: EventStreamKind,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventStreamKind {
    System,
    Stdout,
    Stderr,
    AgentEvent,
    Artifact,
}

impl EventStreamKind {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
            Self::AgentEvent => "agent_event",
            Self::Artifact => "artifact",
        }
    }

    #[inline]
    pub fn from_str_lossy(s: &str) -> Self {
        match s {
            "stdout" => Self::Stdout,
            "stderr" => Self::Stderr,
            "agent_event" => Self::AgentEvent,
            "artifact" => Self::Artifact,
            _ => Self::System,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSummary {
    pub account_id: String,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    Admin,
}

impl McpTokenScope {
    pub fn allows(&self, required: &McpTokenScope) -> bool {
        *self == McpTokenScope::Admin || self == required
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateMcpShareTokenRequest {
    pub label: String,
    pub scopes: Vec<McpTokenScope>,
    pub ttl_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateMcpShareTokenResponse {
    pub token_id: String,
    pub label: String,
    pub mcp_token: String,
    pub scopes: Vec<McpTokenScope>,
    pub expires_at_ms: u64,
}

/// Bidirectional WebSocket frames exchanged between Control Plane and `orch-node`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToNodeFrame {
    Welcome {
        node_id: String,
        server_time_ms: u64,
    },
    DispatchTask {
        task: Box<TaskRecord>,
    },
    CancelTask {
        task_id: String,
    },
    /// Instructs the primary workspace owner node to upload a fresh delta/full snapshot to R2/Hub for a WAN peer.
    StageWorkspaceSnapshot {
        project_id: String,
        object_key: String,
        upload_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        latest_upload_url: Option<String>,
    },
    Ping {
        ts_ms: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogBatchEntry {
    pub stream: EventStreamKind,
    pub message: String,
    pub ts_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NodeToHubFrame {
    Authenticate {
        node_id: String,
        node_token: String,
        profile: Box<NodeProfile>,
    },
    Heartbeat {
        node_id: String,
        metrics: NodeMetrics,
        workspaces: Vec<WorkspaceDescriptor>,
        ts_ms: u64,
    },
    TaskStateUpdate {
        task_id: String,
        state: TaskState,
        exit_code: Option<i32>,
        summary: Option<String>,
        ts_ms: u64,
    },
    TaskLog {
        task_id: String,
        stream: EventStreamKind,
        message: String,
        ts_ms: u64,
    },
    /// Coalesced micro-batch of task logs cutting WebSocket frame & SQLite transaction overhead up to 64x.
    TaskLogBatch {
        task_id: String,
        entries: Vec<LogBatchEntry>,
    },
    Pong {
        ts_ms: u64,
    },
}
