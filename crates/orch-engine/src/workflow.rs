use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_router::plan_workflow_dag;
use std::collections::{BTreeMap, HashSet};

enum DepEval {
    Ready,
    Blocked,
    FailedUpstream(String),
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn submit_task_with_workflow(
        &self,
        req: SubmitTaskRequest,
        workflow_id: Option<String>,
    ) -> Result<TaskRecord, String> {
        let now = self.clock.now_ms();
        let task_id = format!("task_{}", self.clock.random_hex(8));
        let dep_state = self.evaluate_dependencies(&req.depends_on)?;

        let mut record = TaskRecord {
            task_id: task_id.clone(),
            workflow_id,
            req,
            state: TaskState::Queued,
            assigned_node_id: None,
            sync_plan: None,
            score_breakdown: None,
            granted_leases: Vec::new(),
            retry_count: 0,
            created_at_ms: now,
            updated_at_ms: now,
            exit_code: None,
            summary: None,
        };

        if !record.req.depends_on.is_empty() {
            self.storage
                .insert_task_dependencies(&task_id, &record.req.depends_on)?;
        }

        match dep_state {
            DepEval::Blocked => {
                record.state = TaskState::BlockedByDependencies;
                self.storage.upsert_task(&record)?;
                self.log_system(&task_id, "Waiting on upstream DAG dependencies", now)?;
                return Ok(record);
            }
            DepEval::FailedUpstream(bad_dep) => {
                record.state = TaskState::Cancelled;
                record.summary = Some(format!("Skipped: upstream dependency '{bad_dep}' failed"));
                self.storage.upsert_task(&record)?;
                return Ok(record);
            }
            DepEval::Ready => {}
        }

        if record.req.requires_approval {
            record.state = TaskState::AwaitingApproval;
            self.storage.upsert_task(&record)?;
            self.log_system(
                &task_id,
                "Paused at human-in-the-loop gate: awaiting explicit approval",
                now,
            )?;
            return Ok(record);
        }

        self.route_and_dispatch_existing(&mut record, &[])?;
        Ok(record)
    }

    pub fn submit_workflow_dag_internal(
        &self,
        dag: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String> {
        let plan = plan_workflow_dag(dag.steps).map_err(|e| e.to_string())?;
        // A malformed late step must not leave earlier steps persisted or dispatched.
        // Only preflight existence; evaluate the live state again at submission.
        let mut checked = HashSet::new();
        for id in plan.iter().flat_map(|step| &step.task.depends_on) {
            if checked.insert(id.as_str()) {
                self.dependency_state(id)?;
            }
        }

        let workflow_id = format!("wf_{}", self.clock.random_hex(8));
        let mut step_task_ids = BTreeMap::new();
        let mut created_tasks: Vec<TaskRecord> = Vec::with_capacity(plan.len());
        for step in plan {
            let mut req = step.task;
            for parent in step.parent_indices {
                req.depends_on.push(created_tasks[parent].task_id.clone());
            }
            let rec = self.submit_task_with_workflow(req, Some(workflow_id.clone()))?;
            step_task_ids.insert(step.key, rec.task_id.clone());
            created_tasks.push(rec);
        }

        Ok(SubmitWorkflowDagResponse {
            workflow_id,
            workflow_name: dag.workflow_name,
            step_task_ids,
            tasks: created_tasks,
        })
    }

    fn dependency_state(&self, id: &str) -> Result<TaskState, String> {
        self.storage
            .get_task_state(id)?
            .ok_or_else(|| format!("unknown dependency task_id '{id}'"))
    }

    fn evaluate_dependencies(&self, deps: &[String]) -> Result<DepEval, String> {
        let mut result = DepEval::Ready;
        for dep_id in deps {
            match self.dependency_state(dep_id)? {
                TaskState::Succeeded => {}
                TaskState::Failed | TaskState::Cancelled => {
                    if !matches!(result, DepEval::FailedUpstream(_)) {
                        result = DepEval::FailedUpstream(dep_id.clone());
                    }
                }
                _ if matches!(result, DepEval::Ready) => result = DepEval::Blocked,
                _ => {}
            }
        }
        Ok(result)
    }

    pub(super) fn advance_dag_dependents(
        &self,
        initial_finished_id: &str,
        initial_outcome: TaskState,
    ) -> Result<(), String> {
        let now = self.clock.now_ms();
        let mut worklist = vec![(initial_finished_id.to_string(), initial_outcome)];

        while let Some((finished_id, outcome)) = worklist.pop() {
            let direct_dependents = self.storage.list_blocked_dependents_of(&finished_id)?;
            for mut candidate in direct_dependents {
                if candidate.state != TaskState::BlockedByDependencies {
                    continue;
                }
                let skip_reason = match outcome {
                    TaskState::Failed | TaskState::Cancelled => Some(format!(
                        "Skipped: upstream dependency '{finished_id}' ended as {outcome:?}"
                    )),
                    _ => match self.evaluate_dependencies(&candidate.req.depends_on)? {
                        DepEval::Blocked => continue,
                        DepEval::Ready => None,
                        DepEval::FailedUpstream(id) => {
                            Some(format!("Skipped: upstream dependency '{id}' failed"))
                        }
                    },
                };
                if let Some(reason) = skip_reason {
                    candidate.state = TaskState::Cancelled;
                    candidate.updated_at_ms = now;
                    candidate.summary = Some(reason.clone());
                    self.storage.upsert_task(&candidate)?;
                    self.log_system(&candidate.task_id, reason, now)?;
                    worklist.push((candidate.task_id, TaskState::Cancelled));
                } else if candidate.req.requires_approval {
                    candidate.state = TaskState::AwaitingApproval;
                    candidate.updated_at_ms = now;
                    self.storage.upsert_task(&candidate)?;
                    self.log_system(
                        &candidate.task_id,
                        "All upstream dependencies succeeded; awaiting approval gate",
                        now,
                    )?;
                } else {
                    self.log_system(
                        &candidate.task_id,
                        "All upstream dependencies succeeded; dispatching step",
                        now,
                    )?;
                    let _ = self.route_and_dispatch_existing(&mut candidate, &[]);
                }
            }
        }
        Ok(())
    }
}
