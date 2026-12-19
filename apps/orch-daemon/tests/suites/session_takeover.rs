use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
async fn connect(addr: SocketAddr, profile: &NodeProfile, token: &str) -> Socket {
    let mut ws = connect_async(format!("ws://{addr}/v1/nodes/ws"))
        .await
        .unwrap()
        .0;
    send(
        &mut ws,
        NodeToHubFrame::Authenticate {
            attempt_version: TASK_ATTEMPT_VERSION,
            node_id: profile.node_id.clone(),
            node_token: token.into(),
            profile: Box::new(profile.clone()),
        },
    )
    .await;
    ws
}
async fn send(ws: &mut Socket, frame: NodeToHubFrame) {
    ws.send(Message::Text(serde_json::to_string(&frame).unwrap()))
        .await
        .unwrap();
}
async fn recv(ws: &mut Socket) -> HubToNodeFrame {
    let msg = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(msg.to_text().unwrap()).unwrap()
}

#[tokio::test]
async fn only_current_socket_can_mutate_or_disconnect_a_node() {
    let admin = "session-test-only-admin";
    let (addr, _server) = spawn_daemon_server(
        "127.0.0.1:0".parse().unwrap(),
        DaemonConfig {
            edition: RuntimeEdition::Api,
            admin_token: admin.into(),
            master_secret: "session-test-only-master-secret".into(),
            db_path: ":memory:".into(),
        },
    )
    .await
    .unwrap();
    let hub = format!("http://{addr}");
    let http = reqwest::Client::new();
    let code: CreatePairingCodeResponse = http
        .post(format!("{hub}/v1/pairing/codes"))
        .bearer_auth(admin)
        .json(&json!({"label":"takeover","ttl_secs":300}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let profile = make_profile("owner", OsFamily::Windows, "", "127.0.0.1", None, vec![]);
    let pair = pair_node_with_hub(&hub, &code.pairing_code, profile.clone())
        .await
        .unwrap();
    let mut a = connect(addr, &profile, &pair.node_token).await;
    assert!(matches!(recv(&mut a).await, HubToNodeFrame::Welcome { .. }));
    // Even a legitimately paired older executable must not take ownership
    // or force the current connection to retry a task.
    for version in [None, Some(0), Some(2)] {
        let mut old = connect_async(format!("ws://{addr}/v1/nodes/ws"))
            .await
            .unwrap()
            .0;
        let mut frame = json!({"type":"authenticate","node_id":profile.node_id,"node_token":pair.node_token,"profile":profile});
        if let Some(value) = version {
            frame["attempt_version"] = json!(value);
        }
        old.send(Message::Text(frame.to_string())).await.unwrap();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), old.next()).await.unwrap(),
            Some(Ok(Message::Close(Some(c)))) if u16::from(c.code)==NODE_FRAME_REJECTED && c.reason==NODE_UPGRADE_REASON
        ));
    }
    let mut invalid = connect(addr, &profile, "wrong-token").await;
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(2), invalid.next())
            .await
            .unwrap(),
        Some(Ok(Message::Close(Some(c)))) if u16::from(c.code) == NODE_FRAME_REJECTED
    ));
    let task: TaskRecord = http.post(format!("{hub}/v1/tasks")).bearer_auth(admin)
        .json(&json!({"title":"recovery","max_retries":1,"payload":{"kind":"build_test","command":"echo","args":[],"env":{}}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(
        matches!(recv(&mut a).await, HubToNodeFrame::DispatchTask {task: t, ..} if t.task_id == task.task_id)
    );
    let update = |state, retry: Option<u32>| NodeToHubFrame::TaskStateUpdate {
        task_id: task.task_id.clone(),
        attempt: retry.map(|retry_count| TaskAttempt {
            turn_count: 0,
            retry_count,
        }),
        state,
        exit_code: None,
        summary: None,
        session_id: None,
        ts_ms: 100,
    };
    send(&mut a, update(TaskState::Succeeded, None)).await;
    send(&mut a, update(TaskState::Running, Some(0))).await;
    let mut b = connect(addr, &profile, &pair.node_token).await;
    assert!(matches!(recv(&mut b).await, HubToNodeFrame::Welcome { .. }));
    assert!(
        matches!(recv(&mut b).await, HubToNodeFrame::DispatchTask {task: t, ..} if t.task_id == task.task_id && t.retry_count == 1)
    );
    // Even if the transport still accepts a queued old frame, it is fenced.
    let _ = a
        .send(Message::Text(
            serde_json::to_string(&update(TaskState::Succeeded, Some(0))).unwrap(),
        ))
        .await;
    let old_close = tokio::time::timeout(Duration::from_secs(3), a.next())
        .await
        .unwrap();
    assert!(
        matches!(&old_close, Some(Ok(Message::Close(Some(c)))) if u16::from(c.code) == NODE_SESSION_REPLACED),
        "old connection did not receive the revoke reason: {old_close:?}"
    );
    drop(a);
    send(&mut b, update(TaskState::Succeeded, None)).await;
    send(&mut b, update(TaskState::Succeeded, Some(0))).await;
    send(&mut b, update(TaskState::Running, Some(1))).await;
    let task_url = format!("{hub}/v1/tasks/{}", task.task_id);
    let wait = |expected| {
        let url = task_url.clone();
        let http = http.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let t: TaskRecord = http
                        .get(&url)
                        .bearer_auth(admin)
                        .send()
                        .await
                        .unwrap()
                        .json()
                        .await
                        .unwrap();
                    if t.state == expected {
                        assert_eq!(t.retry_count, 1);
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    wait(TaskState::Running).await;
    b.close(None).await.unwrap();
    wait(TaskState::Failed).await;
}
