use orch_daemon::{spawn_daemon_server, DaemonConfig};
use orch_drivers::{GenericAppManifest, GenericTriggerSpec};
use orch_mcp::{JsonRpcRequest, JsonRpcResponse};
use orch_node::{pair_node_with_hub, run_node_session_once, NodeAgentConfig};
use orch_protocol::*;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

#[path = "suites/account_edits.rs"]
mod account_edits;
#[path = "suites/agent_sessions.rs"]
mod agent_sessions;
#[path = "suites/bootstrap.rs"]
mod bootstrap;
#[path = "suites/builds.rs"]
mod builds;
#[path = "suites/cancellation.rs"]
mod cancellation;
#[path = "suites/event_storage.rs"]
mod event_storage;
#[path = "suites/ipc.rs"]
mod ipc;
#[path = "suites/session_takeover.rs"]
mod session_takeover;
#[path = "suites/workflow_http.rs"]
mod workflow_http;
#[path = "suites/workspace_sync.rs"]
mod workspace_sync;

fn make_profile(
    id: &str,
    os: OsFamily,
    lan_seg: &str,
    ip: &str,
    primary_proj: Option<(&str, String)>,
    extra_apps: Vec<LocalAppDescriptor>,
) -> NodeProfile {
    let mut workspaces = Vec::new();
    if let Some((proj, path)) = primary_proj {
        workspaces.push(WorkspaceDescriptor {
            project_id: proj.into(),
            root_path: path.clone(),
            is_primary_worktree: true,
            git_branch: Some("main".into()),
            lan_git_url: Some(path),
        });
    }
    let mut apps = vec![
        LocalAppDescriptor {
            app_id: "loom".into(),
            display_name: "Loom".into(),
            protocol: AppTriggerProtocol::LoomHttp,
            healthy: true,
        },
        LocalAppDescriptor {
            app_id: "beaver".into(),
            display_name: "Beaver".into(),
            protocol: AppTriggerProtocol::BeaverHttp,
            healthy: true,
        },
    ];
    apps.extend(extra_apps);

    NodeProfile {
        node_id: id.into(),
        display_name: id.into(),
        os,
        tags: vec!["rust".into(), "git".into()],
        agents: vec![
            AgentKind::Codex,
            AgentKind::ClaudeCode,
            AgentKind::GeminiCli,
        ],
        apps,
        workspaces,
        lan: LanFingerprint {
            lan_segment_id: lan_seg.into(),
            local_ips: vec![ip.into()],
            peer_probe_port: None,
            project_origin_id: None,
        },
        metrics: NodeMetrics::default(),
        online: true,
        last_heartbeat_ms: 0,
    }
}

#[tokio::test]
async fn end_to_end_three_nodes_dag_approval_cancel_cooldown_and_scoped_mcp() {
    let admin_token = "test_admin_secret_token_2026".to_string();
    let master_secret = "test_cloudflare_kek_master_secret_2026".to_string();

    let (addr, _server_handle) = spawn_daemon_server(
        "127.0.0.1:0".parse::<SocketAddr>().unwrap(),
        DaemonConfig {
            edition: RuntimeEdition::Web,
            admin_token: admin_token.clone(),
            master_secret,
            db_path: ":memory:".to_string(),
        },
    )
    .await
    .expect("spawn daemon");

    let base_url = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. Verify Web UI console (`/ui/`)
    let ui_html = client
        .get(format!("{base_url}/ui/"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(ui_html.contains("Orchestrator 控制面"));

    let tmp_root = std::env::temp_dir().join(format!(
        "orch_e2e_v2_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let app_a_dir = tmp_root.join("AppA");
    std::fs::create_dir_all(&app_a_dir).unwrap();
    std::fs::write(app_a_dir.join("SYNC_PROOF.txt"), "lan-committed-source\n").unwrap();
    let (endpoint, ipc_receiver) = ipc::listen(&tmp_root);
    // This LAN fixture really checks out committed source on the peer. Only the
    // newly created temporary AppA repository is initialized, never the project.
    for args in [
        vec!["init", "-q", "-b", "main"],
        vec!["add", "--", "SYNC_PROOF.txt"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=disabled-hooks",
            "commit",
            "-qm",
            "fixture",
        ],
    ] {
        assert!(std::process::Command::new("git")
            .current_dir(&app_a_dir)
            .args(args)
            .status()
            .unwrap()
            .success());
    }

    // Git peers must see the commit; the WAN snapshot must see the current working copy.
    let previous = orch_drivers::snapshot::pack_workspace_snapshot(&app_a_dir, "AppA").unwrap();
    client
        .put(format!(
            "{base_url}/v1/snapshots/snapshots/AppA/latest.bundle.json"
        ))
        .bearer_auth(&admin_token)
        .json(&previous)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    std::fs::write(
        app_a_dir.join("SYNC_PROOF.txt"),
        "zero-config-wan-snapshot-ok\n",
    )
    .unwrap();
    let generic_manifest = GenericAppManifest {
        app_id: "custom-render".into(),
        display_name: "Custom Render Tool".into(),
        trigger: GenericTriggerSpec::LocalIpc {
            pipe_or_socket_path: endpoint,
        },
    };

    // 2. Pair and connect 3 worker machines over outbound WebSockets
    let specs = vec![
        (
            make_profile(
                "windows-desktop",
                OsFamily::Windows,
                "home-lan",
                "192.168.50.10",
                Some(("AppA", app_a_dir.to_string_lossy().to_string())),
                vec![],
            ),
            vec![],
        ),
        (
            make_profile(
                "windows-laptop",
                OsFamily::Windows,
                "home-lan",
                "192.168.50.11",
                None,
                vec![LocalAppDescriptor {
                    app_id: "custom-render".into(),
                    display_name: "Custom Render Tool".into(),
                    protocol: AppTriggerProtocol::LocalIpc,
                    healthy: true,
                }],
            ),
            vec![generic_manifest],
        ),
        (
            make_profile(
                "linux-pc",
                OsFamily::Linux,
                "remote-wan",
                "10.88.0.5",
                None,
                vec![],
            ),
            vec![],
        ),
    ];

    for (profile, gen_apps) in specs {
        let code_resp: CreatePairingCodeResponse = client
            .post(format!("{base_url}/v1/pairing/codes"))
            .bearer_auth(&admin_token)
            .json(&CreatePairingCodeRequest {
                label: profile.node_id.clone(),
                ttl_secs: 300,
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let paired = pair_node_with_hub(&base_url, &code_resp.pairing_code, profile.clone())
            .await
            .unwrap();

        let node_cfg = Arc::new(NodeAgentConfig {
            hub_http_url: base_url.clone(),
            node_id: paired.node_id.clone(),
            node_token: paired.node_token,
            profile,
            scratch_dir: tmp_root.join(format!("scratch-{}", paired.node_id)),
            generic_apps: gen_apps,
        });
        tokio::spawn(async move {
            let _ = run_node_session_once(node_cfg).await;
        });
    }

    for _ in 0..30 {
        let h: serde_json::Value = client
            .get(format!("{base_url}/v1/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if h["nodes_online"].as_u64() == Some(3) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 3. Verify Least-Privilege Scoped MCP Share Token (`orch_mcp_...`)
    for label in ["", "subagent:legacy"] {
        let denied = client
            .post(format!("{base_url}/v1/mcp/tokens"))
            .bearer_auth(&admin_token)
            .json(&json!({"label":label,"scopes":["tasks_read"],"ttl_secs":300}))
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status().as_u16(), 400);
    }
    let share_tok: CreateMcpShareTokenResponse = client
        .post(format!("{base_url}/v1/mcp/tokens"))
        .bearer_auth(&admin_token)
        .json(&CreateMcpShareTokenRequest {
            label: "readonly-ai".into(),
            scopes: vec![McpTokenScope::NodesRead, McpTokenScope::TasksRead],
            ttl_secs: 600,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(share_tok.mcp_token.starts_with("orch_mcp_"));

    let scoped_tools: JsonRpcResponse = client
        .post(format!("{base_url}/mcp"))
        .bearer_auth(&share_tok.mcp_token)
        .json(&JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(10)),
            method: "tools/list".into(),
            params: json!({}),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tool_arr = scoped_tools.result.unwrap()["tools"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(
        tool_arr.len(),
        3,
        "read-only MCP token should only list 3 read tools (nodes_list, tasks_status, tasks_list)"
    );

    let allowed_read: JsonRpcResponse = client
        .post(format!("{base_url}/mcp"))
        .bearer_auth(&share_tok.mcp_token)
        .json(&JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(1)),
            method: "tools/call".into(),
            params: json!({ "name": "nodes_list", "arguments": {} }),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(allowed_read.error.is_none());

    let denied_write: JsonRpcResponse = client
        .post(format!("{base_url}/mcp"))
        .bearer_auth(&share_tok.mcp_token)
        .json(&JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(2)),
            method: "tools/call".into(),
            params: json!({
                "name": "tasks_dispatch",
                "arguments": {
                    "title": "Unauthorized write",
                    "payload": { "kind": "build_test", "command": "rustc", "args": ["--version"], "env": {} }
                }
            }),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(denied_write.error.unwrap().code, -32003);

    // 4. Register Cloudflare R2 + 2 Google Drive accounts & verify 429 cooldown failover!
    let r2_secret = json!({
        "account_id": "cf-demo-acct",
        "bucket": "orch-snapshots",
        "access_key_id": "AKIA_DEMO",
        "secret_access_key": "DO_NOT_LEAK_ROOT_R2_SECRET"
    })
    .to_string();

    for req in [
        RegisterAccountRequest {
            account_id: "cf-r2-pool".into(),
            label: "Main Cloudflare R2".into(),
            provider: AccountProvider::Cloudflare,
            scopes: vec!["*".into()],
            secret_payload: r2_secret,
            quota_limit: 500,
            quota_window_secs: Some(3600),
            priority: 100,
        },
        RegisterAccountRequest {
            account_id: "gdrive-primary".into(),
            label: "Google Drive Primary".into(),
            provider: AccountProvider::GoogleDrive,
            scopes: vec!["*".into()],
            secret_payload: "secret_g1".into(),
            quota_limit: 100,
            quota_window_secs: Some(3600),
            priority: 100,
        },
        RegisterAccountRequest {
            account_id: "gdrive-backup".into(),
            label: "Google Drive Backup".into(),
            provider: AccountProvider::GoogleDrive,
            scopes: vec!["*".into()],
            secret_payload: "secret_g2".into(),
            quota_limit: 100,
            quota_window_secs: Some(3600),
            priority: 50,
        },
    ] {
        let r = client
            .post(format!("{base_url}/v1/accounts"))
            .bearer_auth(&admin_token)
            .json(&req)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 201);
    }

    // Put `gdrive-primary` into 429 rate-limit cooldown -> lease MUST fail over to `gdrive-backup`!
    client
        .post(format!("{base_url}/v1/accounts/cooldown"))
        .bearer_auth(&admin_token)
        .json(&ReportAccountCooldownRequest {
            account_id: "gdrive-primary".into(),
            cooldown_secs: 300,
            mark_unhealthy: false,
            reason: Some("HTTP 429".into()),
        })
        .send()
        .await
        .unwrap();

    let lease_grant: ShortLivedLeaseGrant = client
        .post(format!("{base_url}/v1/accounts/lease"))
        .bearer_auth(&admin_token)
        .json(&AcquireLeaseRequest {
            provider: AccountProvider::GoogleDrive,
            scopes: vec!["drive.file".into()],
            task_id: None,
            object_key: None,
            ttl_secs: 300,
            preferred_account_label: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lease_grant.account_id, "gdrive-backup");

    // 5. Submit 2-Step Multi-Machine DAG Pipeline with Approval Gate via MCP (`workflows_submit_dag`)!
    // Step 1 requires AppA's primary worktree even if live CPU telemetry would prefer a LAN peer.
    // Step 2 (depends on Step 1 + `requires_approval: true`): Trigger `custom-render` IPC on `windows-laptop` (`LanGitWorktree`)!
    let dag_rpc: JsonRpcResponse = client
        .post(format!("{base_url}/mcp"))
        .bearer_auth(&admin_token)
        .json(&JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(201)),
            method: "tools/call".into(),
            params: json!({
                "name": "workflows_submit_dag",
                "arguments": {
                    "workflow_name": "Build on Desktop then Export on Laptop",
                    "steps": [
                        {
                            "step_key": " build_desktop ",
                            "after_steps": [],
                            "task": {
                                "title": "Step 1: Verify rustc on Desktop",
                                "project_id": "AppA",
                                "affinity": "pin_local_only",
                                "required_tags": ["rust"],
                                "payload": {
                                    "kind": "build_test",
                                    "command": "rustc",
                                    "args": ["--version"],
                                    "env": {}
                                }
                            }
                        },
                        {
                            "step_key": "export_laptop",
                            "after_steps": [" build_desktop", "build_desktop"],
                            "task": {
                                "title": "Step 2: Export Scene on LAN Laptop (Approval Required)",
                                "project_id": "AppA",
                                "affinity": "prefer_local",
                                "requires_approval": true,
                                "payload": {
                                    "kind": "app_action",
                                    "app_id": "custom-render",
                                    "action": "export_scene",
                                    "params": { "scene": "finale" }
                                }
                            }
                        }
                    ]
                }
            }),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let dag_text = dag_rpc.result.unwrap()["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    let dag_resp: SubmitWorkflowDagResponse = serde_json::from_str(&dag_text).unwrap();
    let step1_id = dag_resp.step_task_ids["build_desktop"].clone();
    let step2_id = dag_resp.step_task_ids["export_laptop"].clone();
    assert_eq!(
        dag_resp.tasks[1].req.depends_on,
        std::slice::from_ref(&step1_id)
    );

    // Wait for Step 1 to finish and unblock Step 2 into `AwaitingApproval`!
    let mut step2_awaiting = false;
    for _ in 0..60 {
        let t2: TaskRecord = client
            .get(format!("{base_url}/v1/tasks/{step2_id}"))
            .bearer_auth(&admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if t2.state == TaskState::AwaitingApproval {
            step2_awaiting = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    assert!(
        step2_awaiting,
        "Step 2 should transition from BlockedByDependencies to AwaitingApproval after Step 1 succeeds"
    );

    let t1_done: TaskRecord = client
        .get(format!("{base_url}/v1/tasks/{step1_id}"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(t1_done.assigned_node_id.as_deref(), Some("windows-desktop"));
    assert_eq!(t1_done.state, TaskState::Succeeded);

    // Approve step 2: real IPC peer on the LAN worktree worker.
    let approved_t2: TaskRecord = client
        .post(format!("{base_url}/v1/tasks/{step2_id}/approve"))
        .bearer_auth(&admin_token)
        .json(&ApproveTaskRequest {
            approved: true,
            reason: Some("LGTM".into()),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        approved_t2.assigned_node_id.as_deref(),
        Some("windows-laptop")
    );
    assert!(matches!(
        approved_t2.sync_plan,
        Some(SyncPlan::LanGitWorktree { .. })
    ));

    let message = tokio::time::timeout(Duration::from_secs(8), ipc_receiver)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        message,
        json!({"action":"export_scene","params":{"scene":"finale"}})
    );
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let rec: TaskRecord = client
                .get(format!("{base_url}/v1/tasks/{step2_id}"))
                .bearer_auth(&admin_token)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if rec.state.is_terminal() {
                assert_eq!(rec.state, TaskState::Succeeded, "{:?}", rec.summary);
                assert!(rec.summary.unwrap().contains("accepted"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();

    // 6. Verify both the hub cancellation and the worker's subprocess teardown.
    cancellation::verify_live_cancel(&client, &base_url, &admin_token).await;

    // 7. Verify CORS preflight (`OPTIONS /mcp`), `DELETE /v1/accounts/:id`, zero-config WAN snapshot roundtrip (`windows-desktop` -> `linux-pc`), and `DELETE /v1/nodes/:id`!
    let del_acc: serde_json::Value = client
        .delete(format!("{base_url}/v1/accounts/cf-r2-pool"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_acc["removed"], json!(true));

    let opt_resp = client
        .request(reqwest::Method::OPTIONS, format!("{base_url}/mcp"))
        .send()
        .await
        .unwrap();
    assert_eq!(opt_resp.status().as_u16(), 204);
    assert_eq!(
        opt_resp
            .headers()
            .get("access-control-allow-origin")
            .unwrap()
            .to_str()
            .unwrap(),
        "*"
    );

    workspace_sync::verify_peer_checkouts(&client, &base_url, &admin_token, &share_tok.mcp_token)
        .await;

    let del_node: serde_json::Value = client
        .delete(format!("{base_url}/v1/nodes/linux-pc"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_node["removed"], json!(true));

    let _ = std::fs::remove_dir_all(&tmp_root);
}
