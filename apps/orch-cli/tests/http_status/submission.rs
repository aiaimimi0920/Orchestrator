use super::*;

pub(super) const KEY: &str = "0123456789abcdef0123456789abcdef";
pub(super) const TASK: &str = "task_s00000000000000000000000000000001";

#[test]
fn accepted_but_failed_submission_preserves_the_receipt_and_fails_the_process() {
    for (args, via_mcp) in [
        (&["dispatch-cmd", "demo", "cargo", "test"][..], false),
        (&["spawn", "--", "echo", "hello"][..], true),
        (&["reply", "t", "next"][..], true),
        (&["approve", "t"][..], false),
    ] {
        let keyed = matches!(args[0], "dispatch-cmd" | "spawn");
        let receipt = json!({"task_id":if keyed {TASK} else {"t"},"state":"failed"});
        let envelope = if keyed {
            json!({"key":KEY,"created":true,"task":receipt})
        } else {
            receipt.clone()
        };
        let body = if via_mcp {
            tool_reply(&envelope)
        } else {
            envelope.to_string()
        };
        let prefix: Vec<_> = ["--submission-key", KEY]
            .iter()
            .chain(args)
            .copied()
            .collect();
        let (out, req) = exchange(
            if keyed { &prefix } else { args },
            |_, _| {},
            "",
            |conn| respond(conn, "200 OK", &body),
        );
        if args[0] == "dispatch-cmd" {
            assert_eq!(req.route, "POST /v1/task-submissions");
            assert_eq!(req.body["task"]["max_retries"], 0);
            assert_eq!(req.body["task"]["retry_on_disconnect"], false);
        }
        assert!(!out.status.success(), "{args:?}");
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap(),
            receipt
        );
        assert!(String::from_utf8_lossy(&out.stderr).contains("before retrying"));
    }
}

#[test]
fn lost_response_keeps_original_key_and_lookup_never_resubmits() {
    let (out, req) = exchange(
        &[
            "dispatch-cmd",
            "demo",
            "echo",
            "--submission-key",
            "private-input",
        ],
        |_, _| {},
        "",
        |_| {},
    );
    assert!(!out.status.success() && out.stdout.is_empty());
    let key = req.body["key"].as_str().unwrap();
    assert!(orch_protocol::valid_submission_key(key));
    assert_eq!(
        req.body["task"]["payload"]["args"],
        json!(["--submission-key", "private-input"])
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains(&format!("submission-lookup task {key}")));
    assert!(!stderr.contains("private-input"));
    let task = json!({"task_id":TASK,"state":"failed"});
    let result = json!({"key":key,"created":false,"task":task});
    for (status, body, ok) in [
        ("200 OK", result.clone(), true),
        (
            "200 OK",
            json!({"key":key,"created":true,"task":task}),
            false,
        ),
        (
            "200 OK",
            json!({"key":KEY,"created":false,"task":task}),
            false,
        ),
        (
            "200 OK",
            json!({"key":key,"created":false,"task":{"task_id":"bad","state":"queued"}}),
            false,
        ),
        ("404 Not Found", result, false),
    ] {
        let (out, req) = exchange(
            &["submission-lookup", "task", key],
            |_, _| {},
            "",
            |c| respond(c, status, &body.to_string()),
        );
        assert_eq!(out.status.success(), ok);
        assert_eq!(req.route, "POST /v1/task-submissions");
        assert_eq!(req.body, json!({"action":"lookup","key":key}));
        if ok {
            assert_eq!(serde_json::from_slice::<Value>(&out.stdout).unwrap(), task)
        } else {
            assert!(out.stdout.is_empty());
        }
    }
}

#[test]
fn independent_spawn_preserves_arguments_and_workflow_lookup_needs_no_file() {
    let setup = |cmd: &mut Command, origin: &str| {
        cmd.env("ORCH_MCP_URL", format!("{origin}/independent"))
            .env("ORCH_TASK_ID", "parent")
            .env("ORCH_ADMIN_TOKEN", "not-selected");
    };
    let body =
        tool_reply(&json!({"key":KEY,"created":false,"task":{"task_id":TASK,"state":"running"}}));
    let (out, req) = exchange(
        &[
            "--submission-key",
            KEY,
            "spawn",
            "--",
            "echo",
            "--submission-key",
            "x",
        ],
        setup,
        "",
        |c| respond(c, "200 OK", &body),
    );
    assert!(out.status.success(), "{out:?}");
    assert_eq!(req.route, "POST /independent");
    assert_eq!(req.auth.as_deref(), Some("Bearer fixture"));
    assert_eq!(req.body["params"]["name"], "tasks_submit");
    let task = &req.body["params"]["arguments"]["task"];
    assert_eq!(task["parent_task_id"], "parent");
    assert_eq!(task["payload"]["args"], json!(["--submission-key", "x"]));
    let workflow = json!({"workflow_id":format!("wf_s{KEY}"),"tasks":[{"task_id":format!("task_w{KEY}"),"state":"cancelled"}]});
    let body = tool_reply(&json!({"key":KEY,"created":false,"workflow":workflow}));
    let (out, req) = exchange(&["submission-lookup", "workflow", KEY], setup, "", |c| {
        respond(c, "200 OK", &body)
    });
    assert_eq!(req.route, "POST /independent");
    assert_eq!(
        req.body["params"],
        json!({"name":"workflows_submit","arguments":{"action":"lookup","key":KEY}})
    );
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap(),
        workflow
    );
}

#[test]
fn mismatched_or_invalid_task_receipts_do_not_confirm_writes() {
    for (args, receipt) in [
        (
            &["approve", "t"][..],
            json!({"task_id":"other","state":"dispatched"}),
        ),
        (
            &["reject", "t"][..],
            json!({"task_id":"t","state":"queued"}),
        ),
        (
            &["reply", "t", "next"][..],
            json!({"task_id":"other","state":"queued"}),
        ),
        (
            &["dispatch-cmd", "demo", "echo"][..],
            json!({"task_id":"","state":"queued"}),
        ),
        (
            &["spawn", "--", "echo"][..],
            json!({"task_id":"t","state":"unknown"}),
        ),
    ] {
        let body = if matches!(args[0], "reply" | "spawn") {
            tool_reply(&receipt)
        } else {
            receipt.to_string()
        };
        let (out, _) = exchange(args, |_, _| {}, "", |conn| respond(conn, "200 OK", &body));
        assert!(!out.status.success() && out.stdout.is_empty(), "{args:?}");
    }
}
