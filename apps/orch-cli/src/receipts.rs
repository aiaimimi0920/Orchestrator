//! HTTP success confirms transport, not successful task admission. Keep a
//! valid negative receipt on stdout so callers can inspect the existing task.
use crate::transport::print_value;
use anyhow::{ensure, Context, Result};
use orch_protocol::{valid_submission_key, SubmitWorkflowDagRequest, TaskState};
use serde_json::Value;
use std::collections::BTreeSet;

pub const UNCONFIRMED: &str = "write unconfirmed; inspect existing tasks before retrying";

fn id_of(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|id| !id.trim().is_empty() && *id == id.trim())
        .context(UNCONFIRMED)
}

fn state_of(value: &Value) -> Result<TaskState> {
    value["state"]
        .as_str()
        .and_then(TaskState::from_str_opt)
        .context(UNCONFIRMED)
}

pub fn task(value: Value, expected: Option<&str>, reject: bool) -> Result<()> {
    let id = id_of(&value["task_id"])?;
    ensure!(expected.is_none_or(|want| want == id), UNCONFIRMED);
    let state = state_of(&value)?;
    if reject {
        ensure!(state == TaskState::Cancelled, UNCONFIRMED);
    } else if expected.is_some() {
        ensure!(
            matches!(
                state,
                TaskState::Queued
                    | TaskState::Dispatched
                    | TaskState::Running
                    | TaskState::Failed
                    | TaskState::Cancelled
            ),
            UNCONFIRMED
        );
    }
    print_value(&value)?;
    ensure!(
        reject || !matches!(state, TaskState::Failed | TaskState::Cancelled),
        "task '{id}' was recorded as {}; inspect the task before retrying",
        state.as_str()
    );
    Ok(())
}

fn keyed_id<'a>(value: &'a Value, prefix: &str) -> Result<&'a str> {
    let id = id_of(value)?;
    ensure!(
        id.strip_prefix(prefix).is_some_and(valid_submission_key),
        UNCONFIRMED
    );
    Ok(id)
}

pub fn submitted_task(value: &Value) -> Result<()> {
    keyed_id(&value["task_id"], "task_s")?;
    state_of(value)?;
    Ok(())
}

pub fn check_workflow(
    value: &Value,
    dag: Option<&SubmitWorkflowDagRequest>,
    allow_minimal: bool,
) -> Result<bool> {
    let workflow = keyed_id(&value["workflow_id"], "wf_s")?;
    let tasks = value["tasks"].as_array().context(UNCONFIRMED)?;
    ensure!((1..=64).contains(&tasks.len()), UNCONFIRMED);
    let mut ids = BTreeSet::new();
    let mut failed = false;
    for step in tasks {
        ensure!(
            ids.insert(keyed_id(&step["task_id"], "task_w")?),
            UNCONFIRMED
        );
        if step.get("workflow_id").is_some() || step.get("req").is_some() {
            ensure!(step["workflow_id"] == workflow, UNCONFIRMED);
        }
        failed |= matches!(state_of(step)?, TaskState::Failed | TaskState::Cancelled);
    }
    if allow_minimal
        && dag.is_none()
        && value.get("step_task_ids").is_none()
        && value.get("workflow_name").is_none()
    {
        return Ok(failed);
    }
    let name = value["workflow_name"].as_str().context(UNCONFIRMED)?;
    let mapping = value["step_task_ids"].as_object().context(UNCONFIRMED)?;
    ensure!(mapping.len() == tasks.len(), UNCONFIRMED);
    for (key, id) in mapping {
        ensure!(
            !key.is_empty() && key.trim() == key && ids.remove(id_of(id)?),
            UNCONFIRMED
        );
    }
    if let Some(dag) = dag {
        ensure!(
            name == dag.workflow_name && tasks.len() == dag.steps.len(),
            UNCONFIRMED
        );
        for step in &dag.steps {
            ensure!(mapping.contains_key(step.step_key.trim()), UNCONFIRMED);
        }
    }
    Ok(failed)
}

pub fn workflow(value: Value, dag: &SubmitWorkflowDagRequest) -> Result<()> {
    let failed = check_workflow(&value, Some(dag), false)?;
    let workflow = id_of(&value["workflow_id"])?;
    print_value(&value)?;
    ensure!(
        !failed,
        "workflow '{workflow}' has failed or cancelled steps; inspect the workflow before retrying"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn dag_requires_all_unique_step_receipts_and_no_immediate_failure() {
        let task = json!({"title":"test","payload":{"kind":"build_test","command":"echo","args":[],"env":{}}});
        let dag=serde_json::from_value(json!({"workflow_name":"test","steps":[
            {"step_key":" first ","task":task},{"step_key":"second","task":task,"after_steps":["first"]}
        ]})).unwrap();
        let a = format!("task_w{:032x}", 1);
        let b = format!("task_w{:032x}", 2);
        let mut receipt = json!({"workflow_id":format!("wf_s{:032x}", 1),"workflow_name":"test","step_task_ids":{"first":a,"second":b},
            "tasks":[{"task_id":b,"state":"blocked_by_dependencies"},{"task_id":a,"state":"queued"}]});
        workflow(receipt.clone(), &dag).unwrap();
        receipt["tasks"][1]["state"] = json!("failed");
        assert!(workflow(receipt.clone(), &dag)
            .unwrap_err()
            .to_string()
            .contains("failed"));
        receipt["tasks"][1]["task_id"] = json!(b);
        assert_eq!(
            workflow(receipt, &dag).unwrap_err().to_string(),
            UNCONFIRMED
        );
    }
}
