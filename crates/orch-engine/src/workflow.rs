use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_router::plan_workflow_dag;
use std::collections::HashMap;

enum DepEval {
    Ready,
    Blocked,
    FailedUpstream(String),
}

impl DepEval {
    fn observe(&mut self, id: &str, state: TaskState) {
        match state {
            TaskState::Succeeded => {}
            TaskState::Failed | TaskState::Cancelled
                if !matches!(self, Self::FailedUpstream(_)) =>
            {
                *self = Self::FailedUpstream(id.to_owned());
            }
            TaskState::Failed | TaskState::Cancelled => {}
            _ if matches!(self, Self::Ready) => *self = Self::Blocked,
            _ => {}
        }
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub(super) fn validate_request(&self, req: &mut SubmitTaskRequest) -> Result<(), String> {
        let mut workers = None;
        self.validate_request_with_nodes(req, &mut workers)
    }

    fn validate_request_with_nodes(
        &self,
        req: &mut SubmitTaskRequest,
        workers: &mut Option<Vec<NodeProfile>>,
    ) -> Result<(), String> {
        if req.target_kind != TaskTargetKind::DirectNode {
            return Err(
                "loom_directed and loom_delegated execution targets are not enabled in M0/M1 read-only catalog mode"
                    .into(),
            );
        }
        if !req.requires_approval
            && crate::settings::is_outbound_send_payload(&req.payload)
            && self.storage.get_workspace_settings()?.require_send_approval
        {
            req.requires_approval = true;
        }
        if req
            .pinned_node_id
            .as_deref()
            .is_some_and(orch_protocol::is_restricted_node)
        {
            req.requires_approval = true;
            let nodes = match workers {
                Some(nodes) => nodes,
                None => workers.insert(self.storage.list_nodes(false)?),
            };
            if let Some(id) = req
                .pinned_node_id
                .as_deref()
                .filter(|id| id.starts_with("orch-loom-"))
            {
                let node = nodes
                    .iter()
                    .find(|n| n.node_id == id)
                    .ok_or("missing Loom executor")?;
                self.build_service()?.require_loom_task(node, req)?;
            }
            if !self.router.has_potentially_capable_node(nodes, req) {
                return Err(
                    "Cloud, Loom or SSH requires a paired project, command, no retries, environment or leases"
                        .into(),
                );
            }
        }
        if req.wants_loom_output() && req.loom_output().is_none() {
            return Err("invalid Loom output request".into());
        }
        req.validate_resident()?;
        if req.is_resident() {
            let nodes = match workers {
                Some(nodes) => nodes,
                None => workers.insert(self.storage.list_nodes(false)?),
            };
            if !self.router.has_potentially_capable_node(nodes, req) {
                return Err("no registered Herdr adapter for this project and worker".into());
            }
        }
        if let Some(pid) = &mut req.parent_task_id {
            let trimmed = pid.trim();
            if trimmed.is_empty() || self.storage.get_task_state(trimmed)?.is_none() {
                return Err(format!("unknown parent_task_id '{pid}'"));
            }
            if trimmed.len() != pid.len() {
                *pid = trimmed.to_owned();
            }
        }
        Ok(())
    }

    pub fn submit_task_with_workflow(
        &self,
        mut req: SubmitTaskRequest,
        workflow_id: Option<String>,
    ) -> Result<TaskRecord, String> {
        self.validate_request(&mut req)?;
        self.submit_validated_task(req, workflow_id)
    }

    fn submit_validated_task(
        &self,
        req: SubmitTaskRequest,
        workflow_id: Option<String>,
    ) -> Result<TaskRecord, String> {
        let task_id = format!("task_{}", self.clock.random_hex(8));
        let mut record = self.initial_record(req, workflow_id, task_id)?;
        if !record.req.depends_on.is_empty() {
            self.storage
                .insert_task_dependencies(&record.task_id, &record.req.depends_on)?;
        }
        if record.state == TaskState::Queued {
            self.route_and_dispatch_existing(&mut record, &[])?;
        } else {
            self.storage.upsert_task(&record)?;
            self.log_initial_gate(&record);
        }
        Ok(record)
    }

    pub(super) fn initial_record(
        &self,
        req: SubmitTaskRequest,
        workflow_id: Option<String>,
        task_id: String,
    ) -> Result<TaskRecord, String> {
        let dep_state = self.evaluate_dependencies(&req.depends_on)?;
        Ok(self.make_record(req, workflow_id, task_id, dep_state))
    }

    fn make_record(
        &self,
        req: SubmitTaskRequest,
        workflow_id: Option<String>,
        task_id: String,
        dep_state: DepEval,
    ) -> TaskRecord {
        let now = self.clock.now_ms();
        let mut record = TaskRecord {
            task_id,
            workflow_id,
            req,
            state: TaskState::Queued,
            assigned_node_id: None,
            sync_plan: None,
            score_breakdown: None,
            granted_leases: Vec::new(),
            retry_count: 0,
            session: None,
            created_at_ms: now,
            updated_at_ms: now,
            exit_code: None,
            summary: None,
        };

        match dep_state {
            DepEval::Blocked => record.state = TaskState::BlockedByDependencies,
            DepEval::FailedUpstream(bad_dep) => {
                record.state = TaskState::Cancelled;
                record.summary = Some(format!("Skipped: upstream dependency '{bad_dep}' failed"));
            }
            DepEval::Ready if record.req.requires_approval => {
                record.state = TaskState::AwaitingApproval
            }
            DepEval::Ready => {}
        }
        record
    }

    pub(super) fn log_initial_gate(&self, record: &TaskRecord) {
        let message = match record.state {
            TaskState::BlockedByDependencies => "Waiting on upstream DAG dependencies",
            TaskState::AwaitingApproval => {
                "Paused at human-in-the-loop gate: awaiting explicit approval"
            }
            _ => return,
        };
        self.log_committed(&record.task_id, message, record.created_at_ms);
    }

    /// External IDs always refer to previously committed tasks. Local upstream
    /// states come from the in-memory plan, not from half-written database rows.
    pub(super) fn plan_records(
        &self,
        steps: Vec<WorkflowStepSpec>,
        workflow_id: &str,
        keyed: bool,
    ) -> Result<Vec<(String, TaskRecord)>, String> {
        let plan = plan_workflow_dag(steps).map_err(|e| e.to_string())?;
        if plan.iter().map(|s| s.task.depends_on.len()).sum::<usize>() > 4096 {
            return Err("workflow exceeds 4096 external dependency references".into());
        }
        let mut checked = HashMap::new();
        let mut workers = None;
        let mut records: Vec<(String, TaskRecord)> = Vec::with_capacity(plan.len());
        for mut step in plan {
            self.validate_request_with_nodes(&mut step.task, &mut workers)?;
            let mut deps = DepEval::Ready;
            for id in &step.task.depends_on {
                let state = match checked.entry(id.clone()) {
                    std::collections::hash_map::Entry::Occupied(e) => *e.get(),
                    std::collections::hash_map::Entry::Vacant(e) => {
                        *e.insert(self.dependency_state(id)?)
                    }
                };
                deps.observe(id, state);
            }
            for parent in step.parent_indices {
                let upstream = &records[parent].1;
                deps.observe(&upstream.task_id, upstream.state);
                step.task.depends_on.push(upstream.task_id.clone());
            }
            // Only check hard constraints here. Capacity must be read again
            // after each dispatch. Gated and blocked steps may gain workers.
            if matches!(deps, DepEval::Ready)
                && !step.task.requires_approval
                && !crate::settings::is_cloud_delegated_payload(&step.task.payload)
            {
                let nodes = match &workers {
                    Some(nodes) => nodes,
                    None => workers.insert(self.storage.list_nodes(false)?),
                };
                if !self.router.has_potentially_capable_node(nodes, &step.task) {
                    return Err(format!(
                        "workflow step '{}' has no registered worker matching its constraints",
                        step.key
                    ));
                }
            }
            let id = if keyed {
                format!("task_w{}", self.clock.random_hex(16))
            } else {
                format!("task_{}", self.clock.random_hex(8))
            };
            let record = self.make_record(step.task, Some(workflow_id.to_owned()), id, deps);
            records.push((step.key, record));
        }
        Ok(records)
    }

    fn dependency_state(&self, id: &str) -> Result<TaskState, String> {
        self.storage
            .get_task_state(id)?
            .ok_or_else(|| format!("unknown dependency task_id '{id}'"))
    }

    fn evaluate_dependencies(&self, deps: &[String]) -> Result<DepEval, String> {
        let mut result = DepEval::Ready;
        for dep_id in deps {
            result.observe(dep_id, self.dependency_state(dep_id)?);
        }
        Ok(result)
    }

    /// Recover a transition committed before its downstream work. This is a
    /// boot/reconnect path, not part of heartbeat processing. Hosts serialize it.
    pub fn reconcile_blocked_steps(&self) -> Result<(), String> {
        const PAGE: usize = 64;
        let mut after: Option<(u64, String)> = None;
        loop {
            let page = self.storage.list_task_page(
                TaskState::BlockedByDependencies,
                None,
                after.as_ref().map(|(ms, id)| (*ms, id.as_str())),
                PAGE,
            )?;
            let full = page.len() == PAGE;
            for candidate in page {
                after = Some((candidate.created_at_ms, candidate.task_id.clone()));
                // Earlier cascades may have consumed another row on this page.
                if self.storage.get_task_state(&candidate.task_id)?
                    != Some(TaskState::BlockedByDependencies)
                {
                    continue;
                }
                if candidate.req.depends_on.is_empty() {
                    return Err("blocked task without dependencies".into());
                }
                let deps = self.evaluate_dependencies(&candidate.req.depends_on)?;
                if let Some(id) = self.resolve_blocked(candidate, deps)? {
                    self.advance_dag_dependents(&id, TaskState::Cancelled)?;
                }
            }
            if !full {
                return Ok(());
            }
        }
    }

    fn resolve_blocked(
        &self,
        mut candidate: TaskRecord,
        deps: DepEval,
    ) -> Result<Option<String>, String> {
        let now = self.clock.now_ms();
        match deps {
            DepEval::Blocked => {}
            DepEval::FailedUpstream(id) => {
                let reason = format!("Skipped: upstream dependency '{id}' failed");
                candidate.state = TaskState::Cancelled;
                candidate.updated_at_ms = now;
                candidate.summary = Some(reason.clone());
                self.storage.upsert_task(&candidate)?;
                self.log_committed(&candidate.task_id, reason, now);
                return Ok(Some(candidate.task_id));
            }
            DepEval::Ready if candidate.req.requires_approval => {
                candidate.state = TaskState::AwaitingApproval;
                candidate.updated_at_ms = now;
                self.storage.upsert_task(&candidate)?;
                self.log_committed(
                    &candidate.task_id,
                    "All upstream dependencies succeeded; awaiting approval gate",
                    now,
                );
            }
            DepEval::Ready => {
                self.log_committed(
                    &candidate.task_id,
                    "All upstream dependencies succeeded; dispatching step",
                    now,
                );
                self.route_and_dispatch_existing(&mut candidate, &[])?;
            }
        }
        Ok(None)
    }

    pub(super) fn advance_dag_dependents(
        &self,
        initial_finished_id: &str,
        initial_outcome: TaskState,
    ) -> Result<(), String> {
        let mut worklist = vec![(initial_finished_id.to_string(), initial_outcome)];

        while let Some((finished_id, outcome)) = worklist.pop() {
            let actionable = self
                .storage
                .list_actionable_dependents_of(&finished_id, outcome)?;
            for (idx, (candidate, failed_upstream)) in actionable.into_iter().enumerate() {
                if candidate.state != TaskState::BlockedByDependencies
                    || (idx > 0
                        && self.storage.get_task_state(&candidate.task_id)?
                            != Some(TaskState::BlockedByDependencies))
                {
                    continue;
                }
                let deps = match outcome {
                    TaskState::Failed | TaskState::Cancelled => {
                        DepEval::FailedUpstream(finished_id.clone())
                    }
                    _ => match failed_upstream {
                        Some(fid) => DepEval::FailedUpstream(fid),
                        None => DepEval::Ready,
                    },
                };
                if let Some(id) = self.resolve_blocked(candidate, deps)? {
                    worklist.push((id, TaskState::Cancelled));
                }
            }
        }
        Ok(())
    }
}
