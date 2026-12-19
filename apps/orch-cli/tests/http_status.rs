use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

#[path = "http_status/limits.rs"]
mod limits;
#[path = "http_status/resources.rs"]
mod resources;
#[path = "http_status/submission.rs"]
mod submission;
#[path = "http_status/terminal.rs"]
mod terminal;
#[path = "http_status/turn_actions.rs"]
mod turn_actions;

struct Request {
    route: String,
    auth: Option<String>,
    body: Value,
}

fn request(conn: &mut TcpStream) -> Request {
    conn.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut reader = BufReader::new(conn);
    let mut first = String::new();
    reader.read_line(&mut first).unwrap();
    let mut len = 0;
    let mut auth = None;
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        let (key, val) = line.trim().split_once(':').unwrap();
        match key.to_ascii_lowercase().as_str() {
            "content-length" => len = val.trim().parse().unwrap(),
            "authorization" => auth = Some(val.trim().to_owned()),
            _ => {}
        }
    }
    let mut data = vec![0; len];
    reader.read_exact(&mut data).unwrap();
    Request {
        route: first.trim_end().strip_suffix(" HTTP/1.1").unwrap().into(),
        auth,
        body: if data.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&data).unwrap()
        },
    }
}

fn cli(args: &[&str], hub: &str) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_orch-cli"));
    cmd.args(args)
        .env_remove("ORCH_MCP_URL")
        .env_remove("ORCH_MCP_TOKEN")
        .env_remove("ORCH_ADMIN_TOKEN")
        .env("ORCH_HUB_URL", hub)
        .env("NO_PROXY", "127.0.0.1")
        .env("ORCH_MCP_TOKEN", "fixture");
    cmd
}

#[test]
fn mutating_command_requires_an_explicit_credential() {
    let result = cli(&["pair-create"], "http://127.0.0.1:0")
        .env_remove("ORCH_MCP_TOKEN")
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("ORCH_ADMIN_TOKEN"));
}

fn exchange(
    args: &[&str],
    configure: impl FnOnce(&mut Command, &str),
    stdin: &str,
    reply: impl FnOnce(&mut TcpStream),
) -> (Output, Request) {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let mut cmd = cli(args, &origin);
    configure(&mut cmd, &origin);
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    server.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut conn = loop {
        match server.accept() {
            Ok((conn, _)) => break conn,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    Instant::now() < deadline && child.try_wait().unwrap().is_none(),
                    "CLI did not connect"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(e) => panic!("{e}"),
        }
    };
    conn.set_nonblocking(false).unwrap();
    let req = request(&mut conn);
    reply(&mut conn);
    drop(conn);
    drop(server);
    (child.wait_with_output().unwrap(), req)
}

fn respond(conn: &mut TcpStream, status: &str, body: &str) {
    write!(
        conn,
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
}

fn tool_reply(value: &Value) -> String {
    json!({"jsonrpc":"2.0","id":1,"result":{"isError":false,"content":[{"type":"text","text":value.to_string()}]}}).to_string()
}

fn run(args: &[&str], status: &'static str, body: &'static str) -> std::process::Output {
    let (output, req) = exchange(args, |_, _| {}, "", |conn| respond(conn, status, body));
    assert_eq!(req.auth.as_deref(), Some("Bearer fixture"));
    assert!(req.route.contains(" /v1/"));
    output
}

#[test]
fn rest_status_controls_process_exit_even_if_body_is_valid_json() {
    for (status, success) in [("200 OK", true), ("401 Unauthorized", false)] {
        let output = run(&["nodes"], status, "{}");
        assert_eq!(output.status.success(), success);
        if !success {
            assert!(output.stdout.is_empty());
            assert!(String::from_utf8_lossy(&output.stderr).contains("401"));
        }
    }
}

#[test]
fn cancel_requires_a_positive_receipt_for_the_requested_task() {
    for (body, success) in [
        (r#"{"task_id":"task_1","cancelled":true}"#, true),
        (r#"{"task_id":"task_1","cancelled":false}"#, false),
        (r#"{"task_id":"task_1","cancelled":"true"}"#, false),
        (r#"{"task_id":"task_2","cancelled":true}"#, false),
        ("{}", false),
    ] {
        let output = run(&["cancel", "task_1"], "200 OK", body);
        assert_eq!(output.status.success(), success, "{body}");
        assert_eq!(output.stdout.is_empty(), !success);
    }
}

#[test]
fn scoped_token_uses_workspace_mcp_for_operator_commands() {
    let workspace = format!("/w/{}", "a".repeat(64));
    let cases: &[(&[&str], &str, Value)] = &[
        (&["nodes"], "nodes_list", json!({})),
        (&["tasks"], "tasks_list", json!({"limit":50})),
        (
            &["approve", "t"],
            "tasks_approve",
            json!({"task_id":"t","approved":true}),
        ),
        (
            &["reject", "t", "拒绝"],
            "tasks_approve",
            json!({"task_id":"t","approved":false,"reason":"拒绝"}),
        ),
        (&["cancel", "t"], "tasks_cancel", json!({"task_id":"t"})),
        (
            &[
                "--submission-key",
                submission::KEY,
                "dispatch-cmd",
                "demo",
                "cargo",
                "test",
            ],
            "tasks_submit",
            json!({"project_id":"demo","payload":{"kind":"build_test","command":"cargo","args":["test"],"env":{}}}),
        ),
        (
            &["cooldown", "a", "35"],
            "accounts_report_cooldown",
            json!({"account_id":"a","cooldown_secs":35}),
        ),
    ];
    for (args, tool, expected) in cases {
        let receipt = if args[0] == "cooldown" {
            json!({"account_id":"a","cooldown_until_ms":123})
        } else {
            json!({"task_id":"t","cancelled":true,"state":if args[0]=="reject" {"cancelled"} else {"queued"}})
        };
        let mut receipt = receipt;
        if *tool == "tasks_submit" {
            receipt["task_id"] = json!(submission::TASK);
        }
        let envelope = if *tool == "tasks_submit" {
            json!({"key":submission::KEY,"created":true,"task":receipt})
        } else {
            receipt.clone()
        };
        let (out, req) = exchange(
            args,
            |cmd, origin| {
                cmd.env("ORCH_HUB_URL", format!("{origin}{workspace}/"))
                    .env("ORCH_MCP_TOKEN", "orch_mcp_scoped")
                    .env("ORCH_ADMIN_TOKEN", "not-selected");
            },
            "",
            |conn| respond(conn, "200 OK", &tool_reply(&envelope)),
        );
        assert_eq!(req.route, format!("POST {workspace}/mcp"));
        assert_eq!(req.auth.as_deref(), Some("Bearer orch_mcp_scoped"));
        assert_eq!(req.body["method"], "tools/call");
        assert_eq!(req.body["params"]["name"], *tool);
        let args = &req.body["params"]["arguments"];
        let args = if *tool == "tasks_submit" {
            assert_eq!(args["key"], submission::KEY);
            assert_eq!(args["action"], "submit");
            &args["task"]
        } else {
            args
        };
        for (k, v) in expected.as_object().unwrap() {
            assert_eq!(&args[k], v);
        }
        assert!(out.status.success(), "{:?}", out);
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap(),
            receipt
        );
    }
}

#[test]
fn status_checks_public_health_without_credentials() {
    for hub in [false, true] {
        let (out, req) = exchange(
            &["status"],
            |cmd, origin| {
                let workspace = format!("{origin}/w/{}", "f".repeat(64));
                cmd.env_remove("ORCH_MCP_TOKEN");
                if hub {
                    cmd.env("ORCH_HUB_URL", workspace)
                        .env("ORCH_MCP_URL", "invalid");
                } else {
                    cmd.env_remove("ORCH_HUB_URL")
                        .env("ORCH_MCP_URL", format!("{workspace}/mcp/"));
                }
            },
            "",
            |conn| respond(conn, "200 OK", "{}"),
        );
        assert!(out.status.success());
        assert_eq!(req.route, "GET /v1/health");
        assert_eq!(req.auth, None);
    }
}

#[test]
fn admin_rest_commands_refuse_independent_mcp_credentials_before_connecting() {
    let a = TcpListener::bind("127.0.0.1:0").unwrap();
    let b = TcpListener::bind("127.0.0.1:0").unwrap();
    let hub = format!("http://{}", a.local_addr().unwrap());
    let mcp = format!("http://{}/mcp", b.local_addr().unwrap());
    for s in [&a, &b] {
        s.set_nonblocking(true).unwrap();
    }
    for args in [
        &["pair-create"][..],
        &["node-remove", "t"],
        &["account-remove", "a"],
        &["mcp-token-create"],
        &["mcp-token-list"],
        &["mcp-token-revoke", "mcp_11111111111111111111111111111111"],
        &["snapshot-pull", "p", "unused"],
    ] {
        let mut child = cli(args, &hub)
            .env("ORCH_MCP_URL", &mcp)
            .env("ORCH_MCP_TOKEN", "scoped-secret")
            .env("ORCH_ADMIN_TOKEN", "other-secret")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(4);
        while child.try_wait().unwrap().is_none() {
            if a.accept().is_ok() || b.accept().is_ok() || Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("unexpected connection or stall: {args:?}");
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
        let err = String::from_utf8(out.stderr).unwrap();
        assert!(err.contains("independent ORCH_MCP_URL") && !err.contains("secret"));
    }
}

#[test]
fn explicit_endpoint_checks_cancel_receipt_and_protocol() {
    for body in [
        tool_reply(&json!({"task_id":"wrong","cancelled":true})),
        tool_reply(&json!({"task_id":"t","cancelled":false})),
        tool_reply(&json!({"task_id":"t","cancelled":true})).replace("\"id\":1", "\"id\":9"),
        json!({"jsonrpc":"2.0","id":1,"error":{"code":-32003,"message":"missing scope"}})
            .to_string(),
    ] {
        let (out, req) = exchange(
            &["cancel", "t"],
            |cmd, origin| {
                cmd.env("ORCH_MCP_URL", format!("{origin}/explicit/mcp"));
            },
            "",
            |conn| respond(conn, "200 OK", &body),
        );
        assert_eq!(req.route, "POST /explicit/mcp");
        assert!(!out.status.success() && out.stdout.is_empty());
    }
}

#[test]
fn stdio_uses_correlated_single_line_errors_without_upstream_body() {
    for (status, body) in [
        ("401 Unauthorized", "private"),
        ("401 Unauthorized", r#"{"error":"private"}"#),
        ("202 Accepted", ""),
        (
            "200 OK",
            r#"{"jsonrpc":"2.0","id":"other","result":{"key":"private"}}"#,
        ),
        (
            "200 OK",
            r#"{"jsonrpc":"2.0","id":"req","error":"private"}"#,
        ),
    ] {
        let (out, _) = exchange(
            &["mcp-stdio"],
            |_, _| {},
            r#"{"jsonrpc":"2.0","id":"req","method":"ping"}"#,
            |conn| respond(conn, status, body),
        );
        assert!(out.status.success());
        let lines = String::from_utf8(out.stdout).unwrap();
        assert!(
            !lines.contains("private") && !String::from_utf8_lossy(&out.stderr).contains("private")
        );
        assert_eq!(lines.lines().count(), 1);
        let msg: Value = serde_json::from_str(&lines).unwrap();
        assert_eq!(msg["id"], "req");
        assert_eq!(msg["jsonrpc"], "2.0");
        assert!(msg["error"]["code"].is_i64());
        if status.starts_with("401") {
            assert!(msg["error"]["message"].as_str().unwrap().contains("401"));
        }
    }
}

#[test]
fn stdio_notifications_never_write_to_stdout_and_results_are_one_line() {
    let (out, _) = exchange(
        &["mcp-stdio"],
        |_, _| {},
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        |conn| respond(conn, "401 Unauthorized", "private"),
    );
    assert!(out.stdout.is_empty() && !String::from_utf8_lossy(&out.stderr).contains("private"));
    let expected = json!({"jsonrpc":"2.0","id":42,"result":{"ok":true}});
    let (out, _) = exchange(
        &["mcp-stdio"],
        |_, _| {},
        r#"{"jsonrpc":"2.0","id":42,"method":"ping"}"#,
        |conn| {
            respond(
                conn,
                "200 OK",
                &serde_json::to_string_pretty(&expected).unwrap(),
            )
        },
    );
    assert_eq!(out.stdout.iter().filter(|&&b| b == b'\n').count(), 1);
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap(),
        expected
    );
}

#[test]
fn wait_deadline_covers_stalled_headers_and_body() {
    for send_headers in [false, true] {
        let (out, _) = exchange(
            &["wait", "t", "--timeout", "1"],
            |_, _| {},
            "",
            |conn| {
                if send_headers {
                    conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 256\r\n\r\n{")
                        .unwrap();
                }
                conn.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut buf = [0; 1];
                let _ = conn.read(&mut buf);
            },
        );
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(
            String::from_utf8_lossy(&out.stderr).contains("timed out waiting for task"),
            "{out:?}"
        );
    }
}

#[test]
fn wait_rejects_unrelated_terminal_receipts() {
    let (out, _) = exchange(
        &["wait", "t", "--timeout", "1"],
        |_, _| {},
        "",
        |conn| {
            respond(
                conn,
                "200 OK",
                &tool_reply(&json!({"task":{"task_id":"other","state":"succeeded"},"events":[]})),
            );
        },
    );
    assert!(!out.status.success() && out.stdout.is_empty());
}

#[test]
fn terminal_ack_is_not_a_fresh_screen() {
    let (out, req) = exchange(
        &["terminal", "t"],
        |_, _| {},
        "",
        |conn| {
            respond(
                conn,
                "200 OK",
                &tool_reply(
                    &json!({"task_id":"t","session":{"last_screen":"old","last_screen_at_ms":88}}),
                ),
            );
        },
    );
    assert!(out.status.success());
    assert_eq!(req.body["params"]["name"], "tasks_terminal_read");
    let record: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(record["snapshot_pending"], true);
    assert!(record["session"].get("last_screen").is_none());
    assert_eq!(record["session"]["last_screen_at_ms"], 88);
}

#[test]
fn no_implicit_admin_for_an_independent_mcp_endpoint() {
    let out = cli(&["nodes"], "http://127.0.0.1:1")
        .env_remove("ORCH_MCP_TOKEN")
        .env("ORCH_MCP_URL", "http://127.0.0.1:2/mcp")
        .env("ORCH_ADMIN_TOKEN", "fixture-secret")
        .output()
        .unwrap();
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert!(!out.status.success() && out.stdout.is_empty());
    assert!(stderr.contains("set ORCH_MCP_TOKEN") && !stderr.contains("fixture-secret"));
}
