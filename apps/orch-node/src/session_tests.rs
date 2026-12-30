use super::*;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::accept_async;

pub(super) fn fixture(root: PathBuf, hub_http_url: String) -> NodeAgentConfig {
    NodeAgentConfig {
        node_id: "test".into(),
        node_token: "fixture-only".into(),
        hub_http_url,
        profile: NodeProfile {
            node_id: "test".into(),
            display_name: "test".into(),
            os: OsFamily::Linux,
            tags: vec![],
            agents: vec![],
            apps: vec![],
            workspaces: vec![WorkspaceDescriptor {
                project_id: "project".into(),
                root_path: root.display().to_string(),
                is_primary_worktree: true,
                git_branch: None,
                lan_git_url: None,
            }],
            lan: LanFingerprint {
                lan_segment_id: "test".into(),
                local_ips: vec![],
                peer_probe_port: None,
                project_origin_id: None,
            },
            metrics: NodeMetrics::default(),
            online: true,
            last_heartbeat_ms: 0,
        },
        scratch_dir: root,
        generic_apps: vec![],
    }
}

pub(super) fn welcome() -> Message {
    Message::Text(json!({"type":"welcome","node_id":"test","server_time_ms":1}).to_string())
}

#[tokio::test]
async fn reject_invalid_session_owners_before_preparing_a_workspace() {
    let dir = std::env::temp_dir().join(format!("orch-owner-{}-{}", std::process::id(), now_ms()));
    let cfg = Arc::new(fixture(dir.clone(), "http://127.0.0.1:1".into()));
    let (out, mut wire) = outbound::channel();
    let jobs = Arc::new(dispatch::Jobs::new(
        cfg,
        out,
        Arc::new(AtomicU32::new(0)),
        None,
        None,
    ));
    let mut running = tokio::task::JoinSet::new();
    for owner in [
        serde_json::Value::Null,
        json!({"mode":"headless_resume","node_id":"another","turn_count":0}),
    ] {
        let task=serde_json::from_value(json!({
            "task_id":"owner_test","state":"dispatched","created_at_ms":1,"updated_at_ms":1,
            "session":owner,"sync_plan":SyncPlan::StatelessScratch,"granted_leases":[],
            "req":{"title":"test","payload":{"kind":"agent_dispatch","agent":"custom_cli","prompt":"test",
            "extra_args":["node","-e","process.exit(0)"]}}
        })).unwrap();
        jobs.start(&mut running, task, None);
        running.join_next().await.unwrap().unwrap();
        assert!(!dir.exists());
        assert!(matches!(
            wire.try_recv().unwrap().1,
            NodeToHubFrame::TaskStateUpdate {
                state: TaskState::Running,
                ..
            }
        ));
        assert!(
            matches!(wire.try_recv().unwrap().1,NodeToHubFrame::TaskStateUpdate{state:TaskState::Failed,summary:Some(reason),..} if reason.contains("session owner"))
        );
    }
}

#[tokio::test]
async fn child_credentials_never_reach_frames_screen_or_question() {
    let dir = std::env::temp_dir().join(format!(
        "orch-redaction-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let cfg = Arc::new(fixture(dir, "http://127.0.0.1:1".into()));
    let (out, mut wire) = outbound::channel();
    let jobs = Arc::new(dispatch::Jobs::new(
        cfg,
        out,
        Arc::new(AtomicU32::new(0)),
        None,
        None,
    ));
    let mut running = tokio::task::JoinSet::new();
    let script = r#"
        const {ORCH_MCP_TOKEN:m,ORCH_LEASE_0_TOKEN:t,ORCH_LEASE_1_TOKEN:a,ORCH_CLOUDFLARE_SCOPED_CREDENTIAL:c}=process.env;
        if(!m || !t || a || c) process.exit(5);
        console.log('ordinary progress');
        console.log('[ORCH_SESSION_ID] '+m);
        console.error('stderr '+t);
        console.log('x'.repeat(16378)+m);
        console.log(JSON.stringify({orch_awaiting_input:'confirm '+m+' '+t}));
    "#;
    let task: TaskRecord=serde_json::from_value(json!({
        "task_id":"task_safe","state":"dispatched","created_at_ms":1,"updated_at_ms":1,
        "session":{"mode":"headless_resume","node_id":"test","turn_count":0},
        "req":{"title":"fixture","resource_leases":[{"provider":"generic_o_auth","scopes":["read"]}],
          "payload":{"kind":"agent_dispatch","agent":"custom_cli","prompt":"test","extra_args":["node","-e",script]}},
        "granted_leases":[
          {"lease_id":"L","account_id":"a","provider":"generic_o_auth","scopes":["read"],"credential_kind":"scoped_bearer_token","credential_value":"fixture-business-\\quoted\"value","expires_at_ms":now_ms()+60000},
          {"lease_id":"S","account_id":"b","provider":"cloudflare","scopes":["snapshot:read"],"credential_kind":"presigned_download_url","credential_value":"fixture-snapshot-value","expires_at_ms":now_ms()+60000}
        ],"sync_plan":SyncPlan::StatelessScratch
    })).unwrap();
    jobs.start(&mut running, task, Some("fixture-mcp-value".into()));
    timeout(Duration::from_secs(8), running.join_next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let screen = jobs.screen("task_safe", 200).unwrap();
    assert!(screen.contains("ordinary progress") && screen.contains("stderr [redacted]"));
    assert!(!screen.contains("fixture-"));
    let mut asked = false;
    while let Ok((_, frame)) = wire.try_recv() {
        assert!(!serde_json::to_string(&frame).unwrap().contains("fixture-"));
        if let NodeToHubFrame::TaskStateUpdate {
            state: TaskState::AwaitingInput,
            summary,
            session_id,
            ..
        } = frame
        {
            assert_eq!(summary.as_deref(), Some("confirm [redacted] [redacted]"));
            assert!(session_id.is_none());
            asked = true;
        }
    }
    assert!(asked);
}

async fn stalled_download(action: &str) {
    let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let download = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = std::env::temp_dir().join(format!(
        "orch-session-{}-{action}-{}",
        std::process::id(),
        now_ms()
    ));
    let cfg = Arc::new(fixture(
        dir.clone(),
        format!("http://{}", hub.local_addr().unwrap()),
    ));
    let (stop, shutdown) = watch::channel(false);
    let client = tokio::spawn(run_node_session_until(cfg, shutdown));
    let mut ws = accept_async(hub.accept().await.unwrap().0).await.unwrap();
    ws.send(welcome()).await.unwrap();
    let marker = dir.join("payload");
    let task: TaskRecord=serde_json::from_value(json!({
        "task_id":"task_one","state":"dispatched","created_at_ms":1,"updated_at_ms":1,
        "req":{"title":"fixture","project_id":"project",
        "payload":{"kind":"build_test","command":"node","args":["-e","require('fs').writeFileSync(process.argv[1],'ran')",marker],"env":{}}},
        "granted_leases":[ShortLivedLeaseGrant{
            lease_id:"lease".into(),account_id:"fixture".into(),provider:AccountProvider::Cloudflare,scopes:vec![],
            credential_kind:IssuedCredentialKind::PresignedDownloadUrl,
            credential_value:format!("http://{}/snapshot",download.local_addr().unwrap()),expires_at_ms:now_ms()+30000,
        }],
        "sync_plan":SyncPlan::WanSnapshot{source_node_id:None,provider:SnapshotProvider::CloudflareR2,object_key:"snapshot".into()},
    })).unwrap();
    let frame = |f: HubToNodeFrame| Message::Text(serde_json::to_string(&f).unwrap());
    ws.send(frame(HubToNodeFrame::DispatchTask {
        task: Box::new(task),
        delegated_mcp_token: None,
    }))
    .await
    .unwrap();
    let (mut stalled, _) = download.accept().await.unwrap();
    let mut buf = [0; 1024];
    let n = stalled.read(&mut buf).await.unwrap();
    assert!(buf[..n].starts_with(b"GET /snapshot "));
    let workspace = dir.join("wan-snapshots").join("task_one");
    assert!(workspace.is_dir());
    if action == "cancel" {
        ws.send(frame(HubToNodeFrame::CancelTask {
            task_id: "task_one".into(),
            created_at_ms: None,
            attempt: None,
            session_id: None,
        }))
        .await
        .unwrap();
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            if let NodeToHubFrame::TaskStateUpdate { state, attempt, .. } =
                serde_json::from_str(msg.to_text().unwrap()).unwrap()
            {
                assert_eq!(
                    attempt,
                    Some(TaskAttempt {
                        turn_count: 0,
                        retry_count: 0
                    })
                );
                if state != TaskState::Running {
                    assert_eq!(state, TaskState::Cancelled);
                    break;
                }
            }
        }
        assert!(!workspace.exists());
        ws.send(frame(HubToNodeFrame::Ping { ts_ms: 23 }))
            .await
            .unwrap();
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            if matches!(
                serde_json::from_str(msg.to_text().unwrap()),
                Ok(NodeToHubFrame::Pong { ts_ms: 23 })
            ) {
                break;
            }
        }
    }
    if action == "shutdown" {
        stop.send(true).unwrap();
    } else {
        ws.close(None).await.unwrap();
    }
    client.await.unwrap().unwrap();
    assert!(
        !workspace.exists(),
        "session returned with a live workspace"
    );
    assert!(dir.join("wan-snapshots").is_dir());
    assert!(!marker.exists());
    assert!(timeout(Duration::from_millis(100), download.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn reconnect_preserves_old_completed_receipt_and_resumable_draft() {
    use orch_drivers::prepare_workspace_sync;
    use std::{fs, time::SystemTime};
    let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", hub.local_addr().unwrap());
    let root = std::env::temp_dir().join(format!("orch-old-{}-{}", std::process::id(), now_ms()));
    let (logs, _) = mpsc::unbounded_channel();
    let mut task: TaskRecord = serde_json::from_value(json!({
        "task_id":"old","state":"running","created_at_ms":1,"updated_at_ms":1,
        "req":{"title":"draft","payload":{"kind":"agent_dispatch","agent":"custom_cli","prompt":"ask"}},
        "granted_leases":[], "sync_plan":SyncPlan::StatelessScratch,
        "session":{"mode":"headless_resume","node_id":"test","turn_count":0}
    })).unwrap();
    let mut ws = prepare_workspace_sync(&task, &url, &root, &logs)
        .await
        .unwrap();
    let draft = ws.path().join("draft");
    fs::write(&draft, "pending reply").unwrap();
    ws.retain(&task, &url, true).unwrap();
    let old = SystemTime::now() - Duration::from_secs(25 * 3600);
    for path in [
        ws.path().to_owned(),
        root.join("scratch/.orch-session-old.json"),
    ] {
        let mut options = fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.access_mode(0x100).custom_flags(0x02000000); // FILE_WRITE_ATTRIBUTES, BACKUP_SEMANTICS
        }
        options
            .read(true)
            .open(path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }
    let cfg = Arc::new(fixture(root.clone(), url.clone()));
    let client = tokio::spawn(run_node_session_once(cfg));
    timeout(Duration::from_secs(5), async {
        let mut socket = accept_async(hub.accept().await.unwrap().0).await.unwrap();
        let msg = socket.next().await.unwrap().unwrap();
        assert!(matches!(
            serde_json::from_str(msg.to_text().unwrap()),
            Ok(NodeToHubFrame::Authenticate { .. })
        ));
        socket.send(welcome()).await.unwrap();
        socket.close(None).await.unwrap();
        client.await.unwrap().unwrap();
    })
    .await
    .unwrap();
    assert!(
        draft.exists(),
        "a local exit is not permission to expire a conversation"
    );
    task.session.as_mut().unwrap().turn_count = 1;
    let mut next = prepare_workspace_sync(&task, &url, &root, &logs)
        .await
        .unwrap();
    assert_eq!(
        fs::read(next.path().join("draft")).unwrap(),
        b"pending reply"
    );
    next.retain(&task, &url, false).unwrap();
    // Wait for the session to drain after each batch, not an arbitrary delay.
    let send_cancel = |frames: Vec<serde_json::Value>| {
        let cfg = Arc::new(fixture(root.clone(), url.clone()));
        let hub = &hub;
        async move {
            let client = tokio::spawn(run_node_session_once(cfg));
            let mut socket = accept_async(hub.accept().await.unwrap().0).await.unwrap();
            socket.next().await.unwrap().unwrap();
            socket.send(welcome()).await.unwrap();
            for frame in frames {
                socket.send(Message::Text(frame.to_string())).await.unwrap();
            }
            socket.close(None).await.unwrap();
            client.await.unwrap().unwrap();
        }
    };
    let valid =
        json!({"type":"cancel_task","task_id":"old","created_at_ms":1,"attempt":task.attempt()});
    let mut old_turn = valid.clone();
    old_turn["attempt"]["turn_count"] = json!(0);
    let mut old_task = valid.clone();
    old_task["created_at_ms"] = json!(0);
    timeout(
        Duration::from_secs(5),
        send_cancel(vec![
            json!({"type":"cancel_task","task_id":"old"}),
            old_turn,
            old_task,
        ]),
    )
    .await
    .unwrap();
    assert_eq!(fs::read(&draft).unwrap(), b"pending reply");
    timeout(Duration::from_secs(5), send_cancel(vec![valid]))
        .await
        .unwrap();
    assert!(!draft.exists());
}

#[tokio::test]
async fn close_drains_preparing_dispatch_before_reconnect() {
    timeout(Duration::from_secs(5), stalled_download("close"))
        .await
        .unwrap();
}

#[tokio::test]
async fn shutdown_drains_preparing_dispatch_before_exit() {
    timeout(Duration::from_secs(5), stalled_download("shutdown"))
        .await
        .unwrap();
}

#[tokio::test]
async fn cancellation_interrupts_wan_preparation_without_closing_connection() {
    timeout(Duration::from_secs(5), stalled_download("cancel"))
        .await
        .unwrap();
}
