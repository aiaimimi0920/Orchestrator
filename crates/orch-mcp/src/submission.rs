use super::tools::{
    dispatch_denial, mutation_receipt, workflow_receipt, wrap_tool_result, MutationReceipt,
    WorkflowReceipt,
};
use super::*;
use orch_protocol::{
    TaskSubmission, TaskSubmissionReceipt, WorkflowSubmission, WorkflowSubmissionReceipt,
};

/// Bound to a live, verified principal by the host for this request only.
pub trait SubmissionBackend {
    fn supports_builds(&self) -> bool {
        false
    }
    fn build(&self, _name: &str, _args: Value) -> Result<Value, String> {
        Err("build authority required".into())
    }
    fn task(&self, command: TaskSubmission) -> Result<TaskSubmissionReceipt, String>;
    fn workflow(&self, command: WorkflowSubmission) -> Result<WorkflowSubmissionReceipt, String>;
}

pub(super) fn call(
    backend: Option<&dyn SubmissionBackend>,
    scopes: &[McpScope],
    id: Value,
    name: &str,
    args: Value,
) -> JsonRpcResponse {
    let Some(backend) = backend else {
        return JsonRpcResponse::err(id, -32003, "submission authority required");
    };
    if !has_scope(scopes, &McpScope::TasksWrite) {
        return JsonRpcResponse::err(id, -32003, "missing scope: tasks_write");
    }
    if name == "tasks_submit" {
        let Ok(cmd) = serde_json::from_value::<TaskSubmission>(args) else {
            return JsonRpcResponse::err(id, -32602, "invalid task submission");
        };
        if let TaskSubmission::Submit { task, .. } = &cmd {
            if let Some(reason) = dispatch_denial(scopes, task) {
                return JsonRpcResponse::err(id, -32003, reason);
            }
        }
        #[derive(Serialize)]
        struct KeyedTaskReceipt {
            key: String,
            created: bool,
            task: MutationReceipt,
        }
        return wrap_tool_result(
            id,
            backend.task(cmd).map(|r| KeyedTaskReceipt {
                key: r.key,
                created: r.created,
                task: mutation_receipt(r.task, scopes),
            }),
        );
    }
    let Ok(cmd) = serde_json::from_value::<WorkflowSubmission>(args) else {
        return JsonRpcResponse::err(id, -32602, "invalid workflow submission");
    };
    if let WorkflowSubmission::Submit { workflow, .. } = &cmd {
        if let Some(reason) = workflow
            .steps
            .iter()
            .find_map(|s| dispatch_denial(scopes, &s.task))
        {
            return JsonRpcResponse::err(id, -32003, reason);
        }
    }
    let lookup = matches!(cmd, WorkflowSubmission::Lookup { .. });
    #[derive(Serialize)]
    struct KeyedWorkflowReceipt {
        key: String,
        created: bool,
        workflow: WorkflowReceipt,
    }
    wrap_tool_result(
        id,
        backend.workflow(cmd).map(|r| KeyedWorkflowReceipt {
            key: r.key,
            created: r.created,
            workflow: workflow_receipt(r.workflow, scopes, lookup),
        }),
    )
}
