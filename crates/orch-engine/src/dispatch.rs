use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub(super) fn route_and_dispatch_existing(
        &self,
        record: &mut TaskRecord,
        excluded_nodes: &[String],
    ) -> Result<(), String> {
        let now = self.clock.now_ms();
        let nodes = self.storage.list_nodes(false)?;
        let decision = match self.router.select_node_excluding(
            &nodes,
            &record.req,
            &record.task_id,
            excluded_nodes,
        ) {
            Ok(d) => d,
            Err(_) if !excluded_nodes.is_empty() => {
                match self
                    .router
                    .select_node(&nodes, &record.req, &record.task_id)
                {
                    Ok(d) => d,
                    Err(e) => {
                        if !nodes.is_empty()
                            && self
                                .router
                                .has_potentially_capable_node(&nodes, &record.req)
                        {
                            return self.park_in_pending_queue(record, now);
                        }
                        return Err(e.to_string());
                    }
                }
            }
            Err(e) => {
                if !nodes.is_empty()
                    && self
                        .router
                        .has_potentially_capable_node(&nodes, &record.req)
                {
                    return self.park_in_pending_queue(record, now);
                }
                return Err(e.to_string());
            }
        };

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

        if is_connected {
            self.deliver_task(record, &decision.target_node_id, now)?;
        } else {
            self.storage.upsert_task(record)?;
        }
        self.log_system(
            &record.task_id,
            format!("Routed: {}", decision.explanation),
            now,
        )?;

        Ok(())
    }

    /// A negative send is a known non-delivery, not a running task or a spent retry.
    pub(super) fn deliver_task(
        &self,
        task: &mut TaskRecord,
        node_id: &str,
        now: u64,
    ) -> Result<bool, String> {
        if let Err(reason) = self.prepare_delivery(task, now) {
            task.state = TaskState::Failed;
            task.updated_at_ms = now;
            let message = format!("Dispatch preparation failed: {reason}");
            task.summary = Some(message.clone());
            self.storage.upsert_task(task)?;
            self.log_system(&task.task_id, message, now)?;
            self.advance_dag_dependents(&task.task_id, task.state)?;
            return Ok(false);
        }
        task.state = TaskState::Dispatched;
        task.updated_at_ms = now;
        self.storage.upsert_task(task)?;
        self.adjust_node_active_tasks(node_id, 1);
        if self.signals.send_to_node(
            node_id,
            &HubToNodeFrame::DispatchTask {
                task: Box::new(task.clone()),
            },
        ) {
            return Ok(true);
        }
        self.adjust_node_active_tasks(node_id, -1);
        // Keep the assignment. Reconnect refreshes snapshot tickets before delivery.
        task.state = TaskState::Queued;
        self.storage.upsert_task(task)?;
        self.log_system(
            &task.task_id,
            format!("Dispatch not delivered; waiting for '{node_id}' to reconnect"),
            now,
        )?;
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
        task.updated_at_ms = now;
        self.storage.upsert_task(task)?;
        if let Err(reason) = self.route_and_dispatch_existing(task, excluded) {
            self.log_system(
                &task.task_id,
                format!("Retry routing deferred: {reason}"),
                now,
            )?;
        }
        Ok(())
    }

    fn park_in_pending_queue(&self, record: &mut TaskRecord, now: u64) -> Result<(), String> {
        let first_park = record.score_breakdown.is_none() || record.state != TaskState::Queued;
        record.state = TaskState::Queued;
        record.assigned_node_id = None;
        record.score_breakdown =
            Some("Queued: waiting for capable node concurrency slot or reconnect".into());
        record.updated_at_ms = now;
        self.storage.upsert_task(record)?;
        if first_park {
            self.log_system(
                &record.task_id,
                "All capable worker slots busy or offline; parked in elastic FIFO queue",
                now,
            )?;
        }
        Ok(())
    }
}
