use super::RouteError;
use orch_protocol::{SubmitTaskRequest, WorkflowStepSpec};
use std::collections::{BTreeMap, VecDeque};

/// One owned task in execution order. Each parent index refers to an earlier
/// position in the same plan; local step names never need resolving at dispatch.
pub struct PlannedWorkflowStep {
    pub key: String,
    pub task: SubmitTaskRequest,
    pub parent_indices: Vec<usize>,
}

struct Topology {
    order: Vec<usize>,
    parents: Vec<Vec<usize>>,
}

/// Compatibility API for callers that only need the canonical step keys.
pub fn validate_workflow_dag(steps: &[WorkflowStepSpec]) -> Result<Vec<String>, RouteError> {
    Ok(topology(steps)?
        .order
        .into_iter()
        .map(|i| steps[i].step_key.trim().to_owned())
        .collect())
}

pub fn plan_workflow_dag(
    steps: Vec<WorkflowStepSpec>,
) -> Result<Vec<PlannedWorkflowStep>, RouteError> {
    let Topology { order, parents } = topology(&steps)?;
    let mut positions = vec![0; order.len()];
    let mut slots: Vec<_> = steps.into_iter().zip(parents).map(Some).collect();
    Ok(order
        .into_iter()
        .enumerate()
        .map(|(position, index)| {
            let (step, mut parents) = slots[index]
                .take()
                .expect("topological order visits each step once");
            for parent in &mut parents {
                *parent = positions[*parent];
            }
            positions[index] = position;
            let key = if step.step_key.trim().len() == step.step_key.len() {
                step.step_key
            } else {
                step.step_key.trim().to_owned()
            };
            PlannedWorkflowStep {
                key,
                task: step.task,
                parent_indices: parents,
            }
        })
        .collect())
}

fn topology(steps: &[WorkflowStepSpec]) -> Result<Topology, RouteError> {
    if steps.is_empty() || steps.len() > 64 {
        return Err(RouteError::InvalidDag(
            "workflow must contain between 1 and 64 steps".into(),
        ));
    }

    let mut by_key = BTreeMap::new();
    let mut children = vec![Vec::new(); steps.len()];
    let mut parents = vec![Vec::new(); steps.len()];

    for (i, step) in steps.iter().enumerate() {
        let key = step.step_key.trim();
        if key.is_empty() {
            return Err(RouteError::InvalidDag("empty step_key".into()));
        }
        if by_key.insert(key, i).is_some() {
            return Err(RouteError::InvalidDag(format!(
                "duplicate step_key '{key}'"
            )));
        }
    }

    for (i, step) in steps.iter().enumerate() {
        let key = step.step_key.trim();
        for dep in &step.after_steps {
            let dep_s = dep.trim();
            if dep_s == key {
                return Err(RouteError::InvalidDag(format!(
                    "step '{key}' cannot depend on itself"
                )));
            }
            let Some(&parent) = by_key.get(dep_s) else {
                return Err(RouteError::InvalidDag(format!(
                    "step '{key}' references unknown dependency '{dep_s}'"
                )));
            };
            // Edges for one child are visited together; the last entry detects
            // a repeated edge without a per-child set or a scan of its parents.
            if children[parent].last() != Some(&i) {
                children[parent].push(i);
                parents[i].push(parent);
            }
        }
    }

    let mut in_degree: Vec<_> = parents.iter().map(Vec::len).collect();
    // Preserve the published order: roots by key, then children in input order.
    let mut queue: VecDeque<_> = by_key
        .values()
        .copied()
        .filter(|&i| in_degree[i] == 0)
        .collect();
    let mut order = Vec::with_capacity(steps.len());

    while let Some(cur) = queue.pop_front() {
        order.push(cur);
        for &nxt in &children[cur] {
            in_degree[nxt] -= 1;
            if in_degree[nxt] == 0 {
                queue.push_back(nxt);
            }
        }
    }

    if order.len() != steps.len() {
        return Err(RouteError::InvalidDag(
            "dependency cycle detected in workflow steps".into(),
        ));
    }

    Ok(Topology { order, parents })
}
