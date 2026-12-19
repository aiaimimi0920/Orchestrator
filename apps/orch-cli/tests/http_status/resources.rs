use super::*;

#[test]
fn opaque_node_id_is_one_encoded_segment_and_needs_a_positive_receipt() {
    let id = "测试 #?%";
    for (node, removed, success) in [(id, true, true), ("other", true, false), (id, false, false)] {
        let receipt = json!({"node_id":node,"removed":removed}).to_string();
        let (out, req) = exchange(
            &["node-remove", id],
            |_, _| {},
            "",
            |conn| respond(conn, "200 OK", &receipt),
        );
        assert_eq!(req.route, "DELETE /v1/nodes/%E6%B5%8B%E8%AF%95%20%23%3F%25");
        assert_eq!(out.status.success(), success);
        assert_eq!(out.stdout.is_empty(), !success);
    }
}

#[test]
fn unsafe_route_arguments_fail_locally_and_never_select_another_operation() {
    for (args, reason) in [
        (&["node-remove", "../accounts/other"][..], "invalid node id"),
        (&["node-remove", ".."], "invalid node id"),
        (
            &["mcp-token-revoke", "../accounts/other"],
            "invalid MCP token id",
        ),
        (
            &["mcp-token-create", "reader", "tasks_read,tasks_read"],
            "unique MCP scopes",
        ),
        (&["approve", "a/cancel?"], "invalid task id"),
        (&["reject", "%2e%2e"], "invalid task id"),
        (&["cancel", "a#wrong"], "invalid task id"),
        (
            &["snapshot-push", "../other", "unused"],
            "invalid snapshot project",
        ),
        (
            &["snapshot-pull", "sample%2Fother", "unused"],
            "invalid snapshot project",
        ),
        (&["cooldown", "a", "0"], "cooldown seconds"),
    ] {
        let out = cli(args, "http://127.0.0.1:0").output().unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(
            String::from_utf8_lossy(&out.stderr).contains(reason),
            "{args:?}"
        );
    }
}

#[test]
fn mcp_admin_commands_verify_metadata_and_never_echo_an_unexpected_secret() {
    let id = "mcp_0123456789abcdef0123456789abcdef";
    let row =
        json!({"token_id":id,"label":"reader","scopes":["tasks_read"],"expires_at_ms":123456});
    let mut private = row.clone();
    private["credential"] = json!("private-value");
    for (args, body) in [
        (&["mcp-token-list"][..], json!([private])),
        (&["mcp-token-list"], json!([row, row])),
        (&["mcp-token-create"], json!({"error":"private-value"})),
        (
            &["mcp-token-revoke", id],
            json!({"token_id":"other","revoked":true}),
        ),
        (
            &["mcp-token-revoke", id],
            json!({"token_id":id,"revoked":"true"}),
        ),
    ] {
        let (out, req) = exchange(
            args,
            |_, _| {},
            "",
            |c| respond(c, "200 OK", &body.to_string()),
        );
        if args[0] == "mcp-token-revoke" {
            assert_eq!(req.route, format!("DELETE /v1/mcp/tokens/{id}"));
        } else {
            assert_eq!(req.route, "GET /v1/mcp/tokens");
        }
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&out.stderr).contains("private-value"));
    }
}

#[test]
fn missing_account_generation_or_mismatched_mcp_cooldown_fails_closed() {
    for body in ["[]", r#"[{"account_id":"a"}]"#] {
        let (out, req) = exchange(
            &["account-remove", "a"],
            |_, _| {},
            "",
            |conn| respond(conn, "200 OK", body),
        );
        assert_eq!(req.route, "GET /v1/accounts");
        assert!(!out.status.success() && out.stdout.is_empty());
    }
    let (out, _) = exchange(
        &["cooldown", "a", "30"],
        |cmd, _| {
            cmd.env("ORCH_MCP_TOKEN", "orch_mcp_fixture");
        },
        "",
        |conn| {
            respond(
                conn,
                "200 OK",
                &tool_reply(&json!({"account_id":"wrong","cooldown_until_ms":123})),
            )
        },
    );
    assert!(!out.status.success() && out.stdout.is_empty());
}
