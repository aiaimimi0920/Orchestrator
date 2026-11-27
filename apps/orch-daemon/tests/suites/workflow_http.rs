use orch_daemon::{spawn_daemon_server, DaemonConfig};
use orch_protocol::{RuntimeEdition, SubmitWorkflowDagResponse, TaskRecord, TaskState};
use serde_json::json;

#[tokio::test]
async fn invalid_external_dependency_returns_422_without_partial_tasks() {
    let token = "workflow-http-test-token";
    let (addr, _server) = spawn_daemon_server(
        "127.0.0.1:0".parse().unwrap(),
        DaemonConfig {
            edition: RuntimeEdition::Api,
            admin_token: token.into(),
            master_secret: "workflow-http-test-master".into(),
            db_path: ":memory:".into(),
        },
    )
    .await
    .unwrap();
    let base = format!("http://{addr}/v1");
    let client = reqwest::Client::new();
    let mut dag = json!({
        "workflow_name": "preflight",
        "steps": [
            {"step_key": " first ", "task": {"title": "first", "requires_approval": true,
                "payload": {"kind": "build_test", "command": "echo", "args": [], "env": {}}}},
            {"step_key": "join", "after_steps": ["first", " first "], "task": {
                "title": "join", "depends_on": ["missing-task"], "requires_approval": true,
                "payload": {"kind": "build_test", "command": "echo", "args": [], "env": {}}}}
        ]
    });
    let post = || client.post(format!("{base}/workflows")).bearer_auth(token);
    let response = post().json(&dag).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 422);
    assert!(response.json::<serde_json::Value>().await.unwrap()["error"]
        .as_str()
        .unwrap()
        .contains("missing-task"));
    let stored: Vec<TaskRecord> = client
        .get(format!("{base}/tasks"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(stored.is_empty());

    dag["steps"][1]["task"]["depends_on"] = json!([]);
    let response = post().json(&dag).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 201);
    let result: SubmitWorkflowDagResponse = response.json().await.unwrap();
    assert_eq!(result.tasks[0].state, TaskState::AwaitingApproval);
    assert_eq!(result.tasks[1].state, TaskState::BlockedByDependencies);
    assert_eq!(
        result.tasks[1].req.depends_on,
        std::slice::from_ref(&result.step_task_ids["first"])
    );
}
