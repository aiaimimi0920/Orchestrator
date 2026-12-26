//! Unified, Platform-Agnostic Orchestrator Coordination Engine (`orch-engine`).
//!
//! Uses `&self` interior-synchronized `HubStorage` so native hosts (`orch-daemon`) can serve
//! concurrent reads across a multi-connection SQLite WAL reader pool without any global engine mutex,
//! while single-threaded Cloudflare WASM Durable Objects (`orch-cf-worker`) pay zero locking cost!

pub mod account_change;
mod account_edit;
pub use account_edit::AccountEditError;
pub mod builds;
mod cancellation;
mod continuations;
mod dispatch;
pub mod inbox;
mod looms;
mod mcp;
pub mod mcp_clients;
mod node_frames;
mod nodes;
pub mod oauth;
mod ports;
mod resources;
pub mod retention;
pub mod settings;
pub mod sql_core;
mod staging;
pub mod submission;
pub mod task_queries;
mod tasks;
mod terminal;
pub use terminal::terminal_lines;
mod turn_action;
pub use turn_action::{TurnActionError, TurnReceipt};
#[cfg(test)]
mod tests;
mod workflow;
pub mod workflow_submission;

use orch_protocol::{EventStreamKind, LogBatchEntry};
use orch_router::SoftAffinityRouter;
use orch_vault::EnvelopeVault;
pub use ports::{EntropyClock, HubStorage, NodeSignalSink};

pub const MAX_EVENTS_PER_TASK: usize = 10_000;
/// Physical R2 key. Keep both the lifecycle prefix and the complete logical
/// suffix: existing nodes match the latter when selecting a staged download.
pub fn workspace_object_key(workspace: &str, logical: &str) -> Result<String, &'static str> {
    if !orch_protocol::valid_snapshot_key(logical) {
        return Err("invalid workspace object key");
    }
    let prefix = if logical.starts_with(orch_protocol::STAGED_SNAPSHOT_PREFIX) {
        orch_protocol::STAGED_SNAPSHOT_PREFIX
    } else {
        ""
    };
    let key = format!("{prefix}accounts-v1/{workspace}/{logical}");
    if key.len() > 1024 {
        return Err("workspace snapshot key too long");
    }
    Ok(key)
}

pub struct OrchestratorEngine<S: HubStorage, N: NodeSignalSink, C: EntropyClock> {
    pub storage: S,
    pub signals: N,
    pub clock: C,
    pub vault: EnvelopeVault,
    pub router: SoftAffinityRouter,
    snapshot_workspace: Option<String>,
    loom_domains_enabled: bool,
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn new(storage: S, signals: N, clock: C, vault: EnvelopeVault) -> Self {
        Self {
            storage,
            signals,
            clock,
            vault,
            router: SoftAffinityRouter::default(),
            snapshot_workspace: None,
            loom_domains_enabled: false,
        }
    }
    pub fn with_snapshot_workspace(mut self, id: Option<String>) -> Self {
        self.snapshot_workspace = id;
        self
    }
    pub fn with_loom_domains_enabled(mut self, enabled: bool) -> Self {
        self.loom_domains_enabled = enabled;
        self
    }

    // A diagnostic failure cannot reverse a durable state transition or a
    // signal already delivered. Never use this for audit/authorization writes.
    fn log_committed(&self, task_id: &str, message: impl Into<String>, ts_ms: u64) {
        if self.log_system(task_id, message, ts_ms).is_err() {
            self.storage.diagnostic_failure();
        }
    }

    fn log_system(
        &self,
        task_id: &str,
        message: impl Into<String>,
        ts_ms: u64,
    ) -> Result<(), String> {
        self.storage.append_events_batch(
            task_id,
            &[LogBatchEntry {
                stream: EventStreamKind::System,
                message: orch_protocol::log_preview(message.into()),
                ts_ms,
            }],
            MAX_EVENTS_PER_TASK,
        )
    }
}
