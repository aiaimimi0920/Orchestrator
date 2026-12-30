//! Canonical wire protocol, state contracts, and capability schemas shared across
//! Cloudflare Workers (`wasm32`), native control plane (`orch-daemon`), `orch-node`, and `orch-cli`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub mod loom;
pub use loom::*;
mod event_page;
mod resident;
mod snapshot_key;
mod submissions;
mod turn_action;
pub use event_page::{
    log_preview, EventLimit, EventPage, LOG_BATCH_BYTES, LOG_BATCH_ENTRIES, LOG_LINE_BYTES,
};
pub use resident::{
    resident_tag, resident_write_tag, valid_resident_handle, ResidentIdentity, ResidentRelease,
};
pub use snapshot_key::{
    latest_snapshot_key, portable_file_segment, valid_snapshot_key, MAX_SNAPSHOT_BYTES,
};
pub use submissions::*;
pub use turn_action::{TurnAction, TurnActionRequest, TurnReceipt, TurnTarget};
mod topology;
pub use topology::*;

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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentSessionMode {
    /// Runs stateless CLI invocations and resumes via captured agent `session_id` on follow-up turns.
    #[default]
    HeadlessResume,
    /// Persistent, explicitly enabled local Herdr terminal, never a headless fallback.
    HerdrInteractive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRoleTemplate {
    Reviewer,
    Investigator,
    Implementer,
    Verifier,
}

impl AgentRoleTemplate {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Reviewer => "reviewer",
            Self::Investigator => "investigator",
            Self::Implementer => "implementer",
            Self::Verifier => "verifier",
        }
    }

    pub const fn instructions(self) -> &'static str {
        match self {
            Self::Reviewer => "[Role: Reviewer] Read-only review only. Do NOT modify files or run mutating commands. Report concise `file:line` findings, severity, and concrete fix suggestions.",
            Self::Investigator => "[Role: Investigator] Diagnose root causes with concrete file/line and runtime evidence before proposing edits. Rank hypotheses by evidence; ask via `orch-cli ask` if blocked on ambiguity.",
            Self::Implementer => "[Role: Implementer] Make minimal, surgical code changes strictly within task scope. Reuse existing abstractions; offload slow builds or cross-OS checks with `orch-cli spawn` and `orch-cli wait` when helpful.",
            Self::Verifier => "[Role: Verifier] Validate existing changes against acceptance criteria by running focused build/test gates without expanding scope. Report exact pass/fail proof.",
        }
    }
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
        #[serde(default)]
        extra_args: Vec<String>,
        #[serde(default)]
        inject_mcp_url: Option<String>,
        #[serde(default)]
        session_mode: AgentSessionMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role_template: Option<AgentRoleTemplate>,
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

impl AccountProvider {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::GoogleDrive => "google_drive",
            Self::Cloudflare => "cloudflare",
            Self::GenericOAuth => "generic_o_auth",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceLeaseRequirement {
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    pub preferred_account_label: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSettings {
    #[serde(default)]
    pub require_send_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAppCompletionRequest {
    pub task_id: String,
    pub succeeded: bool,
    pub summary: String,
    #[serde(default)]
    pub output: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitTaskRequest {
    pub title: String,
    #[serde(default)]
    pub target_kind: TaskTargetKind,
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
    /// Optional parent `task_id` when spawned as a sub-agent / helper task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    /// Optional human-in-the-loop gate (LangGraph-style interrupt before dispatch).
    #[serde(default)]
    pub requires_approval: bool,
    /// Maximum automatic retries on worker failure, capped at five.
    #[serde(default)]
    pub max_retries: u32,
    /// Also spend retries on unknown outcomes after a disconnect. Legacy
    /// requests and persisted records allowed this when max_retries > 0.
    #[serde(default = "legacy_disconnect_retry")]
    pub retry_on_disconnect: bool,
    /// Optional execution timeout on the worker node in seconds (`10..=7200`).
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

fn legacy_disconnect_retry() -> bool {
    true
}

/// Submits a multi-step Directed Acyclic Graph (DAG) in one request. The Hub
/// commits all tasks and edges before dispatch; execution is not transactional.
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestTaskInputRequest {
    pub question: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContinueTaskRequest {
    pub message: String,
}

pub const STAGED_SNAPSHOT_PREFIX: &str = "orch-staging/";
/// Before Welcome: invalid credentials or incompatible node. After Welcome:
/// a rejected node frame. Older nodes already stop reconnecting on 4001.
pub const NODE_FRAME_REJECTED: u16 = 4001;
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
    /// Paused mid-session awaiting operator reply / clarification in the Inbox.
    AwaitingInput,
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
            Self::AwaitingInput => "awaiting_input",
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
            "awaiting_input" => Some(Self::AwaitingInput),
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSessionHandle {
    pub mode: AgentSessionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resident_release: Option<ResidentRelease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub node_id: String,
    #[serde(default)]
    pub turn_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_screen: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_screen_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChildTaskSummary {
    pub task_id: String,
    pub title: String,
    pub state: TaskState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_node_id: Option<String>,
    pub updated_at_ms: u64,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<AgentSessionHandle>,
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

mod grants;
pub use grants::*;
mod frames;
pub use frames::*;
