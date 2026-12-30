use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_vault::constant_time_token_eq;
use sha2::{Digest, Sha256};

pub(crate) fn cloud_code_key(id: &str, code: &str) -> String {
    format!(
        "cloud:{}",
        hex::encode(Sha256::digest(format!("{id}:{code}")))
    )
}

// On the wire these are claims. Only pairing against a scoped code can
// persist them; a replacement socket must match the original credential.
pub(crate) fn loom_scope(profile: &NodeProfile) -> Option<&'static str> {
    if !profile.node_id.starts_with("orch-loom-")
        || !profile.tags.iter().any(|tag| tag == "loom-managed-v1")
    {
        return None;
    }
    Some(if profile.tags.iter().any(|tag| tag == "loom-otter-v1") {
        "otter"
    } else {
        "local"
    })
}

fn restrict_executor(profile: &mut NodeProfile) {
    if profile.node_id.starts_with("orch-loom-") {
        profile.metrics.max_concurrency = if profile.tags.iter().any(|s| s == "loom:draining") {
            0
        } else {
            let slots = orch_protocol::evaluator_policy(profile).map_or(1, |(n, _)| n);
            profile.metrics.max_concurrency.min(slots)
        };
    } else if !profile.node_id.starts_with("orch-cloud-") {
        return;
    }
    profile.workspaces.retain_mut(|w| {
        w.is_primary_worktree = false;
        w.lan_git_url = None;
        !w.project_id.trim().is_empty() && !w.root_path.trim().is_empty()
    });
    profile.agents.clear();
    profile.apps.clear();
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    fn restrict_registration(profile: &mut NodeProfile, managed: bool) {
        if profile.node_id.starts_with("orch-loom-") {
            profile.tags.retain(|tag| {
                tag != "loom:draining"
                    && (managed
                        || !(tag.starts_with("herdr:")
                            || tag.starts_with("loom-")
                            || tag.starts_with("loom:")))
            });
        }
        restrict_executor(profile);
    }

    // Serialized with dispatch. A heartbeat sent before the acknowledgement must
    // not resurrect capacity without a fresh registration or an explicit abort.
    pub(super) fn drain_loom(&self, id: &str) -> Result<(), String> {
        let (_, mut node) = self
            .storage
            .get_node_with_token_hash(id)?
            .ok_or("unknown executor")?;
        let idle = id.starts_with("orch-loom-")
            && node.online
            && node.metrics.active_tasks == 0
            && node.tags.iter().any(|s| s == "loom-managed-v1");
        if idle && !node.tags.iter().any(|s| s == "loom:draining") {
            node.tags.push("loom:draining".into());
            node.metrics.max_concurrency = 0;
            self.storage
                .upsert_node(id, None, &node, self.clock.now_ms())?;
        }
        self.signals
            .send_to_node(id, HubToNodeFrame::LoomDrainAck { idle });
        Ok(())
    }
    pub(super) fn resume_loom(&self, id: &str) -> Result<(), String> {
        let (_, mut node) = self
            .storage
            .get_node_with_token_hash(id)?
            .ok_or("unknown executor")?;
        if node.tags.iter().any(|s| s == "loom:draining") {
            node.tags.retain(|s| s != "loom:draining");
            // A normal heartbeat must supply fresh capacity.
            self.storage
                .upsert_node(id, None, &node, self.clock.now_ms())?;
        }
        Ok(())
    }
    pub fn create_pairing_code(
        &self,
        req: CreatePairingCodeRequest,
    ) -> Result<CreatePairingCodeResponse, String> {
        let now = self.clock.now_ms();
        let expires_at_ms = now + req.lifetime_ms();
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
        let id = req.profile.node_id.as_str();
        if !valid_node_id(id) || orch_protocol::is_ssh_node(id) {
            return Err("invalid node id".into());
        }
        let loom = id.starts_with("orch-loom-");
        let scope = loom_scope(&req.profile);
        let code = if loom || id.starts_with("orch-cloud-") {
            let prefix = if loom { "orch_loom_" } else { "orch_cloud_" };
            if (!loom && cloud_node(id).is_none())
                || !req.pairing_code.starts_with(prefix)
                || req.pairing_code.len() != prefix.len() + 48
                || !req
                    .profile
                    .workspaces
                    .iter()
                    .any(|w| !w.project_id.trim().is_empty() && !w.root_path.trim().is_empty())
                || self.storage.get_node_auth_raw(id)?.is_some()
            {
                return Err("invalid scoped pairing or workspace".into());
            }
            let mut key = cloud_code_key(id, &req.pairing_code);
            if loom {
                let target = self.build_service()?.require_loom_executor(id)?;
                if let Some(scope) = scope {
                    if target != scope {
                        return Err("wrong managed Loom target".into());
                    }
                    // Only the signed installation route, never pair_loom,
                    // promotes the key before returning the one-time code.
                    key.push(':');
                    key.push_str(scope);
                }
            }
            key
        } else {
            if req.pairing_code.starts_with("cloud:")
                || req.pairing_code.starts_with("orch_cloud_")
                || req.pairing_code.starts_with("orch_loom_")
            {
                return Err("invalid pairing code".into());
            }
            req.pairing_code
        };
        let Some(exp_ms) = self.storage.consume_pairing_code(&code)? else {
            return Err("invalid or already consumed pairing code".into());
        };
        let now = self.clock.now_ms();
        if exp_ms <= now {
            return Err("pairing code expired".into());
        }

        let node_token = format!("orch_node_{}", self.clock.random_hex(24));
        let mut hash_hex = [0u8; 64];
        hex::encode_to_slice(Sha256::digest(node_token.as_bytes()), &mut hash_hex)
            .expect("sha256 hex");
        let token_hash = std::str::from_utf8(&hash_hex).expect("ascii hex");
        let mut profile = req.profile;
        Self::restrict_registration(&mut profile, scope.is_some());
        profile.online = false;
        profile.metrics.active_tasks = 0;
        profile.last_heartbeat_ms = now;

        self.storage
            .upsert_node(&profile.node_id, Some(token_hash), &profile, now)?;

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
        if self.node_credentials_match(node_id, node_token, profile)? {
            Ok(())
        } else {
            Err("invalid node credentials".into())
        }
    }

    /// Only a definite mismatch warrants asking the operator to re-pair.
    /// Storage failures must remain retryable and must not revoke the owner.
    pub fn node_credentials_match(
        &self,
        node_id: &str,
        node_token: &str,
        profile: &NodeProfile,
    ) -> Result<bool, String> {
        if node_id != profile.node_id || orch_protocol::is_ssh_node(node_id) {
            return Ok(false);
        }
        let Some((expected_hash, existing)) = self.storage.get_node_auth_raw(node_id)? else {
            return Ok(false);
        };
        let mut actual_hex = [0u8; 64];
        hex::encode_to_slice(Sha256::digest(node_token.as_bytes()), &mut actual_hex)
            .expect("sha256 hex");
        let actual_hash = std::str::from_utf8(&actual_hex).expect("ascii hex");
        Ok(constant_time_token_eq(&expected_hash, actual_hash)
            && loom_scope(&existing) == loom_scope(profile))
    }

    pub fn mark_node_connected(&self, mut profile: NodeProfile) -> Result<(), String> {
        let managed = match loom_scope(&profile) {
            Some(scope) => self
                .storage
                .get_node_auth_raw(&profile.node_id)?
                .is_some_and(|(_, previous)| loom_scope(&previous) == Some(scope)),
            None => false,
        };
        Self::restrict_registration(&mut profile, managed);
        // Welcome alone doesn't prove the return channel works. The node sends
        // live capacity only after receiving Welcome, including on reconnect.
        if cloud_node(&profile.node_id).is_some() || profile.node_id.starts_with("orch-loom-") {
            profile.metrics.max_concurrency = 0;
        }
        let now = self.clock.now_ms();
        profile.online = true;
        profile.metrics.active_tasks = 0;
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
        if let Some((_, mut profile)) = self.storage.get_node_auth_raw(node_id)? {
            let previous = &profile.metrics;
            let regained_slots = previous.max_concurrency == 0 && metrics.max_concurrency > 0;
            let improved = !profile.online
                || metrics.max_concurrency > previous.max_concurrency
                || metrics.free_mem_mib > previous.free_mem_mib
                || metrics.free_disk_gib > previous.free_disk_gib
                || metrics.cpu_usage_pct < previous.cpu_usage_pct
                || (!workspaces.is_empty() && workspaces != profile.workspaces);
            profile.online = true;
            // Samples can predate our latest dispatch or observe an exit
            // before its completion frame. Only the Hub owns reservations.
            profile.metrics = NodeMetrics {
                active_tasks: 0,
                ..metrics
            };
            if !workspaces.is_empty()
                || cloud_node(node_id).is_some()
                || node_id.starts_with("orch-loom-")
            {
                profile.workspaces = workspaces;
            }
            restrict_executor(&mut profile);
            let received = self.clock.now_ms();
            profile.last_heartbeat_ms = received;
            self.storage
                .upsert_node(node_id, None, &profile, received)?;
            // Cloud Welcome deliberately advertises zero slots. The first live
            // heartbeat, not the handshake, can release work parked during sleep.
            if regained_slots && profile.metrics.max_concurrency > 0 {
                self.flush_assigned_queue(node_id)?;
            }
            if improved && profile.metrics.max_concurrency > 0 {
                self.drain_pending_queue()?;
            }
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
        Ok(reaped)
    }

    pub fn flush_queued_tasks_for_node(&self, node_id: &str) -> Result<(), String> {
        self.flush_assigned_queue(node_id)?;
        self.reconcile_blocked_steps()?;
        self.drain_pending_queue()?;
        Ok(())
    }

    pub(super) fn flush_assigned_queue(&self, node_id: &str) -> Result<(), String> {
        if !self.signals.is_node_connected(node_id) {
            return Ok(());
        }
        let (_, profile) = self
            .storage
            .get_node_with_token_hash(node_id)?
            .ok_or_else(|| format!("unknown node_id '{node_id}'"))?;
        let mut free = profile
            .metrics
            .max_concurrency
            .saturating_sub(profile.metrics.active_tasks);
        while free > 0 {
            let limit = free.min(64) as usize;
            let queued =
                self.storage
                    .list_task_page(TaskState::Queued, Some(node_id), None, limit)?;
            if queued.is_empty() {
                break;
            }
            // Delivered and failed preparations both leave this queue. A send
            // failure keeps its assignment and must wait for a later reconnect.
            for mut task in queued {
                if self.deliver_task(&mut task, node_id, self.clock.now_ms())? {
                    free -= 1;
                } else if task.state == TaskState::Queued {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    /// Scan past incompatible work without rewriting it or reloading every
    /// node for each row. Hosts serialize scheduling mutations during a drain.
    pub fn drain_pending_queue(&self) -> Result<usize, String> {
        const PAGE: usize = 64;
        let mut queued = self
            .storage
            .list_task_page(TaskState::Queued, None, None, PAGE)?;
        if queued.is_empty() {
            return Ok(0);
        }
        let mut nodes = self.storage.list_nodes(false)?;
        let mut dispatched_count = 0;
        loop {
            for task in &mut queued {
                if !nodes
                    .iter()
                    .any(|n| n.online && n.metrics.active_tasks < n.metrics.max_concurrency)
                {
                    return Ok(dispatched_count);
                }
                if task.req.target_kind != TaskTargetKind::DirectNode {
                    continue;
                }
                let Some(decision) = self
                    .router
                    .match_node(&nodes, &task.req, &task.task_id, &[])
                else {
                    continue;
                };
                let node = nodes
                    .iter_mut()
                    .find(|n| n.node_id == decision.target_node_id)
                    .expect("router selected a node from this snapshot");
                self.dispatch_selected(task, decision, self.clock.now_ms())?;
                if task.state == TaskState::Dispatched {
                    node.metrics.active_tasks += 1;
                    dispatched_count += 1;
                }
            }
            if queued.len() < PAGE {
                break;
            }
            let last = &queued[PAGE - 1];
            queued = self.storage.list_task_page(
                TaskState::Queued,
                None,
                Some((last.created_at_ms, &last.task_id)),
                PAGE,
            )?;
        }
        Ok(dispatched_count)
    }

    pub fn handle_node_disconnect(&self, node_id: &str) -> Result<(), String> {
        let now = self.clock.now_ms();
        if let Some((_, mut profile)) = self.storage.get_node_auth_raw(node_id)? {
            profile.online = false;
            profile.metrics.active_tasks = 0;
            profile.last_heartbeat_ms = now;
            self.storage.upsert_node(node_id, None, &profile, now)?;
        }

        let mut excluded: Option<[String; 1]> = None;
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
                if let Some(session) = &mut task.session {
                    session.pending_question = None;
                }
                let max_retries = task.req.retry_limit();
                if task.req.retry_on_disconnect && task.retry_count < max_retries {
                    task.retry_count += 1;
                    self.log_committed(
                        &task.task_id,
                        format!(
                            "Node '{node_id}' disconnected mid-flight; scheduling retry {}/{}",
                            task.retry_count, max_retries
                        ),
                        now,
                    );
                    let ex = excluded.get_or_insert_with(|| [node_id.to_string()]);
                    self.route_retry(&mut task, ex, now)?;
                } else {
                    task.state = TaskState::Failed;
                    task.updated_at_ms = now;
                    let reason = format!("Node '{node_id}' disconnected; execution outcome unknown; verify side effects before retrying");
                    task.summary = Some(reason.clone());
                    self.storage.upsert_task(&task)?;
                    self.log_committed(&task.task_id, reason, now);
                    self.notify_parent_of_subtask(&task, now);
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
