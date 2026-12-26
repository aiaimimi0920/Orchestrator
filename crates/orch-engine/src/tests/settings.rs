use super::*;
use serde_json::json;

fn build_engine() -> OrchestratorEngine<IndexedMemStore, NoopSignals, DeterministicClock> {
    let vault = EnvelopeVault::from_master_secret("unit_test_master_secret_kek_32bytes!").unwrap();
    OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(1_700_000_000_000)),
        vault,
    )
}

fn easyemail_request(title: &str, action: &str) -> SubmitTaskRequest {
    SubmitTaskRequest {
        title: title.into(),
        project_id: None,
        pinned_node_id: None,
        target_kind: TaskTargetKind::DirectNode,
        affinity: AffinityMode::AnyCapable,
        required_os: None,
        required_tags: Vec::new(),
        depends_on: Vec::new(),
        parent_task_id: None,
        requires_approval: false,
        max_retries: 0,
        retry_on_disconnect: false,
        resource_leases: Vec::new(),
        timeout_secs: Some(60),
        payload: TaskPayload::AppAction {
            app_id: "easyemail".into(),
            action: action.into(),
            params: json!({
                "sourceKind": "normal_account",
                "sourceId": "acc_demo",
                "to": ["alice@example.com"],
                "subject": "Hello",
                "bodyText": "Hi"
            }),
        },
    }
}

#[test]
fn easyemail_auto_send_defaults_to_queued_without_nodes_and_completes_dag() {
    let engine = build_engine();
    assert!(!engine.get_settings().unwrap().require_send_approval);

    let dag = engine
        .submit_workflow_dag_internal(SubmitWorkflowDagRequest {
            workflow_name: "mail-flow".into(),
            steps: vec![
                WorkflowStepSpec {
                    step_key: "read".into(),
                    after_steps: Vec::new(),
                    task: easyemail_request("List inbox", "list_messages"),
                },
                WorkflowStepSpec {
                    step_key: "send".into(),
                    after_steps: vec!["read".into()],
                    task: easyemail_request("Auto reply", "send_email"),
                },
            ],
        })
        .expect("submit cloud-delegated easyemail workflow without physical nodes");

    let read_id = dag.step_task_ids["read"].clone();
    let send_id = dag.step_task_ids["send"].clone();
    assert_eq!(
        engine.get_task(&read_id).unwrap().unwrap().state,
        TaskState::Queued
    );
    assert_eq!(
        engine.get_task(&send_id).unwrap().unwrap().state,
        TaskState::BlockedByDependencies
    );

    let done_read = engine
        .complete_cloud_app_task(CloudAppCompletionRequest {
            task_id: read_id,
            succeeded: true,
            summary: "Listed 3 inbox messages".into(),
            output: Some("{\"messages\":[{\"id\":\"m1\"}]}".into()),
        })
        .unwrap();
    assert_eq!(done_read.state, TaskState::Succeeded);
    assert_eq!(
        done_read.assigned_node_id.as_deref(),
        Some("cloud:easyemail")
    );

    // Because require_send_approval is false by default, downstream send_email enters Queued directly.
    assert_eq!(
        engine.get_task(&send_id).unwrap().unwrap().state,
        TaskState::Queued
    );

    let done_send = engine
        .complete_cloud_app_task(CloudAppCompletionRequest {
            task_id: send_id,
            succeeded: true,
            summary: "Sent message via EasyEmail".into(),
            output: Some("{\"messageId\":\"msg_99\"}".into()),
        })
        .unwrap();
    assert_eq!(done_send.state, TaskState::Succeeded);
}

#[test]
fn require_send_approval_gates_outbound_send_while_keeping_reads_automatic() {
    let engine = build_engine();
    engine
        .update_settings(WorkspaceSettings {
            require_send_approval: true,
        })
        .unwrap();
    assert!(engine.get_settings().unwrap().require_send_approval);

    let read_task = engine
        .submit_task_with_workflow(easyemail_request("Check inbox", "list_messages"), None)
        .unwrap();
    assert_eq!(read_task.state, TaskState::Queued);

    let send_task = engine
        .submit_task_with_workflow(easyemail_request("Send outbound", "send_email"), None)
        .unwrap();
    assert_eq!(send_task.state, TaskState::AwaitingApproval);

    let approved = engine
        .approve_task_internal(
            &send_task.task_id,
            ApproveTaskRequest {
                approved: true,
                reason: Some("confirmed".into()),
            },
        )
        .unwrap();
    assert_eq!(approved.state, TaskState::Queued);
}
