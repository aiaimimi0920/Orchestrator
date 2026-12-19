use super::*;
use orch_mcp::{handle_mcp_request, JsonRpcRequest, JsonRpcResponse};
use serde_json::Value;
use McpTokenScope::*;

mod submissions;

fn call(
    backend: &impl McpBackend,
    scopes: &[McpTokenScope],
    name: &str,
    args: Value,
) -> JsonRpcResponse {
    handle_mcp_request(
        backend,
        scopes,
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(1)),
            method: "tools/call".into(),
            params: json!({"name":name,"arguments":args}),
        },
    )
    .unwrap()
}

fn receipt(r: JsonRpcResponse) -> Value {
    let result = r.result.unwrap();
    assert_eq!(result["isError"], false);
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

fn agent() -> Value {
    json!({"title":"private task","pinned_node_id":"desk-hc",
        "payload":{"kind":"agent_dispatch","agent":"codex","prompt":"confidential prompt"}})
}

fn nodes() -> JsonRpcRequest {
    serde_json::from_value(json!({"jsonrpc":"2.0","id":9,"method":"tools/call",
        "params":{"name":"nodes_list","arguments":{}}}))
    .unwrap()
}

#[test]
fn worker_delegation_follows_only_the_active_assignment_and_attempt() {
    let e = setup_engine();
    let task = e
        .dispatch_task(serde_json::from_value(agent()).unwrap())
        .unwrap();
    let token = resident::wire_token(&e);
    assert!(token.starts_with("orch_mcp_agent1_"));
    assert!(e
        .vault
        .verify_mcp_share_token(&token, e.clock.now_ms())
        .is_none());
    assert!(e
        .authenticate_mcp(&token.replace("agent1_", "ask1_"), "admin")
        .is_none());
    let admit = || e.authenticate_mcp(&token, "admin").unwrap();
    assert!(admit()(nodes()).unwrap().result.is_some());
    let mut cases = Vec::new();
    for state in [
        TaskState::AwaitingInput,
        TaskState::Queued,
        TaskState::Succeeded,
        TaskState::Failed,
        TaskState::Cancelled,
    ] {
        cases.push(TaskRecord {
            state,
            ..task.clone()
        });
    }
    cases.push(TaskRecord {
        assigned_node_id: Some("other".into()),
        ..task.clone()
    });
    cases.push(TaskRecord {
        created_at_ms: task.created_at_ms + 1,
        ..task.clone()
    });
    cases.push(TaskRecord {
        retry_count: task.retry_count + 1,
        ..task.clone()
    });
    let mut next = task.clone();
    next.session.as_mut().unwrap().turn_count += 1;
    cases.push(next);
    for changed in cases {
        let delayed = admit();
        e.storage.upsert_task(&changed).unwrap();
        assert_eq!(delayed(nodes()).unwrap().error.unwrap().code, -32003);
        assert!(e.verify_mcp_bearer(&token, "admin").is_none());
        e.storage.upsert_task(&task).unwrap();
    }
    assert_eq!(e.signals.frames.borrow().len(), 1);
}

#[test]
fn external_share_expires_while_queued_and_legacy_agent_labels_are_reserved() {
    let e = setup_engine();
    let req = CreateMcpShareTokenRequest {
        label: "reader".into(),
        scopes: vec![NodesRead],
        ttl_secs: 60,
    };
    let legacy = CreateMcpShareTokenRequest {
        label: "subagent:old".into(),
        ..req.clone()
    };
    let old = e
        .vault
        .mint_mcp_share_token("old", &legacy, e.clock.now_ms());
    assert!(e.authenticate_mcp(&old.mcp_token, "admin").is_none());
    assert!(e.create_mcp_share_token(legacy).is_err());
    let share = e.create_mcp_share_token(req).unwrap();
    let delayed = e.authenticate_mcp(&share.mcp_token, "admin").unwrap();
    e.clock.0.set(share.expires_at_ms);
    assert_eq!(delayed(nodes()).unwrap().error.unwrap().code, -32003);
    assert!(e.authenticate_mcp(&share.mcp_token, "admin").is_none());
    assert!(e.authenticate_mcp("", "").is_none());
}

#[test]
fn revocation_fences_an_authenticated_call_and_only_the_selected_client() {
    let e = setup_engine();
    let req = CreateMcpShareTokenRequest {
        label: "same".into(),
        scopes: vec![NodesRead],
        ttl_secs: 60,
    };
    let first = e.create_mcp_share_token(req.clone()).unwrap();
    let second = e.create_mcp_share_token(req).unwrap();
    let delayed = e.authenticate_mcp(&first.mcp_token, "admin").unwrap();
    let clients = e.mcp_clients().unwrap();
    assert_eq!(clients.len(), 2);
    assert!(!serde_json::to_string(&clients)
        .unwrap()
        .contains("orch_mcp_"));
    assert!(e.revoke_mcp_client(&first.token_id).unwrap());
    assert!(!e.revoke_mcp_client(&first.token_id).unwrap());
    assert!(e.revoke_mcp_client("same").is_err());
    assert_eq!(delayed(nodes()).unwrap().error.unwrap().code, -32003);
    assert!(e.verify_mcp_bearer(&first.mcp_token, "admin").is_none());
    assert_eq!(
        e.verify_mcp_bearer(&second.mcp_token, "admin").unwrap(),
        vec![NodesRead]
    );
    e.storage
        .0
        .borrow_mut()
        .clients
        .get_mut(&second.token_id)
        .unwrap()
        .scopes
        .push(Admin);
    assert!(e.verify_mcp_bearer(&second.mcp_token, "admin").is_none());
}

#[test]
fn all_steps_need_lease_and_delegation_permissions_before_any_write() {
    let hub = setup_engine();
    let build = json!({"title":"first","payload":{"kind":"build_test","command":"noop","args":[],"env":{}}});
    let mut leased = build.clone();
    leased["resource_leases"] = json!([{"provider":"generic_o_auth","scopes":["read"]}]);
    for (spec, scopes) in [
        (leased, vec![TasksWrite, TasksRead, NodesRead]),
        (agent(), vec![TasksWrite, NodesRead]),
        (agent(), vec![TasksWrite, TasksRead]),
    ] {
        let dag = json!({"workflow_name":"test","steps":[{"step_key":"first","task":build},
            {"step_key":"next","after_steps":["first"],"task":spec}]});
        for (name, args) in [("tasks_dispatch", spec), ("workflows_submit_dag", dag)] {
            assert_eq!(call(&hub, &scopes, name, args).error.unwrap().code, -32003);
            assert!(hub.list_tasks(20).unwrap().is_empty());
            assert!(hub.signals.frames.borrow().is_empty());
        }
    }
    let created = receipt(call(&hub, &[TasksWrite], "tasks_dispatch", build));
    assert_eq!(created["state"], "dispatched");
    assert!(created.get("req").is_none());
}

#[test]
fn agent_receives_only_delegable_scopes_and_followup_rechecks_managed_grants() {
    let hub = setup_engine();
    let allowed = [TasksWrite, TasksRead, NodesRead];
    let task = receipt(call(&hub, &allowed, "tasks_dispatch", agent()));
    let id = task["task_id"].as_str().unwrap();
    {
        let frames = hub.signals.frames.borrow();
        let HubToNodeFrame::DispatchTask {
            delegated_mcp_token: Some(token),
            ..
        } = &frames[0].1
        else {
            panic!()
        };
        let scopes = hub.verify_mcp_bearer(token, "unrelated").unwrap();
        assert_eq!(scopes.len(), allowed.len());
        assert!(scopes.iter().all(|s| allowed.contains(s)));
    }
    hub.apply_task_state_update(
        Some("desk-hc"),
        id,
        TaskState::AwaitingInput,
        None,
        None,
        Some("session".into()),
        6000,
    )
    .unwrap();
    let mut saved = hub.get_task(id).unwrap().unwrap();
    saved.req.resource_leases =
        serde_json::from_value(json!([{"provider":"generic_o_auth","scopes":["read"]}])).unwrap();
    hub.storage.upsert_task(&saved).unwrap();
    for scopes in [&allowed[..], &[TasksWrite, AccountsLease]] {
        let denied = call(
            &hub,
            scopes,
            "tasks_reply",
            json!({"task_id":id,"message":"next"}),
        );
        assert_eq!(denied.error.unwrap().code, -32003);
        assert_eq!(
            hub.get_task(id).unwrap().unwrap().state,
            TaskState::AwaitingInput
        );
        assert_eq!(hub.signals.frames.borrow().len(), 1);
    }
}

#[test]
fn mutations_are_not_an_alternate_read_api() {
    let hub = setup_engine();
    let task = hub
        .dispatch_task(serde_json::from_value(agent()).unwrap())
        .unwrap();
    let id = &task.task_id;
    hub.apply_terminal_snapshot("desk-hc", id, "cached screen".into(), None, 6001)
        .unwrap();
    for (tool, args) in [
        ("tasks_terminal_read", json!({"task_id":id})),
        (
            "tasks_request_input",
            json!({"task_id":id,"question":"private question"}),
        ),
        ("tasks_interrupt", json!({"task_id":id})),
    ] {
        let ack = receipt(call(&hub, &[TasksWrite], tool, args));
        assert_eq!(ack["task_id"], *id);
        assert!(ack.get("req").is_none() && ack.get("summary").is_none());
        assert!(ack["session"].get("last_screen").is_none());
        assert!(ack["session"].get("pending_question").is_none());
    }
    let full = receipt(call(
        &hub,
        &[TasksRead],
        "tasks_status",
        json!({"task_id":id}),
    ));
    assert_eq!(full["task"]["session"]["last_screen"], "cached screen");
}
