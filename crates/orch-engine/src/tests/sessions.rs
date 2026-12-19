use super::*;
use serde_json::json;
mod delegation;
mod resident;

#[derive(Default)]
struct CaptureSignals {
    frames: RefCell<Vec<(String, HubToNodeFrame)>>,
}
impl NodeSignalSink for CaptureSignals {
    fn is_node_connected(&self, _: &str) -> bool {
        true
    }
    fn send_to_node(&self, node_id: &str, frame: HubToNodeFrame) -> bool {
        self.frames.borrow_mut().push((node_id.to_string(), frame));
        true
    }
}

fn setup_engine() -> OrchestratorEngine<IndexedMemStore, CaptureSignals, DeterministicClock> {
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        CaptureSignals::default(),
        DeterministicClock(Cell::new(5_000)),
        EnvelopeVault::from_master_secret("session-hierarchy-test-secret-2026").unwrap(),
    );
    let mk_node = |id: &str, tags: Vec<&str>| NodeProfile {
        node_id: id.into(),
        display_name: id.into(),
        os: OsFamily::Windows,
        tags: tags.into_iter().map(str::to_string).collect(),
        agents: vec![AgentKind::Codex, AgentKind::ClaudeCode],
        apps: vec![],
        workspaces: vec![],
        lan: LanFingerprint {
            lan_segment_id: "lan-1".into(),
            local_ips: vec!["192.168.1.10".into()],
            peer_probe_port: None,
            project_origin_id: None,
        },
        metrics: NodeMetrics {
            max_concurrency: 2,
            ..NodeMetrics::default()
        },
        online: true,
        last_heartbeat_ms: 5_000,
    };
    engine
        .storage
        .upsert_node(
            "desk-hc",
            Some("h1"),
            &resident::enable(mk_node("desk-hc", vec!["rust", "hc"])),
            5_000,
        )
        .unwrap();
    engine
        .storage
        .upsert_node(
            "laptop",
            Some("h2"),
            &mk_node("laptop", vec!["rust"]),
            5_000,
        )
        .unwrap();
    engine
}

#[test]
fn only_resumable_jobs_can_yield_their_slot_for_operator_input() {
    let engine = setup_engine();
    let task = engine
        .dispatch_task(
            serde_json::from_value(json!({
                "title":"build", "pinned_node_id":"desk-hc",
                "payload":{"kind":"build_test","command":"node","args":[],"env":{}}
            }))
            .unwrap(),
        )
        .unwrap();
    let id = &task.task_id;
    assert!(engine
        .request_task_input_internal(
            id,
            RequestTaskInputRequest {
                question: "Pause?".into()
            }
        )
        .is_err());
    assert!(engine
        .apply_task_state_update(
            Some("desk-hc"),
            id,
            TaskState::AwaitingInput,
            None,
            None,
            None,
            6000
        )
        .is_err());
    assert_eq!(
        engine.storage.get_task(id).unwrap().unwrap().state,
        TaskState::Dispatched
    );
    assert_eq!(
        engine
            .storage
            .get_node_with_token_hash("desk-hc")
            .unwrap()
            .unwrap()
            .1
            .metrics
            .active_tasks,
        1
    );
}

#[test]
fn terminal_receipt_time_is_monotonic_even_when_node_clock_is_wrong() {
    let engine = setup_engine();
    let task = engine
        .dispatch_task(
            serde_json::from_value(json!({
                "title":"terminal", "pinned_node_id":"desk-hc",
                "payload":{"kind":"agent_dispatch","agent":"codex","prompt":"check"}
            }))
            .unwrap(),
        )
        .unwrap();
    let id = &task.task_id;
    let stamp = |screen: &str, ts| {
        engine
            .apply_terminal_snapshot("desk-hc", id, screen.into(), None, ts)
            .unwrap();
        engine
            .storage
            .get_task(id)
            .unwrap()
            .unwrap()
            .session
            .unwrap()
            .last_screen_at_ms
            .unwrap()
    };
    let first = stamp("one", u64::MAX);
    engine.clock.0.set(4900);
    let second = stamp("two", 1);
    assert!(first < second && second < 6000);
}

#[test]
fn awaiting_input_preserves_session_id_releases_slot_and_resumes_on_same_node() {
    let engine = setup_engine();
    let dispatched = resident::approved(&engine);
    assert_eq!(dispatched.state, TaskState::Dispatched);
    assert_eq!(dispatched.assigned_node_id.as_deref(), Some("desk-hc"));

    // Verify transient delegated_mcp_token was issued on the wire but NOT persisted in TaskRecord
    {
        let sent = engine.signals.frames.borrow();
        let (
            _,
            HubToNodeFrame::DispatchTask {
                task: wire_task,
                delegated_mcp_token,
            },
        ) = &sent[0]
        else {
            panic!("expected DispatchTask frame");
        };
        let tok = delegated_mcp_token.as_deref().expect("delegated MCP token");
        assert!(engine.verify_mcp_bearer(tok, "admin").is_none());
        assert!(engine.authenticate_mcp(tok, "admin").is_some());
        assert_eq!(
            wire_task.session.as_ref().unwrap().mode,
            AgentSessionMode::HerdrInteractive
        );
    }

    // Only the grant for this worker/attempt can save the question.
    let token = resident::wire_token(&engine);
    let reply =
        engine.authenticate_mcp(&token, "admin").unwrap()(resident::ask(&dispatched.task_id))
            .unwrap();
    assert_eq!(reply.result.unwrap()["isError"], false);
    let pending = engine
        .storage
        .get_task(&dispatched.task_id)
        .unwrap()
        .unwrap();
    assert_eq!(pending.state, TaskState::Dispatched);
    assert!(engine
        .continue_task_internal(
            &dispatched.task_id,
            ContinueTaskRequest {
                message: "Too soon".into()
            }
        )
        .is_err());
    assert_eq!(engine.signals.frames.borrow().len(), 1);
    assert_eq!(
        engine
            .storage
            .get_node_with_token_hash("desk-hc")
            .unwrap()
            .unwrap()
            .1
            .metrics
            .active_tasks,
        1,
        "the old turn still owns its slot until the worker confirms its exit"
    );

    // The turn-exit frame must confirm the dispatched correlation id.
    engine
        .apply_attempt_update(
            Some("desk-hc"),
            &dispatched.task_id,
            Some(dispatched.attempt()),
            TaskState::Succeeded,
            Some(0),
            Some("turn exited".into()),
            Some(resident::handle(&dispatched).into()),
            6_000,
        )
        .unwrap();
    let stored = engine
        .storage
        .get_task(&dispatched.task_id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.state, TaskState::AwaitingInput);
    assert_eq!(
        engine
            .storage
            .get_node_with_token_hash("desk-hc")
            .unwrap()
            .unwrap()
            .1
            .metrics
            .active_tasks,
        0
    );
    assert_eq!(
        stored.session.as_ref().unwrap().session_id.as_deref(),
        Some(resident::handle(&dispatched))
    );
    assert_eq!(
        stored.session.as_ref().unwrap().pending_question.as_deref(),
        Some("Use RS256 or EdDSA?")
    );

    // Operator replies -> task resumes on `desk-hc` with turn_count = 1 and preserved session_id
    let resumed = engine
        .continue_task_internal(
            &dispatched.task_id,
            ContinueTaskRequest {
                message: "Use EdDSA please".into(),
            },
        )
        .unwrap();
    assert_eq!(resumed.state, TaskState::Dispatched);
    assert_eq!(engine.signals.frames.borrow().len(), 2);
    assert_eq!(resumed.assigned_node_id.as_deref(), Some("desk-hc"));
    let sess = resumed.session.unwrap();
    assert_eq!(sess.turn_count, 1);
    assert_eq!(
        sess.session_id.as_deref(),
        Some(resident::handle(&dispatched))
    );
    assert_eq!(sess.follow_up_prompt.as_deref(), Some("Use EdDSA please"));
    assert!(sess.pending_question.is_none());
}

#[test]
fn pending_questions_do_not_outlive_failed_cancelled_or_disconnected_turns() {
    for (outcome, retries) in [
        (Some(TaskState::Failed), 0),
        (Some(TaskState::Failed), 1),
        (Some(TaskState::Cancelled), 0),
        (None, 0),
        (None, 1),
    ] {
        let engine = setup_engine();
        let task = engine
            .dispatch_task(
                serde_json::from_value(json!({
                    "title":"pending question","max_retries":retries,
                    "payload":{"kind":"agent_dispatch","agent":"codex","prompt":"check"}
                }))
                .unwrap(),
            )
            .unwrap();
        let id = &task.task_id;
        let node = task.assigned_node_id.as_deref().unwrap();
        engine
            .request_task_input_internal(
                id,
                RequestTaskInputRequest {
                    question: "old?".into(),
                },
            )
            .unwrap();
        match outcome {
            Some(state) => engine
                .apply_task_state_update(
                    Some(node),
                    id,
                    state,
                    None,
                    Some("stopped".into()),
                    Some("old-attempt".into()),
                    6000,
                )
                .unwrap(),
            None => engine.handle_node_disconnect(node).unwrap(),
        }
        let rec = engine.storage.get_task(id).unwrap().unwrap();
        assert!(rec.session.as_ref().unwrap().pending_question.is_none());
        if retries == 0 {
            assert_eq!(rec.state, outcome.unwrap_or(TaskState::Failed));
        } else {
            assert_eq!(rec.retry_count, 1);
            assert_eq!(rec.state, TaskState::Dispatched);
            assert!(rec.session.as_ref().unwrap().session_id.is_none());
            engine
                .apply_task_state_update(
                    rec.assigned_node_id.as_deref(),
                    id,
                    TaskState::Succeeded,
                    Some(0),
                    None,
                    None,
                    7000,
                )
                .unwrap();
            assert_eq!(
                engine.storage.get_task(id).unwrap().unwrap().state,
                TaskState::Succeeded
            );
        }
    }
}

#[test]
fn parent_child_task_hierarchy_validates_parent_and_lists_children() {
    let engine = setup_engine();
    assert!(engine
        .submit_task_with_workflow(
            serde_json::from_value(json!({
                "title": "Orphan child",
                "parent_task_id": "task_nonexistent",
                "payload": { "kind": "build_test", "command": "cargo", "args": ["test"], "env": {} }
            }))
            .unwrap(),
            None
        )
        .is_err());

    let parent = engine
        .submit_task_with_workflow(
            serde_json::from_value(json!({
                "title": "Lead coordinator",
                "payload": { "kind": "agent_dispatch", "agent": "codex", "prompt": "Coordinate build" }
            }))
            .unwrap(),
            None,
        )
        .unwrap();

    let child_req: SubmitTaskRequest = serde_json::from_value(json!({
        "title": "Run cargo test on laptop",
        "pinned_node_id": "laptop",
        "parent_task_id": parent.task_id,
        "payload": { "kind": "build_test", "command": "cargo", "args": ["test"], "env": {} }
    }))
    .unwrap();
    let child = engine.submit_task_with_workflow(child_req, None).unwrap();
    let children = engine.list_child_tasks(&parent.task_id).unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0].task_id, child.task_id);
    assert_eq!(children[0].assigned_node_id.as_deref(), Some("laptop"));

    // Child completion automatically appends a <subtask ...> report to the parent's event stream!
    engine
        .apply_task_state_update(
            Some("laptop"),
            &child.task_id,
            TaskState::Succeeded,
            Some(0),
            Some("42 unit tests passed".into()),
            None,
            7_000,
        )
        .unwrap();
    let parent_events = engine.storage.get_events(&parent.task_id, 0).unwrap();
    assert!(
        parent_events.iter().any(|e| e.message.contains("<subtask")
            && e.message.contains(&child.task_id)
            && e.message.contains("42 unit tests passed")),
        "parent event log must receive child completion rollup"
    );

    // Spawn an active child + grandchild, then cancel parent -> entire subtree cancels!
    let c2 = engine
        .submit_task_with_workflow(
            serde_json::from_value(json!({
                "title": "Child 2",
                "pinned_node_id": "laptop",
                "parent_task_id": parent.task_id,
                "payload": { "kind": "build_test", "command": "cargo", "args": ["check"], "env": {} }
            }))
            .unwrap(),
            None,
        )
        .unwrap();
    let gc = engine
        .submit_task_with_workflow(
            serde_json::from_value(json!({
                "title": "Grandchild",
                "pinned_node_id": "laptop",
                "parent_task_id": c2.task_id,
                "payload": { "kind": "build_test", "command": "cargo", "args": ["clippy"], "env": {} }
            }))
            .unwrap(),
            None,
        )
        .unwrap();
    assert!(engine.cancel_task_tree(&parent.task_id).unwrap());
    assert_eq!(
        engine.storage.get_task(&c2.task_id).unwrap().unwrap().state,
        TaskState::Cancelled
    );
    assert_eq!(
        engine.storage.get_task(&gc.task_id).unwrap().unwrap().state,
        TaskState::Cancelled
    );
    assert_eq!(
        engine
            .storage
            .get_node_with_token_hash("laptop")
            .unwrap()
            .unwrap()
            .1
            .metrics
            .active_tasks,
        0,
        "cascading cancel must release all descendant concurrency slots"
    );
}
