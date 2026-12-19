use super::*;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::timeout;
#[path = "archive.rs"]
mod archive;

const ADMIN: &str = "bootstrap-loopback-admin-only";
const KEK: &str = "bootstrap-loopback-master-key";

fn root(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "orch-bootstrap-{name}-{}-{}",
        std::process::id(),
        orch_daemon::store::now_ms()
    ));
    std::fs::create_dir(&path).unwrap();
    path
}

fn daemon(dir: &Path, db: &str) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_orch-daemon"));
    cmd.current_dir(dir)
        .env("ORCH_ADMIN_TOKEN", ADMIN)
        .env("ORCH_MASTER_SECRET", KEK)
        .env("ORCH_DB_PATH", db)
        .kill_on_drop(true)
        .stdout(std::process::Stdio::piped());
    cmd
}

async fn rejected(cmd: &mut Command) {
    let result = timeout(Duration::from_secs(3), cmd.output())
        .await
        .expect("unexpectedly listening")
        .unwrap();
    assert!(!result.status.success());
    assert!(result.stdout.is_empty(), "published false readiness");
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(!stderr.contains(ADMIN) && !stderr.contains(KEK));
}

async fn start(dir: &Path, db: &str, bind: &str, secret: &str) -> (Child, String) {
    let mut child = daemon(dir, db)
        .env("ORCH_MASTER_SECRET", secret)
        .args(["--bind", bind, "--edition", "api"])
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(5), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .expect("ready receipt");
    let ready: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(ready["event"], "orch_daemon_listening");
    let url = ready["addr"].as_str().unwrap().to_string();
    assert!(url.starts_with("http://127.0.0.1:") && !url.ends_with(":0"));
    assert_eq!(ready["mcp"], format!("{url}/mcp"));
    (child, url)
}

#[tokio::test]
async fn readiness_requires_successful_bind_and_reports_assigned_port() {
    let dir = root("ready");
    let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    rejected(daemon(&dir, "failed.db").args(["--bind", &held.local_addr().unwrap().to_string()]))
        .await;
    assert!(!dir.join("failed.db").exists());
    let (mut child, url) = start(&dir, "ready.db", "127.0.0.1:0", KEK).await;
    assert!(reqwest::get(format!("{url}/v1/health"))
        .await
        .unwrap()
        .status()
        .is_success());
    child.kill().await.unwrap();
}

#[tokio::test]
async fn invalid_config_never_initializes_the_hub() {
    let dir = root("invalid");
    for args in [
        vec!["--edition", "ap1"],
        vec!["--db"],
        vec!["--bogus", "option"],
        vec!["--edition", "api", "--edition", "web"],
    ] {
        rejected(
            daemon(&dir, "invalid.db")
                .args(["--bind", "127.0.0.1:0"])
                .args(args),
        )
        .await;
    }
    for key in ["ORCH_ADMIN_TOKEN", "ORCH_MASTER_SECRET"] {
        rejected(
            daemon(&dir, "invalid.db")
                .args(["--bind", "127.0.0.1:0"])
                .env_remove(key),
        )
        .await;
    }
    assert!(!dir.join("invalid.db").exists());
}

#[tokio::test]
async fn different_databases_never_share_snapshots_or_accept_another_key_on_restart() {
    let dir = root("isolated");
    let (mut a, url_a) = start(&dir, "a.db", "127.0.0.1:0", KEK).await;
    let (mut b, url_b) = start(&dir, "b.db", "127.0.0.1:0", "another-bootstrap-fixture-key").await;
    rejected(daemon(&dir, "a.db").args(["--bind", "127.0.0.1:0"])).await;
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let url = |hub: &str| format!("{hub}/v1/snapshots/snapshots/project/latest.bundle.json");
    let get = |hub: &str| http.get(url(hub)).bearer_auth(ADMIN).send();
    let put =
        |hub: &str, data: &'static str| http.put(url(hub)).bearer_auth(ADMIN).body(data).send();
    put(&url_a, "a-data")
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(get(&url_b).await.unwrap().status(), 404);
    put(&url_b, "b-data")
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(get(&url_a).await.unwrap().text().await.unwrap(), "a-data");
    a.kill().await.unwrap();
    b.kill().await.unwrap();
    rejected(
        daemon(&dir, "a.db")
            .args(["--bind", "127.0.0.1:0"])
            .env("ORCH_MASTER_SECRET", "another-bootstrap-fixture-key"),
    )
    .await;
    let (mut a, restarted) = start(&dir, "a.db", "127.0.0.1:0", KEK).await;
    assert_eq!(
        get(&restarted).await.unwrap().text().await.unwrap(),
        "a-data"
    );
    a.kill().await.unwrap();
}

#[tokio::test]
async fn abrupt_exit_recovers_in_flight_work_before_reporting_ready() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::{connect_async, tungstenite::Message};
    let dir = root("crash");
    let (mut child, base) = start(&dir, "hub.db", "127.0.0.1:0", KEK).await;
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let code: CreatePairingCodeResponse = http
        .post(format!("{base}/v1/pairing/codes"))
        .bearer_auth(ADMIN)
        .json(&json!({"label":"crash","ttl_secs":300}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut profile = make_profile(
        "crash-fixture",
        OsFamily::Linux,
        "",
        "127.0.0.1",
        None,
        vec![],
    );
    profile.metrics.max_concurrency = 2;
    let pair = pair_node_with_hub(&base, &code.pairing_code, profile.clone())
        .await
        .unwrap();
    let (mut socket, _) = connect_async(format!("{}/v1/nodes/ws", base.replacen("http", "ws", 1)))
        .await
        .unwrap();
    let auth = NodeToHubFrame::Authenticate {
        attempt_version: TASK_ATTEMPT_VERSION,
        node_id: profile.node_id.clone(),
        node_token: pair.node_token,
        profile: Box::new(profile),
    };
    socket
        .send(Message::Text(serde_json::to_string(&auth).unwrap()))
        .await
        .unwrap();
    let decode =
        |msg: Message| serde_json::from_str::<HubToNodeFrame>(msg.to_text().unwrap()).unwrap();
    let next = async |socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >| {
        decode(
            timeout(Duration::from_secs(3), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
        )
    };
    assert!(matches!(
        next(&mut socket).await,
        HubToNodeFrame::Welcome { .. }
    ));
    let mut ids = Vec::new();
    for retry in [false, true] {
        let rec: TaskRecord = http
            .post(format!("{base}/v1/tasks"))
            .bearer_auth(ADMIN)
            .json(
                &json!({"title":"abrupt-exit","max_retries":1,"retry_on_disconnect":retry,
                "payload":{"kind":"build_test","command":"echo","args":[],"env":{}}}),
            )
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            matches!(next(&mut socket).await,HubToNodeFrame::DispatchTask{task,..} if task.task_id==rec.task_id)
        );
        ids.push(rec.task_id);
    }
    // Neither task is executed. Terminate only this test's daemon with the
    // socket still alive, so graceful disconnect cannot repair the rows.
    child.kill().await.unwrap();
    for _ in 0..2 {
        let (mut fresh, url) = start(&dir, "hub.db", "127.0.0.1:0", KEK).await;
        let health: serde_json::Value = http
            .get(format!("{url}/v1/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["nodes_online"], 0);
        for (i, id) in ids.iter().enumerate() {
            let t: TaskRecord = http
                .get(format!("{url}/v1/tasks/{id}"))
                .bearer_auth(ADMIN)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if i == 0 {
                assert_eq!((t.state, t.retry_count), (TaskState::Failed, 0));
                assert!(t.summary.unwrap().contains("outcome unknown"));
            } else {
                assert_eq!((t.state, t.retry_count), (TaskState::Queued, 1));
            }
        }
        fresh.kill().await.unwrap();
    }
}

#[tokio::test]
async fn inspect_db_runs_strictly_read_only_on_legacy_and_bound_databases() {
    use orch_engine::HubStorage;
    let dir = root("inspect");
    let legacy_path = dir.join("legacy.db");
    // Open via SqliteHubStorage::open (legacy unbound layout, no .orch.lock or orch_native_binding).
    let legacy = orch_daemon::store::SqliteHubStorage::open(
        &legacy_path,
        orch_daemon::store::HealthMetrics::default(),
        tokio::sync::broadcast::channel(1).0,
    )
    .unwrap();
    let vault = orch_vault::EnvelopeVault::from_master_secret(KEK).unwrap();
    let sealed = vault
        .seal_account(
            "acc-1",
            "Primary",
            AccountProvider::Cloudflare,
            vec!["snapshot:read".into()],
            "private-account-secret",
            10,
            None,
            1,
            1000,
            [1; 32],
            [2; 12],
            [3; 12],
        )
        .unwrap();
    legacy
        .write_account(&sealed, 1000, true)
        .expect("write legacy account");
    drop(legacy);

    // Wrong master secret fails closed without creating .orch.lock or echo.
    rejected(
        daemon(&dir, "unused.db")
            .env_remove("ORCH_ADMIN_TOKEN")
            .env("ORCH_MASTER_SECRET", "wrong-private-master-secret")
            .args(["--inspect-db", legacy_path.to_str().unwrap()]),
    )
    .await;
    assert!(!dir.join("legacy.db.orch.lock").exists());

    // Valid read-only inspection classifies legacy_unbound and never mutates the DB into bound!
    let out = daemon(&dir, "unused.db")
        .env_remove("ORCH_ADMIN_TOKEN")
        .args(["--inspect-db", legacy_path.to_str().unwrap()])
        .output()
        .await
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert!(!dir.join("legacy.db.orch.lock").exists());
    let parsed: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(parsed["event"], "orch_db_inspected");
    assert_eq!(parsed["receipt"]["binding_state"], "legacy_unbound");
    assert_eq!(parsed["receipt"]["accounts_total"], 1);
    assert!(!String::from_utf8_lossy(&out.stdout).contains("private-account-secret"));

    // While a bound Hub is actively running, --inspect-db refuses to read concurrently.
    let bound_path = dir.join("bound.db");
    let (mut running, _) = start(&dir, bound_path.to_str().unwrap(), "127.0.0.1:0", KEK).await;
    rejected(
        daemon(&dir, "unused.db")
            .env_remove("ORCH_ADMIN_TOKEN")
            .args(["--inspect-db", bound_path.to_str().unwrap()]),
    )
    .await;
    running.kill().await.unwrap();
    let _ = running.wait().await;

    // Once stopped, --inspect-db verifies the bound Hub ID and sibling snapshot directory.
    let bound_out = daemon(&dir, "unused.db")
        .env_remove("ORCH_ADMIN_TOKEN")
        .args(["--inspect-db", bound_path.to_str().unwrap()])
        .output()
        .await
        .unwrap();
    assert!(bound_out.status.success(), "{bound_out:?}");
    let bound_json: serde_json::Value = serde_json::from_slice(&bound_out.stdout).unwrap();
    assert_eq!(bound_json["receipt"]["binding_state"], "bound");
    assert_eq!(bound_json["receipt"]["snapshot_dir_present"], true);
    let hub_id = bound_json["receipt"]["hub_id"].as_str().unwrap();

    let verified_out = daemon(&dir, "unused.db")
        .env_remove("ORCH_ADMIN_TOKEN")
        .args([
            "--expect-hub",
            hub_id,
            "--inspect-db",
            bound_path.to_str().unwrap(),
        ])
        .output()
        .await
        .unwrap();
    assert!(verified_out.status.success());
}
