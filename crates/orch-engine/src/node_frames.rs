use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    /// Hosts check socket ownership before entering this synchronous mutation.
    pub fn handle_node_frame(&self, caller: &str, frame: NodeToHubFrame) -> Result<(), String> {
        match frame {
            NodeToHubFrame::Heartbeat {
                node_id,
                metrics,
                workspaces,
                ts_ms,
            } if node_id == caller => self.update_heartbeat(caller, metrics, workspaces, ts_ms),
            NodeToHubFrame::TaskStateUpdate {
                task_id,
                state,
                exit_code,
                summary,
                ts_ms,
            } => self.apply_task_state_update(
                Some(caller),
                &task_id,
                state,
                exit_code,
                summary,
                ts_ms,
            ),
            NodeToHubFrame::TaskLog {
                task_id,
                stream,
                message,
                ts_ms,
            } => self.append_node_logs(
                caller,
                &task_id,
                &[LogBatchEntry {
                    stream,
                    message,
                    ts_ms,
                }],
            ),
            NodeToHubFrame::TaskLogBatch { task_id, entries } => {
                self.append_node_logs(caller, &task_id, &entries)
            }
            NodeToHubFrame::Pong { .. } => Ok(()),
            _ => Err("node identity changed on authenticated connection".into()),
        }
    }
}
