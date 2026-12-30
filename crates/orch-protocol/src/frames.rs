use super::*;

/// Negotiated independently of pairing: upgrading a worker must not rotate
/// its identity. Zero (absent on old nodes) is never a supported version.
pub const TASK_ATTEMPT_VERSION: u16 = 1;
pub const NODE_UPGRADE_REASON: &str = "upgrade orch-node: attempt_version=1 required";

/// Within one task ID each continuation changes turn_count and each retry
/// changes retry_count. Both are saved before a dispatch is sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskAttempt {
    pub turn_count: u32,
    pub retry_count: u32,
}

pub const RESIDENT_CAPACITY: usize = 16;

/// A worker may still own an idle host after a missed cancellation or
/// lost receipt. This is a cleanup hint, never evidence of task completion.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdleResident {
    pub task_id: String,
    pub session_id: String,
    pub completed_turn: u32,
}

impl TaskRecord {
    /// Only the delivery frame may carry usable grants. Keep the audit
    /// metadata in task receipts and in storage, including on legacy reads.
    pub fn redact_grants(&mut self) {
        for grant in &mut self.granted_leases {
            grant.credential_value.clear();
        }
    }

    pub fn attempt(&self) -> TaskAttempt {
        TaskAttempt {
            turn_count: self.session.as_ref().map_or(0, |s| s.turn_count),
            retry_count: self.retry_count,
        }
    }
}

/// Bidirectional WebSocket frames exchanged between Control Plane and `orch-node`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToNodeFrame {
    Welcome {
        node_id: String,
        server_time_ms: u64,
    },
    DispatchTask {
        task: Box<TaskRecord>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delegated_mcp_token: Option<String>,
    },
    ReleaseResident {
        owner: ResidentIdentity,
    },
    ResidentExitRecorded {
        owner: ResidentIdentity,
    },
    CancelTask {
        task_id: String,
        /// Absent on legacy Hubs. Required for unattended disposal of
        /// an idle workspace, not just the in-memory running job.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        created_at_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    /// Pulls an on-demand screen snapshot from the worker node without continuous streaming.
    ReadTerminal {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        lines: u32,
    },
    /// Stops the current turn while preserving the task's session & workspace in `AwaitingInput`.
    InterruptTask {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    /// Instructs the primary workspace owner node to upload a fresh delta/full snapshot to R2/Hub for a WAN peer.
    StageWorkspaceSnapshot {
        project_id: String,
        object_key: String,
        upload_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        latest_upload_url: Option<String>,
    },
    LoomDrainAck {
        idle: bool,
    },
    Ping {
        ts_ms: u64,
    },
}

impl std::fmt::Debug for HubToNodeFrame {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never dump delegated tokens, signed URLs or task payloads.
        f.write_str(match self {
            Self::Welcome { .. } => "Welcome",
            Self::DispatchTask { .. } => "DispatchTask",
            Self::ReleaseResident { .. } => "ReleaseResident",
            Self::ResidentExitRecorded { .. } => "ResidentExitRecorded",
            Self::CancelTask { .. } => "CancelTask",
            Self::ReadTerminal { .. } => "ReadTerminal",
            Self::InterruptTask { .. } => "InterruptTask",
            Self::StageWorkspaceSnapshot { .. } => "StageWorkspaceSnapshot",
            Self::Ping { .. } => "Ping",
            Self::LoomDrainAck { .. } => "LoomDrainAck",
        })
    }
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
    LoomDrain,
    LoomResume,
    Authenticate {
        #[serde(default)]
        attempt_version: u16,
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
    ResidentInventory {
        owners: Vec<IdleResident>,
    },
    ResidentHostExited {
        owner: ResidentIdentity,
    },
    TaskStateUpdate {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        state: TaskState,
        exit_code: Option<i32>,
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        ts_ms: u64,
    },
    TaskLog {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        stream: EventStreamKind,
        message: String,
        ts_ms: u64,
    },
    /// Coalesced micro-batch of task logs cutting WebSocket frame & SQLite transaction overhead up to 64x.
    TaskLogBatch {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        entries: Vec<LogBatchEntry>,
    },
    TerminalSnapshot {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<TaskAttempt>,
        screen: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        osc_status: Option<String>,
        ts_ms: u64,
    },
    Pong {
        ts_ms: u64,
    },
}
