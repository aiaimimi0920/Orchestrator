//! Admit the complete DAG before dispatching its first root. Only keyed
//! requests can subsequently retrieve the original graph by submission key.
use crate::submission::{digest, Domain, Error};
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::{SubmitWorkflowDagRequest, SubmitWorkflowDagResponse, TaskState};
pub use orch_protocol::{WorkflowSubmission as Command, WorkflowSubmissionReceipt as Receipt};
use std::collections::{BTreeMap, HashSet};

mod sql;
pub use sql::*;

pub trait Store {
    fn workflow_binding(&self, key: &str) -> Result<Option<Binding>, String>;
    fn accept_workflow(&self, batch: Batch) -> Result<(), String>;
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn workflow_submission(&self, cmd: Command) -> Result<Receipt, Error> {
        self.scoped_workflow_submission(&Domain::Owner, cmd)
    }

    pub(crate) fn scoped_workflow_submission(
        &self,
        domain: &Domain,
        cmd: Command,
    ) -> Result<Receipt, Error> {
        let (key, input) = match cmd {
            Command::Submit { key, workflow } => (key, Some(workflow)),
            Command::Lookup { key } => (key, None),
        };
        let internal = domain.storage_key(&key)?;
        let previous = self
            .storage
            .workflow_binding(&internal)
            .map_err(|_| Error::Unavailable)?;
        if let Some(binding) = previous {
            if let Some(req) = input {
                if binding.request_digest != digest(&req)? {
                    return Err(Error::Conflict);
                }
            }
            return Ok(Receipt {
                key,
                created: false,
                workflow: self.read_workflow(binding)?,
            });
        }
        let req = input.ok_or(Error::Missing)?;
        let hash = digest(&req)?;
        let workflow = self.admit_workflow(req, Some((&internal, hash)))?;
        Ok(Receipt {
            key,
            created: true,
            workflow,
        })
    }

    fn read_workflow(&self, binding: Binding) -> Result<SubmitWorkflowDagResponse, Error> {
        let Binding {
            workflow_id,
            workflow_name,
            steps_json,
            step_count,
            ..
        } = binding;
        let steps: Vec<(String, String)> =
            serde_json::from_str(&steps_json).map_err(|_| Error::Unavailable)?;
        if !workflow_id.starts_with("wf_s")
            || !(1..=64).contains(&step_count)
            || steps.len() != step_count as usize
        {
            return Err(Error::Unavailable);
        }
        let mut by_id: std::collections::HashMap<_, _> = self
            .storage
            .list_workflow_tasks(&workflow_id)
            .map_err(|_| Error::Unavailable)?
            .into_iter()
            .map(|t| (t.task_id.clone(), t))
            .collect();
        let mut seen = HashSet::new();
        let mut step_task_ids = BTreeMap::new();
        let mut tasks = Vec::with_capacity(steps.len());
        for (name, id) in steps {
            if name.trim().is_empty()
                || name.trim() != name
                || !id.starts_with("task_w")
                || !seen.insert(id.clone())
                || step_task_ids.insert(name, id.clone()).is_some()
            {
                return Err(Error::Unavailable);
            }
            let task = by_id
                .remove(&id)
                .filter(|t| t.task_id == id && t.workflow_id.as_ref() == Some(&workflow_id))
                .ok_or(Error::Unavailable)?;
            tasks.push(task);
        }
        Ok(SubmitWorkflowDagResponse {
            workflow_id,
            workflow_name,
            step_task_ids,
            tasks,
        })
    }

    pub fn submit_workflow_dag_internal(
        &self,
        dag: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String> {
        self.unkeyed_workflow(dag)
            .map_err(|e| e.response().1.to_owned())
    }

    pub fn unkeyed_workflow(
        &self,
        dag: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, Error> {
        self.admit_workflow(dag, None).map_err(|e| match e {
            Error::Unavailable => Error::UnconfirmedWorkflow,
            other => other,
        })
    }

    fn admit_workflow(
        &self,
        dag: SubmitWorkflowDagRequest,
        registration: Option<(&str, String)>,
    ) -> Result<SubmitWorkflowDagResponse, Error> {
        let workflow_id = if registration.is_some() {
            format!("wf_s{}", self.clock.random_hex(16))
        } else {
            format!("wf_{}", self.clock.random_hex(8))
        };
        let plan = self
            .plan_records(dag.steps, &workflow_id, registration.is_some())
            .map_err(Error::Rejected)?;
        let batch = Batch::encode(
            registration,
            workflow_id.clone(),
            dag.workflow_name.clone(),
            &plan,
        )?;
        self.storage
            .accept_workflow(batch)
            .map_err(|_| Error::Unavailable)?;

        // Log initial gates before dispatch. A preparation failure may cancel
        // the entire downstream chain synchronously during this same call.
        for (_, task) in &plan {
            self.log_initial_gate(task);
        }
        let mut nodes = if plan.iter().any(|(_, t)| t.state == TaskState::Queued) {
            self.storage
                .list_nodes(false)
                .map_err(|_| Error::Unavailable)?
        } else {
            Vec::new()
        };
        let mut step_task_ids = BTreeMap::new();
        let mut tasks = Vec::with_capacity(plan.len());
        let mut any_aborted = false;
        for (name, mut task) in plan {
            if task.state == TaskState::Queued {
                let route = self
                    .select_route_for_nodes(&nodes, &task, &[])
                    .map_err(|_| Error::Unavailable)?;
                self.apply_route(&mut task, route)
                    .map_err(|_| Error::Unavailable)?;
                if matches!(task.state, TaskState::Dispatched | TaskState::Running) {
                    if let Some(nid) = &task.assigned_node_id {
                        if let Some(node) = nodes.iter_mut().find(|n| &n.node_id == nid) {
                            node.metrics.active_tasks += 1;
                        }
                    }
                } else if matches!(task.state, TaskState::Failed | TaskState::Cancelled) {
                    any_aborted = true;
                }
            }
            step_task_ids.insert(name, task.task_id.clone());
            tasks.push(task);
        }
        if any_aborted {
            let mut refreshed: std::collections::HashMap<_, _> = self
                .storage
                .list_workflow_tasks(&workflow_id)
                .map_err(|_| Error::Unavailable)?
                .into_iter()
                .map(|t| (t.task_id.clone(), t))
                .collect();
            for task in &mut tasks {
                if task.state == TaskState::BlockedByDependencies {
                    *task = refreshed.remove(&task.task_id).ok_or(Error::Unavailable)?;
                }
            }
        }
        Ok(SubmitWorkflowDagResponse {
            workflow_id,
            workflow_name: dag.workflow_name,
            step_task_ids,
            tasks,
        })
    }
}
