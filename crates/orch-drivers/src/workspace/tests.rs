use super::*;
use serde_json::json;

mod ownership;

fn task(plan: SyncPlan) -> TaskRecord {
    serde_json::from_value(json!({
        "task_id":"task_1", "req":{"title":"test","project_id":"sample","payload":{"kind":"app_action","app_id":"app","action":"noop","params":{}}},
        "state":"queued", "sync_plan":plan,"granted_leases":[], "created_at_ms":0,"updated_at_ms":0
    })).unwrap()
}

fn agent(turn: u32) -> TaskRecord {
    let mut t = task(SyncPlan::StatelessScratch);
    t.req.project_id = None;
    t.req.payload =
        serde_json::from_value(json!({"kind":"agent_dispatch","agent":"codex","prompt":"test"}))
            .unwrap();
    t.session = Some(AgentSessionHandle {
        mode: AgentSessionMode::HeadlessResume,
        resident_release: None,
        node_id: "pc".into(),
        session_id: None,
        turn_count: turn,
        pending_question: None,
        follow_up_prompt: None,
        last_screen: None,
        last_screen_at_ms: None,
    });
    t
}

#[tokio::test]
async fn cancellation_and_resume_never_claim_unmarked_or_foreign_session_directories() {
    let root = std::env::temp_dir().join(format!(
        "orch-retained-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let (tx, _) = mpsc::unbounded_channel();
    let initial = agent(0);
    let resumed = agent(1);
    let mut workspace = prepare_workspace_sync(&initial, "https://hub/w/a", &root, &tx)
        .await
        .unwrap();
    let file = workspace.path().join("draft.txt");
    std::fs::write(&file, b"local edit").unwrap();
    workspace
        .retain(&initial, "https://hub/w/a", false)
        .unwrap();
    workspace.cleanup().await.unwrap();
    assert!(
        cleanup_retained_workspace(&root, "https://hub/w/b", "task_1")
            .await
            .is_err()
    );
    assert!(
        prepare_workspace_sync(&resumed, "https://hub/w/b", &root, &tx)
            .await
            .is_err()
    );
    let mut different = resumed.clone();
    different.created_at_ms += 1;
    assert!(
        prepare_workspace_sync(&different, "https://hub/w/a", &root, &tx)
            .await
            .is_err()
    );
    let mut workspace = prepare_workspace_sync(&resumed, "https://hub/w/a/", &root, &tx)
        .await
        .unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"local edit");
    workspace
        .retain(&resumed, "https://hub/w/a", false)
        .unwrap();
    cleanup_retained_workspace(&root, "https://hub/w/a", "task_1")
        .await
        .unwrap();
    assert!(!file.exists());
    assert!(
        prepare_workspace_sync(&resumed, "https://hub/w/a", &root, &tx)
            .await
            .is_err()
    );
    assert!(!file.parent().unwrap().exists());
    std::fs::create_dir(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "unowned").unwrap();
    assert!(
        prepare_workspace_sync(&resumed, "https://hub/w/a", &root, &tx)
            .await
            .is_err()
    );
    cleanup_retained_workspace(&root, "https://hub/w/a", "task_1")
        .await
        .unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"unowned");
}

#[tokio::test]
#[allow(deprecated)]
async fn initial_retry_requires_the_same_ownership_as_a_follow_up() {
    let root = std::env::temp_dir().join(format!(
        "orch-expiry-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let (tx, _) = mpsc::unbounded_channel();
    let mut task = agent(0);
    task.retry_count = 1;
    let mut ws = prepare_workspace_sync(&task, "https://hub", &root, &tx)
        .await
        .unwrap();
    ws.retain(&task, "https://hub", true).unwrap();
    assert_eq!(
        crate::prune_aged_session_workspaces(&root, Duration::ZERO),
        0
    );
    assert_eq!(
        crate::prune_hub_sessions(&root, Duration::ZERO, "https://hub"),
        0
    );
    assert!(prepare_workspace_sync(&task, "https://other", &root, &tx)
        .await
        .is_err());
    assert!(
        prepare_workspace_sync(&task, "https://hub", &root, &tx)
            .await
            .is_err(),
        "a redelivered attempt must not rerun the payload"
    );
    task.retry_count += 1;
    let retry = prepare_workspace_sync(&task, "https://hub", &root, &tx)
        .await
        .unwrap();
    assert_eq!(ws.path(), retry.path());
    assert!(prepare_workspace_sync(&task, "https://hub", &root, &tx)
        .await
        .is_err());
    retry.cleanup().await.unwrap();
}

#[tokio::test]
async fn missing_workspace_and_existing_scratch_never_become_executable_or_removed() {
    let root = std::env::temp_dir().join(format!("prep-{}-missing", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let (tx, _) = mpsc::unbounded_channel();
    let missing = root.join("missing");
    let local = task(SyncPlan::LocalClosedLoop {
        workspace_path: missing.display().to_string(),
    });
    assert!(prepare_workspace_sync(&local, "", &root, &tx)
        .await
        .is_err());
    assert!(!missing.exists());
    let mut no_plan = local.clone();
    no_plan.sync_plan = None;
    assert!(prepare_workspace_sync(&no_plan, "", &root, &tx)
        .await
        .is_err());

    let mut lan = task(SyncPlan::LanGitWorktree {
        source_node_id: "source".into(),
        lan_git_url: None,
        peer_probe_addr: None,
        worktree_branch: "orch/sample/task_1".into(),
    });
    let owned = root.join("lan-worktrees/task_1");
    assert!(prepare_workspace_sync(&lan, "", &root, &tx).await.is_err());
    assert!(!owned.exists());
    std::fs::create_dir(&owned).unwrap();
    std::fs::write(owned.join("local.txt"), "preserve").unwrap();
    assert!(prepare_workspace_sync(&lan, "", &root, &tx).await.is_err());
    assert_eq!(std::fs::read(owned.join("local.txt")).unwrap(), b"preserve");

    lan.sync_plan = Some(SyncPlan::WanSnapshot {
        source_node_id: None,
        provider: SnapshotProvider::CloudflareR2,
        object_key: "test".into(),
    });
    assert!(prepare_workspace_sync(&lan, "", &root, &tx).await.is_err());
    assert!(!root.join("wan-snapshots/task_1").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn malformed_snapshot_response_is_an_error_not_an_executable_workspace() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = [0; 1024];
        let _ = socket.read(&mut request).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"format_version\":\"/snapshot?test-value\"}")
            .await
            .unwrap();
    });
    let root = std::env::temp_dir().join(format!("prep-{}-invalid", std::process::id()));
    let mut wan = task(SyncPlan::WanSnapshot {
        source_node_id: None,
        provider: SnapshotProvider::CloudflareR2,
        object_key: "test".into(),
    });
    wan.granted_leases.push(ShortLivedLeaseGrant {
        lease_id: "l".into(),
        account_id: "a".into(),
        scopes: vec!["snapshot:read".into()],
        provider: AccountProvider::Cloudflare,
        credential_kind: IssuedCredentialKind::PresignedDownloadUrl,
        credential_value: format!("http://{addr}/snapshot?test-value"),
        expires_at_ms: u64::MAX,
    });
    let (tx, _) = mpsc::unbounded_channel();
    let error = prepare_workspace_sync(&wan, "", &root, &tx)
        .await
        .err()
        .unwrap();
    assert!(error
        .to_string()
        .contains("invalid workspace snapshot JSON"));
    assert!(!format!("{error:#}").contains("test-value"));
    assert!(!root.join("wan-snapshots/task_1").exists());
    server.await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn delayed_stage_retries_its_own_key_even_when_an_old_latest_lease_is_first() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let root = std::env::temp_dir().join(format!("prep-{}-delayed", std::process::id()));
    let source = root.join("source");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("proof"), b"this dispatch").unwrap();
    let bundle =
        serde_json::to_vec(&snapshot::pack_workspace_snapshot(&source, "sample").unwrap()).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hub = format!("http://{}", listener.local_addr().unwrap());
    let key = "orch-staging/example.bundle.json";
    let server = tokio::spawn(async move {
        for ready in [false, true] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 2048];
            let n = socket.read(&mut buffer).await.unwrap();
            assert!(String::from_utf8_lossy(&buffer[..n])
                .starts_with(&format!("GET /v1/snapshots/{key}?")));
            let (status, body) = if ready {
                ("200 OK", bundle.as_slice())
            } else {
                ("404 Not Found", &[][..])
            };
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(body).await.unwrap();
        }
    });
    let mut wan = task(SyncPlan::WanSnapshot {
        source_node_id: Some("source".into()),
        provider: SnapshotProvider::CloudflareR2,
        object_key: key.into(),
    });
    for k in ["snapshots/sample/latest.bundle.json", key] {
        wan.granted_leases.push(ShortLivedLeaseGrant {
            lease_id: "lease".into(),
            account_id: "hub".into(),
            provider: AccountProvider::Cloudflare,
            scopes: vec!["snapshot:read".into()],
            credential_kind: IssuedCredentialKind::PresignedDownloadUrl,
            credential_value: format!("/v1/snapshots/{k}?sig=test"),
            expires_at_ms: u64::MAX,
        });
    }
    let (tx, _) = mpsc::unbounded_channel();
    let workspace = tokio::time::timeout(
        Duration::from_secs(5),
        prepare_workspace_sync(&wan, &hub, &root, &tx),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        std::fs::read(workspace.path().join("proof")).unwrap(),
        b"this dispatch"
    );
    workspace.cleanup().await.unwrap();
    server.await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
}
