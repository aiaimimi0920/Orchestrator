use orch_mcp::{JsonRpcRequest, JsonRpcResponse};
use orch_protocol::{
    EventStreamKind, SnapshotProvider, SyncPlan, TaskEvent, TaskRecord, TaskState,
};
use serde_json::json;
use std::time::Duration;

pub(super) async fn verify_peer_checkouts(
    client: &reqwest::Client,
    hub: &str,
    admin: &str,
    reader: &str,
) {
    let (cmd, args) = if cfg!(windows) {
        ("cmd", vec!["/C", "type", "SYNC_PROOF.txt"])
    } else {
        ("cat", vec!["SYNC_PROOF.txt"])
    };
    for (peer, expected) in [
        ("windows-laptop", "lan-committed-source"),
        ("linux-pc", "zero-config-wan-snapshot-ok"),
    ] {
        let task: TaskRecord = client.post(format!("{hub}/v1/tasks")).bearer_auth(admin)
            .json(&json!({"title":"Read the prepared workspace", "project_id":"AppA","pinned_node_id":peer,
                "payload":{"kind":"build_test","command":cmd,"args":args,"env":{}},"timeout_secs":30}))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(task.assigned_node_id.as_deref(), Some(peer));
        if peer == "linux-pc" {
            assert!(matches!(
                &task.sync_plan,
                Some(SyncPlan::WanSnapshot {
                    provider: SnapshotProvider::CloudflareR2,
                    object_key,
                    ..
                }) if object_key.starts_with(orch_protocol::STAGED_SNAPSHOT_PREFIX)
            ));
            assert!(task
                .granted_leases
                .iter()
                .any(|g| !g.credential_value.is_empty()));
            let receipt: JsonRpcResponse = client
                .post(format!("{hub}/mcp"))
                .bearer_auth(reader)
                .json(&JsonRpcRequest {
                    jsonrpc: "2.0".into(),
                    id: Some(json!(301)),
                    method: "tools/call".into(),
                    params: json!({"name":"tasks_status","arguments":{"task_id":task.task_id}}),
                })
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let result = receipt.result.unwrap();
            let view: serde_json::Value =
                serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            let grants = view["task"]["granted_leases"].as_array().unwrap();
            assert_eq!(grants.len(), task.granted_leases.len());
            assert!(grants.iter().all(|g| g["credential_value"] == ""));
        } else {
            assert!(matches!(
                task.sync_plan,
                Some(SyncPlan::LanGitWorktree { .. })
            ));
        }
        let url = format!("{hub}/v1/tasks/{}", task.task_id);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let cur: TaskRecord = client
                    .get(&url)
                    .bearer_auth(admin)
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if cur.state.is_terminal() {
                    assert_eq!(cur.state, TaskState::Succeeded, "{peer}: {:?}", cur.summary);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("worker did not finish reading its workspace");
        let events: Vec<TaskEvent> = client
            .get(format!("{url}/events"))
            .bearer_auth(admin)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            events
                .iter()
                .any(|e| e.stream == EventStreamKind::Stdout && e.message == expected),
            "{peer} did not read the expected source"
        );
        if peer == "linux-pc" {
            let mut response = client
                .get(format!("{url}/stream?after_seq=0"))
                .bearer_auth(admin)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            let first = tokio::time::timeout(Duration::from_secs(2), response.chunk())
                .await
                .unwrap()
                .unwrap()
                .expect("SSE replay chunk");
            assert!(String::from_utf8_lossy(&first).contains("data:"));
        }
    }
}
