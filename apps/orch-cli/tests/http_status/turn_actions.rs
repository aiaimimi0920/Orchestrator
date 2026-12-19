use super::*;

#[test]
fn turn_action_validates_explicit_expected_and_verifies_positive_receipts() {
    let expected = json!({
        "task_id": "task_1",
        "created_at_ms": 1700,
        "state": "failed",
        "attempt": { "turn_count": 0, "retry_count": 0 },
        "assigned_node_id": "node-a",
        "session_id": null,
        "pending_question": null
    });
    let exp_str = expected.to_string();

    // Local mismatch between --expected.task_id and CLI <task_id> fails before connecting.
    let bad = cli(
        &["review", "--expected", &exp_str, "task_other"],
        "http://127.0.0.1:0",
    )
    .output()
    .unwrap();
    assert!(!bad.status.success() && bad.stdout.is_empty());

    // Unsafe route segments fail locally.
    let unsafe_id = cli(&["release", "../bad"], "http://127.0.0.1:0")
        .output()
        .unwrap();
    assert!(!unsafe_id.status.success() && unsafe_id.stdout.is_empty());

    // Valid REST conditional review succeeds only when reviewed == Some(true) and task_id/created_at_ms match.
    let good_receipt = json!({
        "action": "review",
        "target": expected,
        "reviewed": true
    })
    .to_string();
    let (out, req) = exchange(
        &["review", "--expected", &exp_str, "task_1"],
        |_, _| {},
        "",
        |conn| respond(conn, "200 OK", &good_receipt),
    );
    assert_eq!(req.route, "POST /v1/tasks/task_1/turn-action");
    assert_eq!(req.body["action"]["kind"], "review");
    assert_eq!(req.body["action"]["reviewed"], true);
    assert!(out.status.success(), "{out:?}");

    // Mismatched reviewed boolean or 409 Conflict fails closed without printing to stdout.
    let wrong_flag = json!({
        "action": "review",
        "target": expected,
        "reviewed": false
    })
    .to_string();
    let (out_bad, _) = exchange(
        &["review", "--expected", &exp_str, "task_1"],
        |_, _| {},
        "",
        |conn| respond(conn, "200 OK", &wrong_flag),
    );
    assert!(!out_bad.status.success() && out_bad.stdout.is_empty());

    let (out_conflict, _) = exchange(
        &["review", "--expected", &exp_str, "task_1"],
        |_, _| {},
        "",
        |conn| {
            respond(
                conn,
                "409 Conflict",
                r#"{"error":"task changed; refresh before acting"}"#,
            )
        },
    );
    assert!(!out_conflict.status.success() && out_conflict.stdout.is_empty());

    // Scoped MCP token routes through tasks_turn_action and verifies release receipt.
    let res_expected = json!({
        "task_id": "task_res",
        "created_at_ms": 2500,
        "state": "succeeded",
        "attempt": { "turn_count": 1, "retry_count": 0 },
        "assigned_node_id": "node-win",
        "session_id": "hc1:0123456789abcdef0123456789abcdef",
        "pending_question": null
    });
    let mut released_target = res_expected.clone();
    released_target["resident_release"] = json!("requested");
    let mcp_receipt = tool_reply(&json!({
        "action": "release",
        "target": released_target
    }));
    let (out_mcp, req_mcp) = exchange(
        &[
            "release",
            "--expected",
            &res_expected.to_string(),
            "task_res",
        ],
        |cmd, _| {
            cmd.env("ORCH_MCP_TOKEN", "orch_mcp_client2_fixture");
        },
        "",
        |conn| respond(conn, "200 OK", &mcp_receipt),
    );
    assert_eq!(req_mcp.route, "POST /mcp");
    assert_eq!(req_mcp.body["params"]["name"], "tasks_turn_action");
    assert_eq!(
        req_mcp.body["params"]["arguments"]["action"]["kind"],
        "release"
    );
    assert!(out_mcp.status.success(), "{out_mcp:?}");
}
