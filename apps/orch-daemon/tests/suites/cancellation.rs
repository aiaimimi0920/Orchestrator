use orch_protocol::{EventStreamKind, TaskEvent, TaskRecord, TaskState};
use serde_json::json;
use std::time::Duration;

pub(super) async fn verify_live_cancel(client: &reqwest::Client, hub: &str, token: &str) {
    let (command, args) = if cfg!(windows) {
        (
            "cmd",
            vec![
                "/D",
                "/C",
                "echo cancel-fixture-started& ping -n 25 127.0.0.1 >nul",
            ],
        )
    } else {
        (
            "sh",
            vec!["-c", "echo cancel-fixture-started; exec sleep 25"],
        )
    };
    let task: TaskRecord = client
        .post(format!("{hub}/v1/tasks"))
        .bearer_auth(token)
        .json(&json!({
            "title": "Long running command to cancel",
            "project_id": "AppA",
            "pinned_node_id": "windows-desktop",
            "affinity": "pin_local_only",
            "payload": {"kind": "build_test", "command": command, "args": args, "env": {}},
            "timeout_secs": 60
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let url = format!("{hub}/v1/tasks/{}", task.task_id);
    let read_task = || async {
        client
            .get(&url)
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<TaskRecord>()
            .await
            .unwrap()
    };
    // Running includes workspace preparation. Wait for observable output from the
    // child, otherwise immediate cancellation correctly never spawns that child.
    let events_url = format!("{url}/events");
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let events: Vec<TaskEvent> = client
                .get(&events_url)
                .bearer_auth(token)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if events.iter().any(|e| {
                e.stream == EventStreamKind::Stdout && e.message.trim() == "cancel-fixture-started"
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("long-running child never emitted its startup marker");

    client
        .post(format!("{url}/cancel"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(read_task().await.state, TaskState::Cancelled);

    // The hub sets Cancelled before the worker handles the frame. Wait for the
    // worker-side log emitted *after* its termination helper returns, otherwise
    // the test runtime can exit with taskkill.exe and its console still alive.
    let expected = format!("Killed running subprocess '{command}' upon CancelTask signal");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let events: Vec<TaskEvent> = client
                .get(&events_url)
                .bearer_auth(token)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if events.iter().any(|event| event.message == expected) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("worker never acknowledged termination of the running subprocess");
}
