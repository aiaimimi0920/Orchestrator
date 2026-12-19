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
            assert!(!task.granted_leases.is_empty());
            assert!(task
                .granted_leases
                .iter()
                .all(|g| g.credential_value.is_empty()));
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
        // The payload timeout starts after checkout/download. Keep the
        // end-to-end wait bounded, but do not kill the fixture after only a
        // third of the command budget while Git is still preparing a worktree.
        let budget = Duration::from_secs(task.req.timeout_secs.unwrap() + 30);
        let mut last_state = task.state;
        if tokio::time::timeout(budget, async {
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
                last_state = cur.state;
                if cur.state.is_terminal() {
                    assert_eq!(cur.state, TaskState::Succeeded, "{peer}: {:?}", cur.summary);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .is_err()
        {
            let phase = tokio::time::timeout(Duration::from_secs(2), async {
                let events = client
                    .get(format!("{url}/events"))
                    .bearer_auth(admin)
                    .send()
                    .await
                    .ok()?
                    .error_for_status()
                    .ok()?
                    .json::<Vec<TaskEvent>>()
                    .await
                    .ok()?;
                Some(
                    if events
                        .iter()
                        .any(|e| e.stream == EventStreamKind::Stdout && e.message == expected)
                    {
                        "read confirmed; awaiting cleanup or final report"
                    } else if events.iter().any(|e| {
                        e.stream == EventStreamKind::System
                            && (e.message.starts_with("Prepared LAN worktree")
                                || e.message.starts_with("Unpacked "))
                    }) {
                        "preparation confirmed; no read receipt"
                    } else {
                        "no preparation receipt"
                    },
                )
            })
            .await
            .ok()
            .flatten()
            .unwrap_or("event query unavailable");
            panic!(
                "{peer}: workspace read exceeded {budget:?}; last state {last_state:?}; {phase}"
            );
        }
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
            assert!(events.len() > 1);
            let page = client
                .get(format!("{url}/events?limit=1"))
                .bearer_auth(admin)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            assert_eq!(page.headers()["x-orch-events-more"], "true");
            assert_eq!(
                page.headers()["x-orch-next-after-seq"],
                events[0].seq.to_string()
            );
            assert_eq!(page.json::<Vec<TaskEvent>>().await.unwrap().len(), 1);
            let tail = client
                .get(format!("{url}/events?tail=1&limit=1"))
                .bearer_auth(admin)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            assert_eq!(tail.headers()["x-orch-events-earlier"], "true");
            assert_eq!(
                tail.json::<Vec<TaskEvent>>().await.unwrap()[0].seq,
                events.last().unwrap().seq
            );
            for bad in ["limit=0", "limit=65", "limit=3&limit=3", "tail=2"] {
                assert_eq!(
                    client
                        .get(format!("{url}/events?{bad}"))
                        .bearer_auth(admin)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    400
                );
            }
            let mut response = client
                .get(format!("{url}/stream?after_seq=0&limit=1"))
                .header("Last-Event-ID", events[0].seq)
                .bearer_auth(admin)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            let first = tokio::time::timeout(Duration::from_secs(2), async {
                let mut bytes = Vec::new();
                while !bytes.windows(2).any(|s| s == b"\n\n") {
                    bytes.extend_from_slice(
                        &response.chunk().await.unwrap().expect("SSE replay chunk"),
                    );
                }
                String::from_utf8(bytes).unwrap()
            })
            .await
            .unwrap();
            let data = first
                .lines()
                .find_map(|s| s.strip_prefix("data:"))
                .expect("SSE data");
            assert_eq!(
                serde_json::from_str::<TaskEvent>(data).unwrap().seq,
                events[1].seq
            );
        }
    }
}
