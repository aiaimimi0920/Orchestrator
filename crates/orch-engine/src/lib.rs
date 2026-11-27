//! Unified, Platform-Agnostic Orchestrator Coordination Engine (`orch-engine`).
//!
//! Uses `&self` interior-synchronized `HubStorage` so native hosts (`orch-daemon`) can serve
//! concurrent reads across a multi-connection SQLite WAL reader pool without any global engine mutex,
//! while single-threaded Cloudflare WASM Durable Objects (`orch-cf-worker`) pay zero locking cost!

mod dispatch;
mod mcp;
mod node_frames;
mod nodes;
mod ports;
mod resources;
mod staging;
mod tasks;
#[cfg(test)]
mod tests;
mod workflow;

use orch_protocol::{EventStreamKind, LogBatchEntry};
use orch_router::SoftAffinityRouter;
use orch_vault::EnvelopeVault;
pub use ports::{EntropyClock, HubStorage, NodeSignalSink};

pub const MAX_EVENTS_PER_TASK: usize = 10_000;

pub struct OrchestratorEngine<S: HubStorage, N: NodeSignalSink, C: EntropyClock> {
    pub storage: S,
    pub signals: N,
    pub clock: C,
    pub vault: EnvelopeVault,
    pub router: SoftAffinityRouter,
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn new(storage: S, signals: N, clock: C, vault: EnvelopeVault) -> Self {
        Self {
            storage,
            signals,
            clock,
            vault,
            router: SoftAffinityRouter::default(),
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
                message: message.into(),
                ts_ms,
            }],
            MAX_EVENTS_PER_TASK,
        )
    }
}
