use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

// Older nodes may send larger batches. Do not disconnect (and potentially
// replay a running task) solely because the diagnostic output was excessive.
fn bound_node_logs(entries: &mut Vec<LogBatchEntry>, now: u64) {
    let total = entries.len();
    let mut bytes = 0;
    for (i, e) in entries.iter_mut().enumerate() {
        // Use the same trusted receipt clock as task state. A skewed or
        // unsigned-overflowing worker timestamp must not corrupt SQL replay.
        e.ts_ms = now;
        if e.message.len() > LOG_LINE_BYTES {
            e.message = log_preview(std::mem::take(&mut e.message));
        }
        if i >= LOG_BATCH_ENTRIES || bytes + e.message.len() > LOG_BATCH_BYTES {
            entries.truncate(i);
            while entries.len() >= LOG_BATCH_ENTRIES || bytes + 96 > LOG_BATCH_BYTES {
                bytes -= entries
                    .pop()
                    .expect("nonempty over-budget batch")
                    .message
                    .len();
            }
            entries.push(LogBatchEntry {
                stream: EventStreamKind::System,
                ts_ms: now,
                message: format!("Hub log limit: dropped {} entries", total - entries.len()),
            });
            return;
        }
        bytes += e.message.len();
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    fn reconcile_idle_hosts(&self, caller: &str, owners: Vec<IdleResident>) -> Result<(), String> {
        if owners.len() > RESIDENT_CAPACITY {
            return Err("resident inventory exceeds worker capacity".into());
        }
        let mut seen = std::collections::BTreeSet::new();
        for owner in &owners {
            if owner.task_id.len() > 128
                || !valid_resident_handle(&owner.session_id)
                || !seen.insert(&owner.task_id)
            {
                return Err("invalid resident inventory".into());
            }
        }
        for owner in owners {
            let Some(task) = self.storage.get_task(&owner.task_id)? else {
                continue;
            };
            if task.resident_release() == Some(ResidentRelease::Requested) {
                if let Some(exact) = task.completed_resident(caller).filter(|exact| {
                    exact.session_id == owner.session_id
                        && exact.attempt.turn_count == owner.completed_turn
                }) {
                    if !self
                        .signals
                        .send_to_node(caller, HubToNodeFrame::ReleaseResident { owner: exact })
                    {
                        break;
                    }
                }
                continue;
            }
            let Some(session) = &task.session else {
                continue;
            };
            // Only a definitive non-resumable state authorizes cleanup. An
            // inventory cannot reassign an owner, resume a turn or set state.
            if task.req.is_resident()
                && task.assigned_node_id.as_deref() == Some(caller)
                && session.node_id == caller
                && session.mode == AgentSessionMode::HerdrInteractive
                && session.session_id.as_ref() == Some(&owner.session_id)
                && matches!(task.state, TaskState::Cancelled | TaskState::Failed)
                && task.retry_count == 0
                && matches!(
                    session.turn_count.checked_sub(owner.completed_turn),
                    Some(0 | 1)
                )
            {
                // A failed send is retried by the next inventory, not by
                // treating the task as active again.
                if !self.signals.send_to_node(
                    caller,
                    HubToNodeFrame::CancelTask {
                        task_id: owner.task_id,
                        created_at_ms: Some(task.created_at_ms),
                        attempt: Some(task.attempt()),
                        session_id: Some(owner.session_id),
                    },
                ) {
                    break;
                }
            }
        }
        Ok(())
    }

    fn resident_host_exited(&self, caller: &str, owner: ResidentIdentity) -> Result<(), String> {
        if owner.task_id.len() > 128 || !valid_resident_handle(&owner.session_id) {
            return Err("invalid resident exit receipt".into());
        }
        let Some(mut task) = self.storage.get_task(&owner.task_id)? else {
            return Ok(());
        };
        if task.completed_resident(caller).as_ref() != Some(&owner) {
            return Ok(());
        }
        match task.resident_release() {
            None => return Ok(()),
            Some(ResidentRelease::Requested) => {
                task.session
                    .as_mut()
                    .expect("completed resident")
                    .resident_release = Some(ResidentRelease::HostExited);
                task.updated_at_ms = self.clock.now_ms();
                self.storage.upsert_task(&task)?;
                self.log_committed(
                    &task.task_id,
                    "Node confirmed original Herdr host exit",
                    task.updated_at_ms,
                );
            }
            Some(ResidentRelease::HostExited) => {}
        }
        // A duplicate receipt only repeats this acknowledgement. Never
        // forget the node's exit evidence before the Hub records it.
        self.signals
            .send_to_node(caller, HubToNodeFrame::ResidentExitRecorded { owner });
        Ok(())
    }

    /// Hosts check socket ownership before entering this synchronous mutation.
    pub fn handle_node_frame(&self, caller: &str, frame: NodeToHubFrame) -> Result<(), String> {
        match frame {
            NodeToHubFrame::LoomDrain if caller.starts_with("orch-loom-") => {
                self.drain_loom(caller)
            }
            NodeToHubFrame::LoomResume if caller.starts_with("orch-loom-") => {
                self.resume_loom(caller)
            }
            NodeToHubFrame::Heartbeat {
                node_id,
                metrics,
                workspaces,
                ts_ms,
            } if node_id == caller => self.update_heartbeat(caller, metrics, workspaces, ts_ms),
            NodeToHubFrame::ResidentInventory { owners } => {
                self.reconcile_idle_hosts(caller, owners)
            }
            NodeToHubFrame::ResidentHostExited { owner } => {
                self.resident_host_exited(caller, owner)
            }
            // Version negotiation alone is not evidence that a particular
            // frame belongs to this attempt. Ignore an uncorrelated frame
            // without disconnecting the current worker and causing retries.
            NodeToHubFrame::TaskStateUpdate { attempt: None, .. }
            | NodeToHubFrame::TaskLog { attempt: None, .. }
            | NodeToHubFrame::TaskLogBatch { attempt: None, .. }
            | NodeToHubFrame::TerminalSnapshot { attempt: None, .. } => Ok(()),
            NodeToHubFrame::TaskStateUpdate {
                task_id,
                attempt,
                state,
                exit_code,
                summary,
                session_id,
                ..
            } => self.apply_attempt_update(
                Some(caller),
                &task_id,
                attempt,
                state,
                exit_code,
                summary,
                session_id,
                self.clock.now_ms(),
            ),
            NodeToHubFrame::TaskLog {
                task_id,
                attempt,
                stream,
                message,
                ..
            } => self.append_attempt_logs(
                caller,
                &task_id,
                attempt,
                &[LogBatchEntry {
                    stream,
                    message: log_preview(message),
                    ts_ms: self.clock.now_ms(),
                }],
            ),
            NodeToHubFrame::TaskLogBatch {
                task_id,
                attempt,
                mut entries,
            } => {
                bound_node_logs(&mut entries, self.clock.now_ms());
                self.append_attempt_logs(caller, &task_id, attempt, &entries)
            }
            NodeToHubFrame::TerminalSnapshot {
                task_id,
                attempt,
                screen,
                osc_status,
                ..
            } => self.apply_attempt_snapshot(caller, &task_id, attempt, screen, osc_status),
            NodeToHubFrame::Pong { .. } => Ok(()),
            _ => Err("node identity changed on authenticated connection".into()),
        }
    }
}

#[test]
fn oversized_legacy_output_is_bounded_without_rejecting_the_task() {
    for message in ["x".to_string(), "汉".repeat(LOG_LINE_BYTES)] {
        let mut batch = vec![
            LogBatchEntry {
                stream: EventStreamKind::Stdout,
                ts_ms: 1,
                message
            };
            80
        ];
        bound_node_logs(&mut batch, 2);
        assert!(batch.len() <= LOG_BATCH_ENTRIES);
        assert!(batch.iter().all(|e| e.message.len() <= LOG_LINE_BYTES));
        assert!(batch.iter().map(|e| e.message.len()).sum::<usize>() <= LOG_BATCH_BYTES);
        let last = batch.last().unwrap();
        assert_eq!(last.stream, EventStreamKind::System);
        assert_eq!(
            last.message,
            format!("Hub log limit: dropped {} entries", 81 - batch.len())
        );
    }
}
