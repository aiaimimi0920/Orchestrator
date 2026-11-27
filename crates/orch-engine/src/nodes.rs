use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_vault::constant_time_token_eq;
use sha2::{Digest, Sha256};

const LEASE_AUDIT_RETENTION_MS: u64 = 7 * 86_400 * 1000;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn create_pairing_code(
        &self,
        req: CreatePairingCodeRequest,
    ) -> Result<CreatePairingCodeResponse, String> {
        let now = self.clock.now_ms();
        let _ = self
            .storage
            .prune_expired(now, now.saturating_sub(LEASE_AUDIT_RETENTION_MS));
        let ttl = req.ttl_secs.clamp(60, 86_400);
        let expires_at_ms = now + ttl * 1000;
        let code = format!("orch_pair_{}", self.clock.random_hex(12));
        self.storage
            .insert_pairing_code(&code, &req.label, expires_at_ms)?;
        Ok(CreatePairingCodeResponse {
            pairing_code: code,
            expires_at_ms,
        })
    }

    pub fn complete_pairing(
        &self,
        req: CompletePairingRequest,
    ) -> Result<CompletePairingResponse, String> {
        let now = self.clock.now_ms();
        let Some(exp_ms) = self.storage.consume_pairing_code(&req.pairing_code)? else {
            return Err("invalid or already consumed pairing code".into());
        };
        if exp_ms < now {
            return Err("pairing code expired".into());
        }

        let node_token = format!("orch_node_{}", self.clock.random_hex(24));
        let token_hash = hex::encode(Sha256::digest(node_token.as_bytes()));
        let mut profile = req.profile;
        profile.online = false;
        profile.last_heartbeat_ms = now;

        self.storage
            .upsert_node(&profile.node_id, Some(&token_hash), &profile, now)?;

        Ok(CompletePairingResponse {
            node_id: profile.node_id,
            node_token,
        })
    }

    pub fn validate_node_credentials(
        &self,
        node_id: &str,
        node_token: &str,
        profile: &NodeProfile,
    ) -> Result<(), String> {
        if node_id != profile.node_id {
            return Err("authenticated node and profile IDs differ".into());
        }
        let Some((expected_hash, _existing)) = self.storage.get_node_with_token_hash(node_id)?
        else {
            return Err(format!("unknown node_id '{node_id}'"));
        };
        let actual_hash = hex::encode(Sha256::digest(node_token.as_bytes()));
        if !constant_time_token_eq(&expected_hash, &actual_hash) {
            return Err("invalid node token".into());
        }
        Ok(())
    }

    pub fn mark_node_connected(&self, mut profile: NodeProfile) -> Result<(), String> {
        let now = self.clock.now_ms();
        profile.online = true;
        profile.last_heartbeat_ms = now;
        self.storage
            .upsert_node(&profile.node_id, None, &profile, now)
    }

    pub fn update_heartbeat(
        &self,
        node_id: &str,
        metrics: NodeMetrics,
        workspaces: Vec<WorkspaceDescriptor>,
        _worker_ts_ms: u64,
    ) -> Result<(), String> {
        if let Some((_, mut profile)) = self.storage.get_node_with_token_hash(node_id)? {
            profile.online = true;
            profile.metrics = metrics;
            if !workspaces.is_empty() {
                profile.workspaces = workspaces;
            }
            let received = self.clock.now_ms();
            profile.last_heartbeat_ms = received;
            self.storage
                .upsert_node(node_id, None, &profile, received)?;
        }
        Ok(())
    }

    /// Reaps zombie/half-open nodes whose last heartbeat exceeded `stale_timeout_ms` and recovers their tasks!
    pub fn reap_stale_nodes(&self, stale_timeout_ms: u64) -> Result<usize, String> {
        self.reap_stale_nodes_with(stale_timeout_ms, |_| Ok(()))
    }

    pub fn reap_stale_nodes_with(
        &self,
        stale_timeout_ms: u64,
        mut revoke: impl FnMut(&str) -> Result<(), String>,
    ) -> Result<usize, String> {
        let now = self.clock.now_ms();
        let online_nodes = self.storage.list_nodes(true)?;
        let mut reaped = 0;
        for node in online_nodes {
            if now.saturating_sub(node.last_heartbeat_ms) > stale_timeout_ms {
                revoke(&node.node_id)?;
                self.handle_node_disconnect(&node.node_id)?;
                reaped += 1;
            }
        }
        let _ = self
            .storage
            .prune_expired(now, now.saturating_sub(LEASE_AUDIT_RETENTION_MS));
        Ok(reaped)
    }

    pub(super) fn adjust_node_active_tasks(&self, node_id: &str, delta: i32) {
        let now = self.clock.now_ms();
        if let Ok(Some((_, mut profile))) = self.storage.get_node_with_token_hash(node_id) {
            if delta > 0 {
                profile.metrics.active_tasks =
                    profile.metrics.active_tasks.saturating_add(delta as u32);
            } else if delta < 0 {
                profile.metrics.active_tasks = profile
                    .metrics
                    .active_tasks
                    .saturating_sub(delta.unsigned_abs());
            }
            let _ = self.storage.upsert_node(node_id, None, &profile, now);
        }
    }

    pub fn flush_queued_tasks_for_node(&self, node_id: &str) -> Result<(), String> {
        let now = self.clock.now_ms();
        let queued =
            self.storage
                .list_tasks_by_state_and_node(&[TaskState::Queued], Some(node_id), 64)?;
        for mut task in queued {
            if self.signals.is_node_connected(node_id) {
                if let Ok(Some((_, ref profile))) = self.storage.get_node_with_token_hash(node_id) {
                    if profile.metrics.active_tasks >= profile.metrics.max_concurrency {
                        break;
                    }
                }
                if !self.deliver_task(&mut task, node_id, now)? && task.state == TaskState::Queued {
                    break;
                }
            }
        }
        let _ = self.drain_pending_queue();
        Ok(())
    }

    /// Routes and dispatches unassigned `TaskState::Queued` tasks whenever capacity frees up or a node reconnects.
    pub fn drain_pending_queue(&self) -> Result<usize, String> {
        let queued = self
            .storage
            .list_tasks_by_state_and_node(&[TaskState::Queued], None, 64)?;
        let mut dispatched_count = 0;
        for mut task in queued {
            if self.route_and_dispatch_existing(&mut task, &[]).is_ok()
                && task.state == TaskState::Dispatched
            {
                dispatched_count += 1;
            }
        }
        Ok(dispatched_count)
    }

    pub fn handle_node_disconnect(&self, node_id: &str) -> Result<(), String> {
        let now = self.clock.now_ms();
        if let Some((_, mut profile)) = self.storage.get_node_with_token_hash(node_id)? {
            profile.online = false;
            profile.metrics.active_tasks = 0;
            profile.last_heartbeat_ms = now;
            self.storage.upsert_node(node_id, None, &profile, now)?;
        }

        loop {
            let in_flight = self.storage.list_tasks_by_state_and_node(
                &[TaskState::Dispatched, TaskState::Running],
                Some(node_id),
                128,
            )?;
            if in_flight.is_empty() {
                break;
            }
            for mut task in in_flight {
                let max_retries = task.req.max_retries.min(5);
                if task.retry_count < max_retries {
                    task.retry_count += 1;
                    self.log_system(
                        &task.task_id,
                        format!(
                            "Node '{node_id}' disconnected mid-flight; scheduling retry {}/{}",
                            task.retry_count, max_retries
                        ),
                        now,
                    )?;
                    self.route_retry(&mut task, &[node_id.to_string()], now)?;
                } else {
                    task.state = TaskState::Failed;
                    task.updated_at_ms = now;
                    task.summary = Some(format!("Node '{node_id}' disconnected during execution"));
                    self.storage.upsert_task(&task)?;
                    self.log_system(
                        &task.task_id,
                        format!("Task failed: node '{node_id}' disconnected"),
                        now,
                    )?;
                    self.advance_dag_dependents(&task.task_id, TaskState::Failed)?;
                }
            }
        }
        Ok(())
    }

    pub fn remove_node(&self, node_id: &str) -> Result<bool, String> {
        self.handle_node_disconnect(node_id)?;
        self.storage.delete_node(node_id)
    }
}
