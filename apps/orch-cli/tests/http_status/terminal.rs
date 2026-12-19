use super::*;

#[test]
fn wait_follows_terminal_pages_and_prints_only_a_bounded_final_receipt() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.local_addr().unwrap());
    server.set_nonblocking(true).unwrap();
    let mut child = cli(&["wait", "t", "--timeout", "3"], &url)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    for (after, seq, more) in [(0, 13, true), (13, 72, false)] {
        let mut conn = loop {
            match server.accept() {
                Ok((conn, _)) => break conn,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        child.try_wait().unwrap().is_none() && Instant::now() < deadline,
                        "missing continuation"
                    );
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("{e}"),
            }
        };
        conn.set_nonblocking(false).unwrap();
        let req = request(&mut conn);
        assert_eq!(req.body["params"]["arguments"]["after_seq"], after);
        respond(
            &mut conn,
            "200 OK",
            &tool_reply(&json!({
                "task":{"task_id":"t","state":"succeeded"},"events":[{"task_id":"t","seq":seq}],
                "events_more":more,"next_after_seq":seq
            })),
        );
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["events_omitted_through_seq"], 13);
    assert_eq!(v["events"][0]["seq"], 72);
}

#[test]
fn wait_does_not_spin_on_a_non_advancing_cursor() {
    let (out, _) = exchange(
        &["wait", "t", "--timeout", "2"],
        |_, _| {},
        "",
        |conn| {
            respond(
                conn,
                "200 OK",
                &tool_reply(&json!({"task":{"task_id":"t","state":"succeeded"},
          "events":[],"events_more":true,"next_after_seq":0})),
            );
        },
    );
    assert!(!out.status.success() && out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("did not advance"));
}

fn wait_for_screen(scenario: &str) -> Output {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.local_addr().unwrap());
    server.set_nonblocking(true).unwrap();
    let mut child = cli(&["terminal", "t", "30", "--wait"], &url)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(7);
    let mut n = 0;
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("terminal wait exceeded deadline");
        }
        let (mut conn, _) = match server.accept() {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            Err(e) => panic!("{e}"),
        };
        conn.set_nonblocking(false).unwrap();
        let req = request(&mut conn);
        let params = &req.body["params"];
        assert_eq!(params["arguments"]["task_id"], "t");
        let mut task =
            json!({"task_id":"t","session":{"last_screen_at_ms":88,"last_screen":"old"}});
        if n == 0 {
            assert_eq!(params["name"], "tasks_terminal_read");
            assert_eq!(params["arguments"]["lines"], 30);
            respond(&mut conn, "200 OK", &tool_reply(&task));
        } else {
            assert_eq!(params["name"], "tasks_status");
            assert_eq!(params["arguments"]["after_seq"], u64::MAX);
            match scenario {
                "denied" => respond(&mut conn, "403 Forbidden", "private"),
                "stalled" => {
                    conn.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    let _ = conn.read(&mut [0]);
                }
                _ => {
                    if n > 1 {
                        task["session"]["last_screen_at_ms"] = json!(89);
                        task["session"]["last_screen"] =
                            json!(if n == 2 { " " } else { "current" });
                    }
                    respond(&mut conn, "200 OK", &tool_reply(&json!({"task":task})));
                }
            }
        }
        n += 1;
    }
    assert_eq!(n, if scenario == "new" { 4 } else { 2 });
    child.wait_with_output().unwrap()
}

#[test]
fn wait_skips_stale_and_blank_screens_until_new_output_arrives() {
    let out = wait_for_screen("new");
    assert!(out.status.success());
    let record: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(record["snapshot_pending"], false);
    assert_eq!(record["session"]["last_screen"], "current");
}

#[test]
fn wait_never_prints_a_cached_screen_on_read_denial_or_missing_receipt() {
    for (scenario, expected) in [("denied", "HTTP 403"), ("stalled", "before timeout")] {
        let out = wait_for_screen(scenario);
        assert!(!out.status.success() && out.stdout.is_empty());
        let err = String::from_utf8(out.stderr).unwrap();
        assert!(err.contains(expected) && !err.contains("private"), "{err}");
    }
}
