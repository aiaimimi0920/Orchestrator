use super::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::timeout;

async fn agent_script(script: &str) -> (ExecutionOutcome, Vec<String>) {
    let (_owner, cancel) = watch::channel(false);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let outcome = run_streaming_subprocess(
        "node",
        &["-e".into(), script.into()],
        &std::env::temp_dir(),
        &BTreeMap::new(),
        EventStreamKind::AgentEvent,
        Some(Duration::from_secs(5)),
        cancel,
        tx,
    )
    .await
    .unwrap();
    let mut lines = Vec::new();
    while let Some((_, line)) = rx.recv().await {
        lines.push(line);
    }
    (outcome, lines)
}

#[tokio::test]
async fn failed_agent_cannot_turn_a_nonzero_exit_into_operator_input() {
    let (outcome, _) =
        agent_script("console.log('[ORCH_AWAITING_INPUT] stale');process.exitCode=19").await;
    assert_eq!(
        (outcome.kind, outcome.exit_code),
        (ExecutionOutcomeKind::Completed, 19)
    );
}

#[tokio::test]
async fn oversized_and_invalid_lines_are_diagnostics_not_agent_signals() {
    let (outcome,lines) = agent_script(r#"
        process.stdout.write('[ORCH_SESSION_ID] bogus'+'x'.repeat(1024*1024)+'\r\n');
        process.stdout.write(Buffer.concat([Buffer.from('[ORCH_SESSION_ID] other'),Buffer.from([255,10])]));
        process.stdout.write('[ORCH_SESSION_ID] correct\r\n');
        process.stdout.write('[ORCH_AWAITING_INPUT] 继续吗');
    "#).await;
    assert_eq!(lines.len(), 4);
    assert!(lines[0].len() <= 16 * 1024 && lines[0].ends_with("[truncated]"));
    assert_eq!(lines[2], "[ORCH_SESSION_ID] correct");
    assert_eq!(outcome.session_id.as_deref(), Some("correct"));
    assert_eq!(outcome.kind, ExecutionOutcomeKind::AwaitingInput);
    assert_eq!(outcome.summary, "继续吗");
}

#[tokio::test]
async fn delegated_endpoint_must_match_the_full_hub_workspace() {
    let hub = "https://hub.invalid/w/account-a/";
    let allowed = "https://hub.invalid/w/account-a/mcp";
    for url in [
        allowed,
        "https://hub.invalid/w/b/mcp",
        "https://other.invalid/mcp",
        "https://hub.invalid/w/account-a/mcp?secret=private",
        "https://secret@hub.invalid/w/account-a/mcp",
    ] {
        let task: TaskRecord=serde_json::from_value(json!({
            "task_id":"fixture","state":"dispatched","created_at_ms":1,"updated_at_ms":1,
            "req":{"title":"fixture","payload":{"kind":"agent_dispatch","agent":"custom_cli","inject_mcp_url":url,
                "prompt":"fixture","extra_args":["node","-e","if (process.env.ORCH_MCP_URL !== process.argv[1] || process.env.ORCH_MCP_TOKEN !== 'fixture-token') process.exit(2)",allowed]}},
            "granted_leases":[]
        })).unwrap();
        let (_tx, rx) = watch::channel(false);
        let (logs, _rx) = mpsc::unbounded_channel();
        let result = execute_task_payload(
            &task,
            &std::env::temp_dir(),
            &[],
            DelegatedMcpContext {
                hub_http_url: hub,
                delegated_mcp_token: Some("fixture-token"),
                interrupt_rx: None,
            },
            rx,
            logs,
        )
        .await;
        if url == allowed {
            assert_eq!(result.unwrap().exit_code, 0);
        } else {
            let err = result.unwrap_err().to_string();
            assert!(
                err.contains("MCP endpoint")
                    && !err.contains("secret")
                    && !err.contains("fixture-token")
            );
        }
    }
}

#[tokio::test]
async fn payload_environment_does_not_inherit_hub_or_other_task_authority() {
    if std::env::var_os("FIXTURE_INHERITANCE").is_none() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "execution_tests::payload_environment_does_not_inherit_hub_or_other_task_authority",
            ])
            .env("FIXTURE_INHERITANCE", "fixture")
            .env("ORCH_MASTER_SECRET", "private")
            .env("ORCH_NODE_TOKEN", "private")
            .env("orch_admin_token", "private")
            .env("ORCH_MCP_TOKEN", "private")
            .env("ORCH_LEASE_3_TOKEN", "private")
            .env("ORCH_RESUME_SESSION_ID", "private")
            .env("LOOM_DAEMON_TOKEN", "private")
            .env("ORCH_WEBHOOK_BUILD", "private")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let (_tx, rx) = watch::channel(false);
    let (logs, _rx) = mpsc::unbounded_channel();
    let code = r#"
        const env=process.env;
        if (Object.keys(env).some(k=>/^(ORCH_|LOOM_DAEMON_TOKEN)/i.test(k) && k!=='ORCH_LEASE_0_TOKEN')) process.exit(4);
        if (env.ORCH_LEASE_0_TOKEN!=='current' || env.FIXTURE_INHERITANCE!=='fixture') process.exit(5);
    "#;
    let outcome = run_streaming_subprocess(
        "node",
        &["-e".into(), code.into()],
        &std::env::temp_dir(),
        &BTreeMap::from([("ORCH_LEASE_0_TOKEN".into(), "current".into())]),
        EventStreamKind::Stdout,
        Some(Duration::from_secs(5)),
        rx,
        logs,
    )
    .await
    .unwrap();
    assert_eq!(outcome.exit_code, 0);
    let status=environment::payload_command("git")
        .args(["-c", "alias.orch-check=!test -z \"$ORCH_NODE_TOKEN$ORCH_MASTER_SECRET$ORCH_WEBHOOK_BUILD$LOOM_DAEMON_TOKEN\" && test \"$FIXTURE_INHERITANCE\" = fixture", "orch-check"])
        .current_dir(std::env::temp_dir()).status().await.unwrap();
    assert!(status.success());
}

#[test]
fn google_internal_grants_are_never_advertised_as_oauth_access_tokens() {
    let mut grant = ShortLivedLeaseGrant {
        lease_id: "lease".into(),
        account_id: "fixture".into(),
        provider: AccountProvider::GoogleDrive,
        scopes: vec![],
        credential_kind: IssuedCredentialKind::ScopedBearerToken,
        credential_value: "orch_sts_fixture".into(),
        expires_at_ms: 30_000,
    };
    let internal = lease_environment(std::slice::from_ref(&grant));
    assert_eq!(internal["ORCH_LEASE_0_TOKEN"], "orch_sts_fixture");
    assert!(!internal.contains_key("ORCH_GOOGLE_ACCESS_TOKEN"));
    grant.credential_kind = IssuedCredentialKind::OAuthAccessToken;
    grant.credential_value = "access".into();
    assert_eq!(
        lease_environment(&[grant])["ORCH_GOOGLE_ACCESS_TOKEN"],
        "access"
    );
}

async fn stalled_webhook(cancel: bool) -> ExecutionOutcome {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app = GenericAppManifest {
        app_id: "fixture".into(),
        display_name: "test".into(),
        trigger: GenericTriggerSpec::HttpWebhook {
            base_url: format!("http://{}", server.local_addr().unwrap()),
            health_path: None,
            bearer_env: None,
        },
    };
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let (log_tx, _log_rx) = mpsc::unbounded_channel();
    let serve = async {
        let (mut socket, _) = server.accept().await.unwrap();
        let mut buf = [0; 1024];
        assert!(socket.read(&mut buf).await.unwrap() > 0);
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 50000\r\n\r\npartial")
            .await
            .unwrap();
        socket.write_all(&vec![b'x'; 32768]).await.unwrap();
        if cancel {
            cancel_tx.send(true).unwrap();
        }
        socket
    };
    let invoke = async {
        invoke_local_application(
            "fixture",
            "run",
            &json!({}),
            &[app],
            &BTreeMap::new(),
            (!cancel).then_some(Duration::from_millis(400)),
            cancel_rx,
            log_tx,
        )
        .await
        .unwrap()
    };
    let (_socket, outcome) = timeout(Duration::from_secs(3), async {
        tokio::join!(serve, invoke)
    })
    .await
    .expect("request body must not outlive the task");
    outcome
}

#[tokio::test]
async fn cancellation_stops_an_in_flight_webhook() {
    assert_eq!(
        stalled_webhook(true).await.kind,
        ExecutionOutcomeKind::Cancelled
    );
}

#[tokio::test]
async fn task_timeout_covers_the_webhook_response_body() {
    assert_eq!(
        stalled_webhook(false).await.kind,
        ExecutionOutcomeKind::TimedOut
    );
}

#[tokio::test]
async fn chunked_large_webhook_keeps_status_and_a_bounded_preview() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", server.local_addr().unwrap());
    let app = GenericAppManifest {
        app_id: "fixture".into(),
        display_name: "test".into(),
        trigger: GenericTriggerSpec::HttpWebhook {
            base_url,
            health_path: None,
            bearer_env: None,
        },
    };
    let (_owner, cancel) = watch::channel(false);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let serve = async {
        let (mut socket, _) = server.accept().await.unwrap();
        assert!(socket.read(&mut [0; 1024]).await.unwrap() > 0);
        socket.write_all(b"HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n\xe4\r\n2\r\n\xb8\xad\r\n10000\r\n").await.unwrap();
        socket.write_all(&vec![b'x'; 65536]).await.unwrap();
        socket.write_all(b"\r\n0\r\n\r\n").await.unwrap();
    };
    let invoke = async {
        invoke_local_application(
            "fixture",
            "write",
            &json!({}),
            &[app],
            &BTreeMap::new(),
            Some(Duration::from_secs(4)),
            cancel,
            tx,
        )
        .await
        .unwrap()
    };
    let ((), result) = tokio::join!(serve, invoke);
    assert_eq!(result.exit_code, 0);
    assert!(result.summary.contains("201"));
    let (_, line) = rx.try_recv().unwrap();
    assert!(line.starts_with('中') && line.len() <= 16 * 1024 && line.ends_with("[truncated]"));
}

#[tokio::test]
async fn truncated_webhook_response_is_not_a_successful_empty_body() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", server.local_addr().unwrap());
    let app = GenericAppManifest {
        app_id: "fixture".into(),
        display_name: "test".into(),
        trigger: GenericTriggerSpec::HttpWebhook {
            base_url,
            health_path: None,
            bearer_env: None,
        },
    };
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let (log_tx, _log_rx) = mpsc::unbounded_channel();
    let serve = async {
        let (mut socket, _) = server.accept().await.unwrap();
        let mut buf = [0; 1024];
        assert!(socket.read(&mut buf).await.unwrap() > 0);
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 30\r\n\r\npartial")
            .await
            .unwrap();
        socket.shutdown().await.unwrap();
    };
    let invoke = async {
        invoke_local_application(
            "fixture",
            "run",
            &json!({}),
            &[app],
            &BTreeMap::new(),
            Some(Duration::from_secs(2)),
            cancel_rx,
            log_tx,
        )
        .await
    };
    let ((), result) = tokio::join!(serve, invoke);
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("HTTP request failed"));
}

#[tokio::test]
async fn inherited_pipes_do_not_disable_the_subprocess_deadline() {
    // The launcher exits immediately; its short-lived helper holds both pipes.
    if std::env::var_os("ORCH_TEST_LAUNCH_PIPE_HOLDER").is_some() {
        #[allow(clippy::zombie_processes)]
        let _detached = std::process::Command::new("node")
            .args(["-e", "setTimeout(() => {}, 2500)"])
            .spawn()
            .unwrap();
        println!("launched");
        return;
    }
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let (log_tx, mut logs) = mpsc::unbounded_channel();
    let out = timeout(
        Duration::from_secs(2),
        run_streaming_subprocess(
            std::env::current_exe().unwrap().to_str().unwrap(),
            &[
                "--nocapture".into(),
                "inherited_pipes_do_not_disable_the_subprocess_deadline".into(),
            ],
            &std::env::temp_dir(),
            &BTreeMap::from([("ORCH_TEST_LAUNCH_PIPE_HOLDER".into(), "1".into())]),
            EventStreamKind::Stdout,
            Some(Duration::from_millis(900)),
            cancel_rx,
            log_tx,
        ),
    )
    .await
    .expect("inherited pipe prevented timeout")
    .unwrap();
    let mut messages = vec![];
    while let Ok((_, line)) = logs.try_recv() {
        messages.push(line);
    }
    assert!(
        messages.iter().any(|line| line.contains("launched")),
        "{messages:?}"
    );
    assert_eq!(out.kind, ExecutionOutcomeKind::TimedOut, "{messages:?}");
    assert!(
        logs.is_closed(),
        "detached readers keep the log forwarder alive"
    );
}

#[test]
fn command_exists_resolves_explicit_paths_and_bare_commands() {
    let exe = std::env::current_exe().expect("current test executable");
    assert!(crate::command_exists(exe.to_str().unwrap()));
    #[cfg(windows)]
    {
        let forward = exe.to_str().unwrap().replace('\\', "/");
        assert!(crate::command_exists(&forward));
        let stem = exe.with_extension("");
        assert!(crate::command_exists(stem.to_str().unwrap()));
    }
    assert!(crate::command_exists("cargo"));
    assert!(!crate::command_exists(""));
    assert!(!crate::command_exists("orch-nonexistent-binary-9f8e7d6c"));
}
