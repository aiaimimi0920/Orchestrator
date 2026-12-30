use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_router::RouteDecision;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    /// One maintenance pass for interrupted admissions, never called by a
    /// lookup/replay. Read bodies individually; 64 full rows can exhaust WASM.
    pub fn recover_admissions(&self, ids: impl IntoIterator<Item = String>) -> Result<(), String> {
        let mut ids = ids.into_iter().peekable();
        if ids.peek().is_none() {
            return Ok(());
        }
        let mut nodes = self.storage.list_nodes(false)?;
        for node in &mut nodes {
            node.online = node.online && self.signals.is_node_connected(&node.node_id);
        }
        if !nodes.iter().any(|node| node.online) {
            return Ok(());
        }
        for id in ids {
            let mut task = self.storage.get_task(&id)?.ok_or("missing admitted task")?;
            if task.task_id != id
                || task.state != TaskState::Queued
                || task.assigned_node_id.is_some()
                || task.score_breakdown.is_some()
                || task.req.target_kind != TaskTargetKind::DirectNode
                || task.req.requires_approval
                || task.retry_count != 0
                || task.session.is_some()
            {
                return Err("inconsistent initial routing record".into());
            }
            let now = self.clock.now_ms();
            let Some(route) = self.router.match_node(&nodes, &task.req, &id, &[]) else {
                self.park_in_pending_queue(&mut task, now)?;
                continue;
            };
            // Return to the ordinary FIFO *before* preparing leases or
            // snapshots. A persistent delivery write failure must not spend
            // quota on each sweep. Reconnect/slot release still drives FIFO.
            task.score_breakdown = Some("Queued: recovering interrupted initial route".into());
            task.updated_at_ms = now;
            self.storage.upsert_task(&task)?;
            let node = nodes
                .iter_mut()
                .find(|n| n.node_id == route.target_node_id)
                .expect("router selected a node from this snapshot");
            self.dispatch_selected(&mut task, route, now)?;
            if task.state == TaskState::Dispatched {
                node.metrics.active_tasks += 1;
            } else if task.state == TaskState::Queued {
                node.online = false;
            }
        }
        Ok(())
    }

    pub(super) fn route_and_dispatch_existing(
        &self,
        record: &mut TaskRecord,
        excluded_nodes: &[String],
    ) -> Result<(), String> {
        let route = self.select_route(record, excluded_nodes)?;
        self.apply_route(record, route)
    }

    /// Pure preflight: a rejected new submission must not leave queue entries,
    /// edges, events or a spent submission key.
    pub(super) fn select_route(
        &self,
        record: &TaskRecord,
        excluded_nodes: &[String],
    ) -> Result<Option<RouteDecision>, String> {
        let nodes = self.storage.list_nodes(false)?;
        self.select_route_for_nodes(&nodes, record, excluded_nodes)
    }

    pub(super) fn select_route_for_nodes(
        &self,
        nodes: &[NodeProfile],
        record: &TaskRecord,
        excluded_nodes: &[String],
    ) -> Result<Option<RouteDecision>, String> {
        if record.req.target_kind != TaskTargetKind::DirectNode {
            return Err("cannot dispatch a Loom target to a direct node".into());
        }
        if crate::settings::is_cloud_delegated_payload(&record.req.payload) {
            return Ok(None);
        }
        let decision = self
            .router
            .select_node_excluding(nodes, &record.req, &record.task_id, excluded_nodes)
            .or_else(|err| {
                if excluded_nodes.is_empty() {
                    Err(err)
                } else {
                    self.router.select_node(nodes, &record.req, &record.task_id)
                }
            });
        match decision {
            Ok(d) => Ok(Some(d)),
            // A newly submitted impossible request fails fast. An already
            // accepted step cannot wait for an upstream event that just fired.
            Err(_)
                if record.state == TaskState::BlockedByDependencies
                    || !excluded_nodes.is_empty()
                    || self.router.has_potentially_capable_node(nodes, &record.req) =>
            {
                Ok(None)
            }
            Err(err) => Err(err.to_string()),
        }
    }

    pub(super) fn apply_route(
        &self,
        record: &mut TaskRecord,
        decision: Option<RouteDecision>,
    ) -> Result<(), String> {
        let now = self.clock.now_ms();
        match decision {
            Some(d) => self.dispatch_selected(record, d, now),
            None => self.park_in_pending_queue(record, now),
        }
    }

    pub(super) fn dispatch_selected(
        &self,
        record: &mut TaskRecord,
        decision: RouteDecision,
        now: u64,
    ) -> Result<(), String> {
        let is_connected = self.signals.is_node_connected(&decision.target_node_id);
        record.state = TaskState::Queued;
        record.assigned_node_id = Some(decision.target_node_id.clone());
        // A retry previously requiring live staging must not silently downgrade to latest.
        let mut next_plan = decision.sync_plan;
        if let (
            Some(SyncPlan::WanSnapshot {
                object_key: previous,
                ..
            }),
            SyncPlan::WanSnapshot { object_key, .. },
        ) = (&record.sync_plan, &mut next_plan)
        {
            if previous.starts_with(STAGED_SNAPSHOT_PREFIX) {
                object_key.clone_from(previous);
            }
        }
        record.sync_plan = Some(next_plan);
        record.score_breakdown = Some(decision.explanation.clone());
        record.updated_at_ms = now;

        // A failed log write must never make an already sent dispatch look
        // like a rejected submission. This records the route, not delivery.
        if let Err(error) = self.log_system(
            &record.task_id,
            format!("Routed: {}", decision.explanation),
            now,
        ) {
            if self.storage.get_task_state(&record.task_id)?.is_none() {
                return Err(error);
            }
            self.storage.diagnostic_failure();
        }
        if is_connected {
            self.deliver_task(record, &decision.target_node_id, now)?;
        } else {
            self.storage.upsert_task(record)?;
        }
        Ok(())
    }

    pub(super) fn check_loom_delivery(
        &self,
        task: &TaskRecord,
        node: Option<&NodeProfile>,
    ) -> Result<(), String> {
        let node = node.ok_or("missing Loom executor")?;
        self.build_service()?.require_loom_task(node, &task.req)?;
        if !orch_router::ssh_request_matches(node, &task.req) {
            return Err("Loom executor project or authorization changed".into());
        }
        if task.req.is_resident() {
            // The initial approval precedes route selection, so no sync plan
            // exists yet. Check the actual assignment again before sending.
            if task.state == TaskState::AwaitingApproval {
                task.req.validate_resident()?;
                if !task.req.resident_allowed_on(node) {
                    return Err("Herdr target is no longer authorized".into());
                }
            } else {
                task.validate_resident_target(node)?;
            }
        }
        Ok(())
    }

    pub(super) fn fail_preparation(
        &self,
        task: &mut TaskRecord,
        now: u64,
        reason: String,
    ) -> Result<(), String> {
        task.redact_grants();
        task.state = TaskState::Failed;
        task.updated_at_ms = now;
        let message = format!("Dispatch preparation failed: {reason}");
        task.summary = Some(message.clone());
        self.storage.upsert_task(task)?;
        self.log_committed(&task.task_id, message, now);
        self.advance_dag_dependents(&task.task_id, task.state)
    }

    /// A negative send is a known non-delivery, not a running task or a spent retry.
    pub(super) fn deliver_task(
        &self,
        task: &mut TaskRecord,
        node_id: &str,
        now: u64,
    ) -> Result<bool, String> {
        // Recheck on delayed delivery too: the same node_id may now run
        // an older binary or no longer authorize this project.
        let mut resident_check = Ok(());
        if node_id.starts_with("orch-loom-") {
            let row = self.storage.get_node_auth_raw(node_id)?;
            resident_check = self.check_loom_delivery(task, row.as_ref().map(|(_, node)| node));
        } else if task.req.is_resident() {
            let (_, node) = self
                .storage
                .get_node_auth_raw(node_id)?
                .ok_or("missing Herdr worker")?;
            resident_check = task.validate_resident_target(&node).map_err(str::to_owned);
        }
        if let Err(reason) = resident_check.and_then(|_| self.prepare_delivery(task, now)) {
            self.fail_preparation(task, now, reason)?;
            return Ok(false);
        }
        if let TaskPayload::AgentDispatch { session_mode, .. } = &task.req.payload {
            match &mut task.session {
                Some(s) => {
                    if s.turn_count == 0 && task.retry_count > 0 {
                        // Turn zero launches a fresh agent, possibly on another node.
                        s.session_id = None;
                        s.last_screen = None;
                        s.last_screen_at_ms = None;
                    }
                    s.node_id = node_id.to_string();
                }
                None => {
                    task.session = Some(AgentSessionHandle {
                        mode: *session_mode,
                        resident_release: None,
                        session_id: None,
                        node_id: node_id.to_string(),
                        turn_count: 0,
                        pending_question: None,
                        follow_up_prompt: None,
                        last_screen: None,
                        last_screen_at_ms: None,
                    });
                }
            }
        } else {
            // Non-agent jobs may have a synthetic session solely for an
            // on-demand screen. It is not a continuation capability and
            // must not be delivered to the next worker on a retry.
            task.session = None;
        }
        // Allocate the correlation ID before delivery. Even if the first
        // completion is still in transit, cancellation can name the exact host.
        if task.req.is_resident() {
            let session = task.session.as_mut().expect("agent dispatch session");
            if session.turn_count == 0 {
                session.session_id = Some(format!("hc1:{}", self.clock.random_hex(16)));
            }
        }
        let delegated_mcp_token = match &task.req.payload {
            _ if task.req.is_resident() => Some(self.vault.mint_resident_grant(task, node_id, now)),
            TaskPayload::AgentDispatch { .. } => {
                Some(self.vault.mint_agent_grant(task, node_id, now))
            }
            _ => None,
        };
        task.state = TaskState::Dispatched;
        task.updated_at_ms = now;
        let frame = HubToNodeFrame::DispatchTask {
            task: Box::new(task.clone()),
            delegated_mcp_token,
        };
        task.redact_grants();
        self.storage.upsert_task(task)?;
        if self.signals.send_to_node(node_id, frame) {
            return Ok(true);
        }
        // Keep the assignment. Reconnect refreshes snapshot tickets before delivery.
        task.state = TaskState::Queued;
        if let Some(s) = task.session.as_mut() {
            if s.mode == AgentSessionMode::HerdrInteractive && s.turn_count == 0 {
                s.session_id = None;
            }
        }
        self.storage.upsert_task(task)?;
        self.log_committed(
            &task.task_id,
            format!("Dispatch not delivered; waiting for '{node_id}' to reconnect"),
            now,
        );
        Ok(false)
    }

    pub(super) fn route_retry(
        &self,
        task: &mut TaskRecord,
        excluded: &[String],
        now: u64,
    ) -> Result<(), String> {
        // If there is no viable route yet, the retry belongs to the pending queue,
        // not to the slot or socket that reported the failure.
        task.state = TaskState::Queued;
        task.assigned_node_id = None;
        if let Some(session) = &mut task.session {
            session.last_screen = None;
            session.last_screen_at_ms = None;
        }
        task.updated_at_ms = now;
        self.storage.upsert_task(task)?;
        self.route_and_dispatch_existing(task, excluded)
    }

    fn park_in_pending_queue(&self, record: &mut TaskRecord, now: u64) -> Result<(), String> {
        let first_park = record.score_breakdown.is_none() || record.state != TaskState::Queued;
        let cloud_delegated = crate::settings::is_cloud_delegated_payload(&record.req.payload);
        record.state = TaskState::Queued;
        record.assigned_node_id = None;
        record.score_breakdown = Some(if cloud_delegated {
            "Queued: awaiting NAccount first-party cloud execution".into()
        } else {
            "Queued: waiting for a matching worker with an available slot".into()
        });
        record.updated_at_ms = now;
        self.storage.upsert_task(record)?;
        if first_park {
            self.log_committed(
                &record.task_id,
                if cloud_delegated {
                    "Queued for NAccount first-party cloud delegation"
                } else {
                    "No matching worker available; parked in elastic FIFO queue"
                },
                now,
            );
        }
        Ok(())
    }
}
