use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, Command};
use tokio::time::{timeout, Duration};

const BINARY: &str = env!("CARGO_BIN_EXE_orch-node");
const WAIT: Duration = Duration::from_secs(8);

fn node() -> String {
    format!("orch-loom-{}", "a7".repeat(32))
}

fn command() -> Command {
    let mut command = Command::new(BINARY);
    command
        .kill_on_drop(true)
        .env("ORCH_HUB_URL", "not-a-hub")
        .env("ORCH_NODE_TOKEN", "private-sentinel")
        .env("ORCH_NODE_ID", "unrelated")
        .env("LOOM_DAEMON_URL", "not-an-endpoint")
        .env("BEAVER_API_URL", "not-an-endpoint");
    command
}

fn managed() -> Command {
    let mut cmd = command();
    cmd.args(["--otter-managed", "--node-id", &node(), "--projects-root"])
        .arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests"))
        .arg("--scratch-dir")
        .arg(std::env::temp_dir().join("orch-otter-unused"));
    cmd
}

#[tokio::test]
async fn isolated_probes_and_closed_option_set() {
    for mode in ["loom", "otter"] {
        let out = command()
            .arg(format!("--{mode}-probe"))
            .output()
            .await
            .unwrap();
        assert!(out.status.success() && out.stderr.is_empty());
        assert_eq!(
            String::from_utf8(out.stdout).unwrap(),
            format!(
                "orch.{mode}-node.v1 {}-{}\n",
                std::env::consts::OS,
                std::env::consts::ARCH
            )
        );
    }
    for option in [
        "--hub",
        "--state-file",
        "--token",
        "--pair-code",
        "--node-id",
        "--apps-dir",
        "--lan-git-source",
    ] {
        let out = timeout(WAIT, managed().args([option, "private-sentinel"]).output())
            .await
            .unwrap()
            .unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&out.stderr).contains("private-sentinel"));
    }
    let out = command()
        .args(["--otter-managed", "--node-id", "orch-loom-invalid"])
        .output()
        .await
        .unwrap();
    assert!(!out.status.success() && String::from_utf8_lossy(&out.stderr).contains("node ID"));
}

struct Pipe {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
    workspace: String,
}

impl Pipe {
    async fn start() -> Self {
        let mut child = managed()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut pipe = Self {
            child,
            lines,
            workspace: String::new(),
        };
        let auth = pipe.read().await;
        assert_eq!(auth["type"], "authenticate");
        assert_eq!(auth["attempt_version"], orch_protocol::TASK_ATTEMPT_VERSION);
        assert_eq!(auth["node_token"], "");
        assert_eq!(auth["node_id"], node());
        let profile = &auth["profile"];
        assert_eq!(profile["node_id"], node());
        assert_eq!(profile["metrics"]["max_concurrency"], 1);
        for key in ["apps", "agents"] {
            assert_eq!(profile[key], json!([]));
        }
        assert_eq!(profile["lan"]["local_ips"], json!([]));
        for tag in [
            "loom-managed-v1",
            "loom-otter-v1",
            "loom-output-v1",
            "loom-bundle-v1",
        ] {
            assert!(profile["tags"].as_array().unwrap().contains(&json!(tag)));
        }
        let workspaces = profile["workspaces"].as_array().unwrap();
        pipe.workspace = workspaces
            .iter()
            .find(|w| w["project_id"] == "otter")
            .unwrap()["root_path"]
            .as_str()
            .unwrap()
            .into();
        pipe
    }

    async fn read(&mut self) -> Value {
        let line = timeout(WAIT, self.lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(line.len() <= 1024 * 1024 && !line.contains("private-sentinel"));
        let frame: Value = serde_json::from_str(&line).unwrap();
        if !matches!(
            frame["event"].as_str(),
            Some("node_connected" | "node_drain" | "node_start_failed")
        ) {
            serde_json::from_str::<orch_protocol::NodeToHubFrame>(&line).unwrap();
        }
        frame
    }

    async fn write(&mut self, line: &str) {
        let input = self.child.stdin.as_mut().unwrap();
        input.write_all(line.as_bytes()).await.unwrap();
        input.write_all(b"\n").await.unwrap();
        input.flush().await.unwrap();
    }

    async fn connected() -> Self {
        let mut pipe = Self::start().await;
        pipe.write(&json!({"type":"welcome","server_time_ms":1,"node_id":node()}).to_string())
            .await;
        assert_eq!(
            pipe.read().await,
            json!({"event":"node_connected","node_id":node(),"drain":1,"herdr":false})
        );
        let heartbeat = pipe.read().await;
        assert_eq!(heartbeat["type"], "heartbeat");
        assert_eq!(heartbeat["node_id"], node());
        pipe
    }

    async fn eof(mut self) {
        drop(self.child.stdin.take());
        let result = timeout(WAIT, self.child.wait()).await.unwrap().unwrap();
        assert!(result.success(), "{result}");
    }

    fn dispatch(&self, id: &str, script: &str) -> Value {
        json!({"type":"dispatch_task","task":{
            "task_id":id,"created_at_ms":1,"updated_at_ms":1,"state":"dispatched",
            "assigned_node_id":node(),"granted_leases":[],
            "sync_plan":{"strategy":"local_closed_loop","workspace_path":self.workspace},
            "req":{"title":"local","project_id":"otter","pinned_node_id":node(),"requires_approval":true,
                "timeout_secs":20,"payload":{"kind":"build_test","command":"node","args":["-e",script],"env":{}}}
        }})
    }
}

#[tokio::test]
async fn mismatched_welcome_early_commands_or_invalid_lines_never_start_or_reconnect() {
    for line in [
        r#"{"type":"welcome","node_id":"other","server_time_ms":1}"#,
        r#"{"type":"ping","ts_ms":7}"#,
        "U",
        "invalid",
    ] {
        let mut pipe = Pipe::start().await;
        pipe.write(line).await;
        // Retain stdin to catch an accidental reconnect or non-cancellable runtime read.
        let _input = pipe.child.stdin.take().unwrap();
        let status = timeout(WAIT, pipe.child.wait()).await.unwrap().unwrap();
        assert!(!status.success());
        assert!(pipe.lines.next_line().await.unwrap().is_none());
    }
}

#[tokio::test]
async fn one_session_supports_control_and_hub_confirmed_drain() {
    let mut pipe = Pipe::connected().await;
    pipe.write(r#"{"type":"ping","ts_ms":90}"#).await;
    assert_eq!(pipe.read().await, json!({"type":"pong","ts_ms":90}));
    for idle in [false, true] {
        pipe.write("U").await;
        assert_eq!(pipe.read().await, json!({"type":"loom_drain"}));
        pipe.write(&json!({"type":"loom_drain_ack","idle":idle}).to_string())
            .await;
        assert_eq!(pipe.read().await, json!({"event":"node_drain","idle":idle}));
    }
    pipe.eof().await;
}

#[tokio::test]
async fn only_approved_local_builds_run_and_owner_loss_stops_active_work() {
    let mut pipe = Pipe::connected().await;
    for (id, pointer, changed) in [
        ("unchecked", "/task/req/requires_approval", json!(false)),
        ("rerouted", "/task/assigned_node_id", json!("other")),
        (
            "foreign",
            "/task/sync_plan/workspace_path",
            json!("elsewhere"),
        ),
        (
            "remote",
            "/task/sync_plan",
            json!({"strategy":"stateless_scratch"}),
        ),
    ] {
        let mut task = pipe.dispatch(id, "process.exit(0)");
        *task.pointer_mut(pointer).unwrap() = changed;
        pipe.write(&task.to_string()).await;
        assert_eq!(pipe.read().await["state"], "running");
        assert_eq!(pipe.read().await["state"], "failed");
    }
    let task = pipe.dispatch("active", "if(process.env.ORCH_NODE_TOKEN || process.env.ORCH_HUB_URL)process.exit(9);console.log('started');setInterval(()=>{},1000)");
    pipe.write(&task.to_string()).await;
    assert_eq!(pipe.read().await["state"], "running");
    loop {
        let batch = pipe.read().await;
        assert_eq!(batch["type"], "task_log_batch");
        if batch["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["message"] == "started")
        {
            break;
        }
    }
    pipe.write("U").await;
    assert_eq!(
        pipe.read().await,
        json!({"event":"node_drain","idle":false})
    );
    pipe.eof().await;
}
