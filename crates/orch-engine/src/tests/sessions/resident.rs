use super::*;
mod release;
type Engine = OrchestratorEngine<IndexedMemStore, CaptureSignals, DeterministicClock>;
pub(super) fn handle(task: &TaskRecord) -> &str {
    let id = task
        .session
        .as_ref()
        .unwrap()
        .session_id
        .as_deref()
        .unwrap();
    assert!(valid_resident_handle(id));
    id
}

pub(super) fn wire_token(engine: &Engine) -> String {
    match &engine.signals.frames.borrow().last().unwrap().1 {
        HubToNodeFrame::DispatchTask {
            delegated_mcp_token: Some(t),
            ..
        } => t.clone(),
        _ => panic!("expected a resident grant"),
    }
}

pub(super) fn ask(task: &str) -> orch_mcp::JsonRpcRequest {
    serde_json::from_value(json!({"jsonrpc":"2.0","id":9,"method":"tools/call",
        "params":{"name":"tasks_request_input","arguments":{"question":"Use RS256 or EdDSA?","task_id":task}}})).unwrap()
}

#[test]
fn console_actions_never_signal_a_different_turn_or_a_replaced_question() {
    let e = setup_engine();
    let task = approved(&e);
    let id = &task.task_id;
    let expected = TurnTarget::from(&task);
    for field in [
        "created_at_ms",
        "session_id",
        "assigned_node_id",
        "turn_count",
        "retry_count",
        "pending_question",
        "state",
        "task_id",
    ] {
        let mut stale = expected.clone();
        match field {
            "created_at_ms" => stale.created_at_ms += 1,
            "session_id" => stale.session_id = None,
            "assigned_node_id" => stale.assigned_node_id = Some("other".into()),
            "turn_count" => stale.attempt.turn_count += 1,
            "retry_count" => stale.attempt.retry_count += 1,
            "pending_question" => stale.pending_question = Some("other".into()),
            "state" => stale.state = TaskState::Running,
            _ => stale.task_id = "different".into(),
        }
        for action in [
            TurnAction::Interrupt {},
            TurnAction::Terminal { lines: 80 },
            TurnAction::Cancel {},
        ] {
            assert!(
                matches!(
                    e.apply_turn_action(
                        id,
                        TurnActionRequest {
                            expected: stale.clone(),
                            action
                        }
                    ),
                    Err(crate::TurnActionError::Conflict)
                ),
                "field {field}"
            );
        }
    }
    assert_eq!(e.signals.frames.borrow().len(), 1);
    let ack = e
        .apply_turn_action(
            id,
            TurnActionRequest {
                expected,
                action: TurnAction::Interrupt {},
            },
        )
        .unwrap();
    assert_eq!(ack.action, "interrupt");
    assert_eq!(e.signals.frames.borrow().len(), 2);
}

#[test]
fn grants_are_expiring_and_scoped_to_one_question_on_one_attempt() {
    let e = setup_engine();
    let task = approved(&e);
    let token = wire_token(&e);
    let id = &task.task_id;
    let call = |t: &str, req| e.authenticate_mcp(t, "admin").unwrap()(req).unwrap();
    assert!(e.authenticate_mcp(&format!("{token}1"), "admin").is_none());
    assert!(call("admin", ask(id)).result.unwrap()["isError"] == true);
    let mut other = ask(id);
    other.params["name"] = json!("tasks_cancel");
    for req in [other, ask("another")] {
        assert_eq!(call(&token, req).error.unwrap().code, -32003);
    }
    let late = e.authenticate_mcp(&token, "admin").unwrap();
    let saved = call(&token, ask(id)).result.unwrap();
    let receipt: serde_json::Value =
        serde_json::from_str(saved["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(receipt, json!({"task_id":id,"state":"dispatched"}));
    assert_eq!(call(&token, ask(id)).error.unwrap().code, -32003);
    e.apply_attempt_update(
        Some("desk-hc"),
        id,
        Some(task.attempt()),
        TaskState::Succeeded,
        Some(0),
        None,
        Some(handle(&task).into()),
        6000,
    )
    .unwrap();
    e.continue_task_internal(
        id,
        ContinueTaskRequest {
            message: "next".into(),
        },
    )
    .unwrap();
    assert_eq!(late(ask(id)).unwrap().error.unwrap().code, -32003);
    let fresh = wire_token(&e);
    assert_ne!(token, fresh);
    let late = e.authenticate_mcp(&fresh, "admin").unwrap();
    e.clock.0.set(8_000_000);
    assert!(e.authenticate_mcp(&fresh, "admin").is_none());
    assert_eq!(late(ask(id)).unwrap().error.unwrap().code, -32003);
    assert!(e
        .storage
        .get_task(id)
        .unwrap()
        .unwrap()
        .session
        .unwrap()
        .pending_question
        .is_none());
}

pub(super) fn enable(mut node: NodeProfile) -> NodeProfile {
    node.tags.push(resident_tag(&AgentKind::Codex, "demo"));
    node.workspaces.push(WorkspaceDescriptor {
        project_id: "demo".into(),
        root_path: "C:/demo".into(),
        is_primary_worktree: true,
        git_branch: None,
        lan_git_url: None,
    });
    node
}

fn request() -> SubmitTaskRequest {
    serde_json::from_value(json!({
        "title":"resident", "project_id":"demo", "requires_approval":true,
        "payload":{"kind":"agent_dispatch","agent":"codex","prompt":"check","session_mode":"herdr_interactive"}
    })).unwrap()
}

pub(super) fn approved(engine: &Engine) -> TaskRecord {
    let rec = engine.dispatch_task(request()).unwrap();
    assert_eq!(rec.state, TaskState::AwaitingApproval);
    assert!(engine.signals.frames.borrow().is_empty());
    engine
        .approve_task_internal(
            &rec.task_id,
            ApproveTaskRequest {
                approved: true,
                reason: None,
            },
        )
        .unwrap()
}

#[test]
fn mandatory_approval_and_no_automatic_replay_even_for_legacy_rows() {
    for disconnect in [true, false] {
        let engine = setup_engine();
        let mut req = request();
        req.requires_approval = false;
        assert!(engine.dispatch_task(req).is_err());
        let mut req = request();
        req.max_retries = 1;
        assert!(engine.dispatch_task(req).is_err());
        let mut task = approved(&engine);
        task.req.max_retries = 3;
        task.req.retry_on_disconnect = true;
        engine.storage.upsert_task(&task).unwrap();
        let (_, other) = engine
            .storage
            .get_node_with_token_hash("laptop")
            .unwrap()
            .unwrap();
        engine
            .storage
            .upsert_node("laptop", None, &enable(other), 5001)
            .unwrap();
        if disconnect {
            engine.handle_node_disconnect("desk-hc").unwrap();
        } else {
            engine
                .apply_attempt_update(
                    Some("desk-hc"),
                    &task.task_id,
                    Some(task.attempt()),
                    TaskState::Failed,
                    Some(1),
                    None,
                    None,
                    6000,
                )
                .unwrap();
        }
        let stored = engine.storage.get_task(&task.task_id).unwrap().unwrap();
        assert_eq!(stored.state, TaskState::Failed);
        assert_eq!(stored.assigned_node_id.as_deref(), Some("desk-hc"));
        assert_eq!(stored.retry_count, 0);
        assert_eq!(engine.signals.frames.borrow().len(), 1);
    }
}

#[test]
fn idle_inventory_only_releases_matching_non_resumable_owners() {
    let e = setup_engine();
    let task = approved(&e);
    let id = &task.task_id;
    let owner = IdleResident {
        task_id: id.clone(),
        session_id: handle(&task).into(),
        completed_turn: 0,
    };
    let report = |node: &str, owners| {
        e.handle_node_frame(node, NodeToHubFrame::ResidentInventory { owners })
    };
    e.apply_attempt_update(
        Some("desk-hc"),
        id,
        Some(task.attempt()),
        TaskState::AwaitingInput,
        None,
        None,
        Some(owner.session_id.clone()),
        6000,
    )
    .unwrap();
    report("desk-hc", vec![owner.clone()]).unwrap();
    assert_eq!(e.signals.frames.borrow().len(), 1);
    assert!(e.cancel_task_tree(id).unwrap());
    e.signals.frames.borrow_mut().clear();
    report("laptop", vec![owner.clone()]).unwrap();
    report(
        "desk-hc",
        vec![IdleResident {
            session_id: "hc1:0123456789abcdef0123456789abcdef".into(),
            ..owner.clone()
        }],
    )
    .unwrap();
    report(
        "desk-hc",
        vec![IdleResident {
            completed_turn: 1,
            ..owner.clone()
        }],
    )
    .unwrap();
    assert!(report("desk-hc", vec![owner.clone(), owner.clone()]).is_err());
    assert!(report("desk-hc", vec![owner.clone(); RESIDENT_CAPACITY + 1]).is_err());
    assert!(e.signals.frames.borrow().is_empty());
    report("desk-hc", vec![owner.clone()]).unwrap();
    assert!(
        matches!(&e.signals.frames.borrow()[0].1, HubToNodeFrame::CancelTask {
        task_id,session_id:Some(handle),attempt:Some(attempt), created_at_ms:Some(created)
    } if task_id==id && handle==&owner.session_id && *attempt==task.attempt() && *created==task.created_at_ms)
    );
    assert_eq!(
        e.storage.get_task_state(id).unwrap(),
        Some(TaskState::Cancelled)
    );
}

#[test]
fn missing_receipt_or_replaced_adapter_cannot_resume_a_terminal() {
    let e = setup_engine();
    let task = approved(&e);
    for (attempt, handle) in [
        (None, Some(handle(&task))),
        (Some(task.attempt()), None),
        (Some(task.attempt()), Some("orch_old")),
        (
            Some(task.attempt()),
            Some("hc1:0123456789abcdef0123456789abcdef"),
        ),
    ] {
        assert!(e
            .apply_attempt_update(
                Some("desk-hc"),
                &task.task_id,
                attempt,
                TaskState::Succeeded,
                Some(0),
                None,
                handle.map(String::from),
                6000
            )
            .is_err());
    }
    e.apply_attempt_update(
        Some("desk-hc"),
        &task.task_id,
        Some(task.attempt()),
        TaskState::Succeeded,
        Some(0),
        None,
        Some(handle(&task).into()),
        6000,
    )
    .unwrap();
    let (_, mut node) = e
        .storage
        .get_node_with_token_hash("desk-hc")
        .unwrap()
        .unwrap();
    node.tags = vec!["hc".into()];
    e.storage.upsert_node("desk-hc", None, &node, 6001).unwrap();
    assert!(e
        .continue_task_internal(
            &task.task_id,
            ContinueTaskRequest {
                message: "again".into()
            }
        )
        .is_err());
    assert_eq!(e.signals.frames.borrow().len(), 1);
    assert_eq!(
        e.storage.get_task(&task.task_id).unwrap().unwrap().state,
        TaskState::Succeeded
    );
}
