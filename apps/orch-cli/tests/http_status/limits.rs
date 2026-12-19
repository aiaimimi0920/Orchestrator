use super::*;

#[test]
fn non_loopback_admin_and_mcp_endpoints_require_tls() {
    for (hub, mcp) in [
        ("http://hub.invalid", None),
        ("http://127.0.0.1:1", Some("http://other.invalid/mcp")),
    ] {
        let mut cmd = cli(&["nodes"], hub);
        if let Some(url) = mcp {
            cmd.env("ORCH_MCP_URL", url)
                .env("ORCH_MCP_TOKEN", "fixture-secret");
        } else {
            cmd.env_remove("ORCH_MCP_TOKEN")
                .env("ORCH_ADMIN_TOKEN", "fixture-secret");
        }
        let out = cmd.output().unwrap();
        let err = String::from_utf8(out.stderr).unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(err.contains("HTTPS required") && !err.contains("fixture-secret"));
    }
}

#[test]
fn stdio_drains_an_oversized_request_and_accepts_the_next_exact_limit_line() {
    let max = 2 * 1024 * 1024;
    let ping = r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#;
    let wrong = ping.replace(":2", ":1");
    let input = format!(
        "{}{}\r\n{}{}\r\n",
        " ".repeat(max + 1),
        wrong,
        " ".repeat(max - ping.len()),
        ping
    );
    let expected = json!({"jsonrpc":"2.0","id":2,"result":{"ok":true}});
    let (out, req) = exchange(
        &["mcp-stdio"],
        |_, _| {},
        &input,
        |conn| respond(conn, "200 OK", &expected.to_string()),
    );
    assert!(out.status.success());
    assert_eq!(req.body["id"], 2);
    let lines: Vec<Value> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["error"]["code"], -32600);
    assert_eq!(lines[0]["id"], Value::Null);
    assert_eq!(lines[1], expected);
}

#[test]
fn oversized_header_is_rejected_before_reading_rest_or_mcp_body() {
    for mode in ["nodes", "mcp-stdio"] {
        let input = if mode == "nodes" {
            ""
        } else {
            r#"{"jsonrpc":"2.0","id":42,"method":"ping"}"#
        };
        let (out, _) = exchange(
            &[mode],
            |_, _| {},
            input,
            |conn| {
                conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 33554433\r\n\r\n")
                    .unwrap();
                conn.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut byte = [0u8; 1];
                match conn.read(&mut byte) {
                    Ok(0) => {}
                    Err(err)
                        if matches!(
                            err.kind(),
                            std::io::ErrorKind::ConnectionReset
                                | std::io::ErrorKind::ConnectionAborted
                        ) => {}
                    other => panic!("CLI did not close after the oversized header: {other:?}"),
                }
            },
        );
        if mode == "nodes" {
            assert!(!out.status.success());
            assert!(String::from_utf8_lossy(&out.stderr).contains("exceeds 32 MiB"));
        } else {
            let result: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(result["id"], 42);
            assert_eq!(result["error"]["code"], -32000);
        }
    }
}

#[test]
fn chunked_response_is_limited_without_content_length() {
    let (out, _) = exchange(
        &["nodes"],
        |_, _| {},
        "",
        |conn| {
            conn.set_write_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            conn.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                .unwrap();
            let padding = vec![b' '; 64 * 1024];
            for _ in 0..512 {
                conn.write_all(b"10000\r\n").unwrap();
                conn.write_all(&padding).unwrap();
                conn.write_all(b"\r\n").unwrap();
            }
            conn.write_all(b"1\r\n0\r\n0\r\n\r\n").unwrap();
        },
    );
    assert!(!out.status.success() && out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("exceeds 32 MiB"));
}
