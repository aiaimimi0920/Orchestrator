use super::*;

const KEY: &str = "0123456789abcdef0123456789abcdef";

fn rpc(name: &str, args: Value) -> JsonRpcRequest {
    JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(4)),
        method: "tools/call".into(),
        params: json!({"name":name,"arguments":args}),
    }
}

fn lookup() -> Value {
    json!({"action":"lookup","key":KEY})
}

fn submit() -> Value {
    json!({"action":"submit","key":KEY,"task":{"title":"sensitive","requires_approval":true,
        "payload":{"kind":"build_test","command":"noop","args":[],"env":{}}}})
}

fn error(response: JsonRpcResponse, status: u16) {
    let result = response.result.unwrap();
    assert_eq!(result["isError"], true);
    assert!(result["content"][0]["text"]
        .as_str()
        .unwrap()
        .starts_with(&format!("submission {status}:")));
}

#[test]
fn owner_client_and_duplicate_labels_do_not_share_submission_ids() {
    let e = setup_engine();
    let issue = |scopes| {
        e.create_mcp_share_token(CreateMcpShareTokenRequest {
            label: "same".into(),
            scopes,
            ttl_secs: 60,
        })
        .unwrap()
    };
    let a = issue(vec![TasksWrite]);
    let b = issue(vec![TasksWrite]);
    let read = issue(vec![TasksRead]);
    let task = |token: &str, args| {
        e.authenticate_mcp(token, "admin").unwrap()(rpc("tasks_submit", args)).unwrap()
    };
    assert_eq!(
        call(&e, &[Admin], "tasks_submit", submit())
            .error
            .unwrap()
            .code,
        -32003
    );
    assert_eq!(task(&read.mcp_token, lookup()).error.unwrap().code, -32003);
    let created = e
        .task_submission(serde_json::from_value(submit()).unwrap())
        .unwrap();
    let id = created.task.task_id;
    assert_eq!(receipt(task("admin", lookup()))["task"]["task_id"], id);
    let mut ids = vec![id];
    for token in [&a.mcp_token, &b.mcp_token] {
        error(task(token, lookup()), 404);
        let out = receipt(task(token, submit()));
        assert_eq!(out["key"], KEY);
        assert_eq!(out["created"], true);
        let id = out["task"]["task_id"].as_str().unwrap();
        assert_eq!(
            out["task"],
            json!({"task_id":id,"state":"awaiting_approval"})
        );
        assert!(!ids.iter().any(|other| other == id));
        ids.push(id.into());
        let replay = receipt(task(token, submit()));
        assert_eq!(replay["created"], false);
        assert_eq!(replay, receipt(task(token, lookup())));
        let mut changed = submit();
        changed["task"]["title"] = json!("changed");
        error(task(token, changed), 409);
    }
    let internal = e
        .storage
        .0
        .borrow()
        .submissions
        .keys()
        .find(|k| k.len() == 64)
        .unwrap()
        .clone();
    error(
        task("admin", json!({"action":"lookup","key":internal})),
        400,
    );
    let delayed = e.authenticate_mcp(&a.mcp_token, "admin").unwrap();
    assert!(e.revoke_mcp_client(&a.token_id).unwrap());
    assert_eq!(
        delayed(rpc("tasks_submit", lookup()))
            .unwrap()
            .error
            .unwrap()
            .code,
        -32003
    );
    assert_eq!(
        receipt(task(&b.mcp_token, lookup()))["task"]["task_id"],
        ids[2]
    );
    assert_eq!(e.list_tasks(10).unwrap().len(), 3);
}

#[test]
fn all_steps_checked_before_admission_and_write_only_lookup_hides_names() {
    let hub = setup_engine();
    let token = hub
        .create_mcp_share_token(CreateMcpShareTokenRequest {
            label: "writer".into(),
            scopes: vec![TasksWrite],
            ttl_secs: 60,
        })
        .unwrap()
        .mcp_token;
    let invoke =
        |name, args| hub.authenticate_mcp(&token, "admin").unwrap()(rpc(name, args)).unwrap();
    let build = &submit()["task"];
    let mut leased = build.clone();
    leased["resource_leases"] = json!([{"provider":"generic_o_auth","scopes":["read"]}]);
    let dag = |task: &Value| {
        json!({"action":"submit","key":KEY,"workflow":{"workflow_name":"private",
        "steps":[{"step_key":"private-root","task":build},{"step_key":"second","after_steps":["private-root"],"task":task}]}})
    };
    for bad in [agent(), leased] {
        assert_eq!(
            invoke(
                "tasks_submit",
                json!({"action":"submit","key":KEY,"task":bad})
            )
            .error
            .unwrap()
            .code,
            -32003
        );
        assert_eq!(
            invoke("workflows_submit", dag(&bad)).error.unwrap().code,
            -32003
        );
    }
    assert!(hub.list_tasks(10).unwrap().is_empty());
    error(invoke("workflows_submit", lookup()), 404);
    let first = receipt(invoke("workflows_submit", dag(build)));
    let second = receipt(invoke("workflows_submit", lookup()));
    assert_eq!(first["created"], true);
    assert_eq!(second["created"], false);
    assert_eq!(second["workflow"]["tasks"], first["workflow"]["tasks"]);
    assert_eq!(
        second["workflow"]["workflow_id"],
        first["workflow"]["workflow_id"]
    );
    assert!(!second.to_string().contains("private"));
    let request = dag(build);
    let created = receipt(
        hub.authenticate_mcp("admin", "admin").unwrap()(rpc("workflows_submit", request)).unwrap(),
    );
    let owner = hub
        .workflow_submission(serde_json::from_value(lookup()).unwrap())
        .unwrap();
    assert_eq!(
        created["workflow"]["workflow_id"],
        owner.workflow.workflow_id
    );
    assert_ne!(
        second["workflow"]["workflow_id"],
        owner.workflow.workflow_id
    );
}

#[test]
fn reminted_agent_grant_recovers_only_the_same_live_attempt() {
    let hub = setup_engine();
    let mut parent = hub
        .dispatch_task(serde_json::from_value(agent()).unwrap())
        .unwrap();
    let token = resident::wire_token(&hub);
    let run = |token: &str, args| {
        hub.authenticate_mcp(token, "admin").unwrap()(rpc("tasks_submit", args)).unwrap()
    };
    let initial = receipt(run(&token, submit()));
    for attempt in 0..3 {
        let fresh = hub
            .vault
            .mint_agent_grant(&parent, "desk-hc", hub.clock.now_ms());
        if attempt == 0 {
            assert_ne!(fresh, token);
            assert_eq!(receipt(run(&fresh, lookup()))["task"], initial["task"]);
        } else {
            assert_eq!(run(&token, lookup()).error.unwrap().code, -32003);
            error(run(&fresh, lookup()), 404);
            assert_eq!(receipt(run(&fresh, submit()))["created"], true);
        }
        if attempt == 0 {
            parent.retry_count += 1;
        } else {
            parent.session.as_mut().unwrap().turn_count += 1;
        }
        hub.storage.upsert_task(&parent).unwrap();
    }
    let question = hub
        .vault
        .mint_resident_grant(&parent, "desk-hc", hub.clock.now_ms());
    assert_eq!(run(&question, lookup()).error.unwrap().code, -32003);
    assert_eq!(hub.signals.frames.borrow().len(), 1);
}
