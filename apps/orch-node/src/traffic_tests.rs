use super::*;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::accept_async;

async fn run(mode: &str) {
    let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", hub.local_addr().unwrap());
    let dir = std::env::temp_dir().join(format!(
        "orch-traffic-{mode}-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let cfg = Arc::new(session_tests::fixture(dir.clone(), url.clone()));
    let client = tokio::spawn(run_node_session_once(cfg));
    let mut ws = accept_async(hub.accept().await.unwrap().0).await.unwrap();
    ws.send(session_tests::welcome()).await.unwrap();
    let script = if mode == "flood" {
        r#"
          const line='\x01'.repeat(16384)+'\n';
          for(let i=0;i<140;i++) process.stdout.write(line);
          console.log('[ORCH_SESSION_ID] after_flood');
        "#
    } else {
        "require('fs').writeFileSync('draft','unsaved');console.log('draft ready');setInterval(()=>{},1000);"
    };
    let id = "task_output";
    let frame = |v: serde_json::Value| Message::Text(v.to_string());
    ws.send(frame(json!({"type":"dispatch_task","task":{
        "task_id":id,"state":"dispatched","created_at_ms":1,"updated_at_ms":1,
        "req":{"title":"fixture","timeout_secs":12,"payload":{"kind":"agent_dispatch","agent":"custom_cli","prompt":"ask",
          "extra_args":["node","-e",script]}},
        "session":{"mode":"headless_resume","node_id":"test","turn_count":0},
        "granted_leases":[],"sync_plan":SyncPlan::StatelessScratch
    }}))).await.unwrap();
    let mut seen = 0;
    loop {
        let msg = ws.next().await.unwrap().unwrap();
        assert!(msg.len() < 1024 * 1024, "oversized WebSocket frame");
        let f: NodeToHubFrame = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        match f {
            NodeToHubFrame::TaskLogBatch { entries, .. } => {
                seen += entries
                    .iter()
                    .filter(|e| e.message.starts_with('\x01'))
                    .count();
                if entries.iter().any(|e| e.message == "draft ready") {
                    if mode == "cancel" {
                        ws.send(frame(json!({"type":"cancel_task","task_id":id})))
                            .await
                            .unwrap();
                    }
                    break;
                }
            }
            NodeToHubFrame::TaskStateUpdate {
                state, session_id, ..
            } if state != TaskState::Running => {
                assert_eq!(mode, "flood");
                assert_eq!(state, TaskState::Succeeded);
                assert_eq!(session_id.as_deref(), Some("after_flood"));
                assert!(seen > 0);
                break;
            }
            _ => {}
        }
    }
    ws.close(None).await.unwrap();
    client.await.unwrap().unwrap();
    let path = dir.join("scratch").join(id);
    if mode == "cancel" {
        assert!(
            !path.exists(),
            "explicit CancelTask was lost at socket close"
        );
    } else {
        if mode == "disconnect" {
            assert_eq!(std::fs::read(path.join("draft")).unwrap(), b"unsaved");
        }
        orch_drivers::cleanup_retained_workspace(&dir, &url, id)
            .await
            .unwrap();
        assert!(!path.exists());
    }
}

#[tokio::test]
async fn escaped_output_preserves_completion_and_session() {
    timeout(Duration::from_secs(12), run("flood"))
        .await
        .unwrap();
}

#[tokio::test]
async fn disconnect_is_not_permission_to_remove_user_work() {
    timeout(Duration::from_secs(12), run("disconnect"))
        .await
        .unwrap();
}

#[tokio::test]
async fn explicit_cancel_survives_immediate_disconnect() {
    timeout(Duration::from_secs(12), run("cancel"))
        .await
        .unwrap();
}
