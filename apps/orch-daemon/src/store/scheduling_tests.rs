use super::*;
use orch_mcp::McpBackend;
use serde_json::json;

mod faults;
mod health;
mod retention;
mod submissions;
mod workflow_submissions;

fn profile(id: &str, online: bool) -> NodeProfile {
    NodeProfile {
        node_id: id.into(),
        display_name: id.into(),
        os: OsFamily::Linux,
        tags: vec![],
        agents: vec![],
        apps: vec![],
        workspaces: vec![],
        lan: LanFingerprint {
            lan_segment_id: String::new(),
            local_ips: vec![],
            peer_probe_port: None,
            project_origin_id: None,
        },
        metrics: NodeMetrics {
            max_concurrency: 2,
            ..NodeMetrics::default()
        },
        online,
        last_heartbeat_ms: 0,
    }
}

fn build(id: &str) -> SubmitTaskRequest {
    serde_json::from_value(json!({
        "title":"build", "pinned_node_id":id,
        "payload":{"kind":"build_test","command":"echo","args":[],"env":{}}
    }))
    .unwrap()
}

fn guarded_build() -> SubmitTaskRequest {
    let mut value = serde_json::to_value(build("pc")).unwrap();
    value["retry_on_disconnect"] = json!(false);
    value["max_retries"] = json!(1);
    serde_json::from_value(value).unwrap()
}

#[test]
fn full_queue_fences_only_its_owner_and_preserves_known_non_delivery() {
    let (hub, registry, ..) = open_native_engine(":memory:", "bounded-queue-secret").unwrap();
    hub.storage
        .upsert_node("pc", Some("hash"), &profile("pc", true), 1)
        .unwrap();
    let (tx, mut rx) = mpsc::channel(1);
    let (stop, mut revoked) = tokio::sync::oneshot::channel();
    registry.insert("pc".into(), tx.clone(), stop);
    let a = hub.dispatch_task(guarded_build()).unwrap();
    assert!(hub
        .request_terminal_snapshot_internal(&a.task_id, 20)
        .is_err());
    assert!(
        registry.is_node_connected("pc"),
        "capture refusals don't revoke"
    );
    let b = hub.dispatch_task(guarded_build()).unwrap();
    assert_eq!((b.state, b.retry_count), (TaskState::Queued, 0));
    assert!(!revoked.try_recv().unwrap());
    assert!(
        registry.owns("pc", &tx),
        "footer must still recover this generation"
    );
    assert!(!registry.is_node_connected("pc"));
    rx.try_recv().unwrap();
    assert!(!registry.send_to_node("pc", HubToNodeFrame::Ping { ts_ms: 1 }));
    registry.remove("pc");
    hub.handle_node_disconnect("pc").unwrap();
    assert_eq!(
        hub.storage.get_task_state(&a.task_id).unwrap(),
        Some(TaskState::Failed)
    );
    let (next, mut resumed) = mpsc::channel(1);
    registry.insert("pc".into(), next, tokio::sync::oneshot::channel().0);
    assert!(!registry.owns("pc", &tx));
    hub.mark_node_connected(profile("pc", true)).unwrap();
    hub.flush_queued_tasks_for_node("pc").unwrap();
    assert!(
        matches!(resumed.try_recv(),Ok(HubToNodeFrame::DispatchTask{task,..}) if task.task_id==b.task_id&&task.retry_count==0)
    );
}

#[test]
fn disconnect_preserves_unknown_outcome_without_replaying() {
    let (hub, registry, ..) = open_native_engine(":memory:", "sqlite-disconnect-secret").unwrap();
    hub.storage
        .upsert_node("pc", Some("hash"), &profile("pc", true), 1)
        .unwrap();
    let (tx, mut rx) = mpsc::channel(32);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    let first = hub.dispatch_task(guarded_build()).unwrap();
    let mut second = hub.dispatch_task(guarded_build()).unwrap();
    second.state = TaskState::Running;
    hub.storage.upsert_task(&second).unwrap();
    let mut after = build("pc");
    after.depends_on = vec![second.task_id.clone()];
    let child = hub.dispatch_task(after).unwrap();
    assert_eq!(rx.len(), 2);
    rx.try_recv().unwrap();
    rx.try_recv().unwrap();
    hub.handle_node_disconnect("pc").unwrap();
    hub.mark_node_connected(profile("pc", true)).unwrap();
    hub.flush_queued_tasks_for_node("pc").unwrap();
    for id in [first.task_id, second.task_id] {
        let rec = hub.storage.get_task(&id).unwrap().unwrap();
        assert_eq!((rec.state, rec.retry_count), (TaskState::Failed, 0));
        assert!(rec.summary.unwrap().contains("outcome unknown"));
    }
    assert_eq!(
        hub.storage.get_task_state(&child.task_id).unwrap(),
        Some(TaskState::Cancelled)
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn delayed_heartbeat_cannot_release_an_in_flight_slot() {
    let (hub, registry, ..) = open_native_engine(":memory:", "sqlite-heartbeat-secret").unwrap();
    let mut pc = profile("pc", true);
    pc.metrics.max_concurrency = 1;
    hub.storage.upsert_node("pc", Some("hash"), &pc, 1).unwrap();
    let (tx, rx) = mpsc::channel(32);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    let a = hub.dispatch_task(build("pc")).unwrap();
    hub.update_heartbeat("pc", pc.metrics, vec![], 10).unwrap();
    let b = hub.dispatch_task(build("pc")).unwrap();
    assert_eq!(b.state, TaskState::Queued);
    assert_eq!(rx.len(), 1);
    hub.apply_task_state_update(
        Some("pc"),
        &a.task_id,
        TaskState::Succeeded,
        Some(0),
        None,
        None,
        20,
    )
    .unwrap();
    assert_eq!(
        hub.storage.get_task_state(&b.task_id).unwrap(),
        Some(TaskState::Dispatched)
    );
    assert_eq!(rx.len(), 2);
}

#[test]
fn retry_ignores_stale_frames_from_same_connection() {
    let (hub, registry, ..) = open_native_engine(":memory:", "sqlite-attempt-secret").unwrap();
    hub.storage
        .upsert_node("pc", Some("hash"), &profile("pc", true), 1)
        .unwrap();
    let (tx, rx) = mpsc::channel(32);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    let id = hub.dispatch_task(guarded_build()).unwrap().task_id;
    let send = |kind, retry, extra: serde_json::Value| {
        let mut frame = json!({"type":kind,"task_id":id,"ts_ms":42,"attempt":{"turn_count":0,"retry_count":retry}});
        frame
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        hub.handle_node_frame("pc", serde_json::from_value(frame).unwrap())
            .unwrap();
    };
    let fail = || {
        send(
            "task_state_update",
            0,
            json!({"state":"failed","exit_code":1}),
        )
    };
    fail();
    assert_eq!(rx.len(), 2, "a known failure still retries");
    fail();
    send("terminal_snapshot", 0, json!({"screen":"old screen"}));
    for (kind, body) in [
        (
            "task_state_update",
            json!({"state":"succeeded","exit_code":0}),
        ),
        ("terminal_snapshot", json!({"screen":"unbound"})),
        ("task_log", json!({"stream":"stdout","message":"unbound"})),
        (
            "task_log_batch",
            json!({"entries":[{"stream":"stdout","message":"unbound","ts_ms":1}]}),
        ),
    ] {
        let mut frame = json!({"type":kind,"task_id":id,"ts_ms":42});
        frame
            .as_object_mut()
            .unwrap()
            .extend(body.as_object().unwrap().clone());
        hub.handle_node_frame("pc", serde_json::from_value(frame).unwrap())
            .unwrap();
    }
    for (retry, message) in [(0, "old log"), (1, "current log")] {
        send(
            "task_log_batch",
            retry,
            json!({"entries":[{"stream":"stdout","message":message,"ts_ms":43}]}),
        );
    }
    let record = hub.storage.get_task(&id).unwrap().unwrap();
    assert_eq!(
        (record.state, record.retry_count),
        (TaskState::Dispatched, 1)
    );
    assert!(record.session.is_none());
    let logs: Vec<_> = hub
        .get_task_events(&id, 0)
        .unwrap()
        .into_iter()
        .filter(|e| e.stream == EventStreamKind::Stdout)
        .map(|e| e.message)
        .collect();
    assert_eq!(logs, ["current log"]);
    send(
        "task_state_update",
        1,
        json!({"state":"succeeded","exit_code":0}),
    );
    assert_eq!(
        hub.storage.get_task_state(&id).unwrap(),
        Some(TaskState::Succeeded)
    );
}

#[test]
fn routing_log_failure_does_not_send_a_task_reported_as_rejected() {
    let (hub, registry, ..) = open_native_engine(":memory:", "sqlite-log-secret").unwrap();
    hub.storage
        .upsert_node("pc", Some("hash"), &profile("pc", true), 1)
        .unwrap();
    let (tx, rx) = mpsc::channel(32);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_route_log BEFORE INSERT ON task_events
         WHEN NEW.message LIKE 'Routed:%' BEGIN SELECT RAISE(ABORT, 'log unavailable'); END;",
        )
        .unwrap();
    let result = hub.dispatch_task(build("pc"));
    assert!(result.unwrap_err().contains("log unavailable"));
    assert_eq!(rx.len(), 0);
    assert!(hub.list_tasks(1).unwrap().is_empty());
}

#[test]
fn pending_queue_skips_offline_pages_and_keeps_same_millisecond_fifo() {
    let (engine, registry, ..) =
        open_native_engine(":memory:", "sqlite-queue-test-secret").unwrap();
    for (id, online) in [("off", false), ("pc", true)] {
        engine
            .storage
            .upsert_node(id, Some("hash"), &profile(id, online), 1)
            .unwrap();
    }
    let (tx, mut rx) = mpsc::channel(32);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    let mut t = engine.dispatch_task(build("off")).unwrap();
    let first = t.clone();
    // Both the first and second pages end in a tie. The first dispatched
    // record disappears from the pending set before reading page two.
    for i in 1..131 {
        t.task_id = format!("fixture_{:03}", 131 - i);
        t.req = build(if matches!(i, 63 | 128 | 129) {
            "pc"
        } else {
            "off"
        });
        engine.storage.upsert_task(&t).unwrap();
    }
    assert_eq!(engine.drain_pending_queue().unwrap(), 2);
    for expected in ["fixture_068", "fixture_003"] {
        let HubToNodeFrame::DispatchTask { task, .. } = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(task.task_id, expected);
    }
    assert!(rx.try_recv().is_err());
    assert_eq!(
        engine.storage.get_task_state("fixture_002").unwrap(),
        Some(TaskState::Queued)
    );
    let untouched = engine.storage.get_task(&first.task_id).unwrap().unwrap();
    assert_eq!(untouched.updated_at_ms, first.updated_at_ms);
}

#[test]
fn retry_moving_to_a_peer_refills_the_original_worker() {
    let (engine, registry, ..) =
        open_native_engine(":memory:", "sqlite-retry-test-secret").unwrap();
    let mut receivers = Vec::new();
    for id in ["a", "b"] {
        let mut p = profile(id, true);
        p.metrics.max_concurrency = 1;
        engine.storage.upsert_node(id, Some("hash"), &p, 1).unwrap();
        let (tx, rx) = mpsc::channel(32);
        registry.insert(id.into(), tx, tokio::sync::oneshot::channel().0);
        receivers.push(rx);
    }
    let mut req = build("a");
    req.max_retries = 1;
    req.pinned_node_id = None;
    let running = engine.dispatch_task(req).unwrap();
    assert_eq!(running.assigned_node_id.as_deref(), Some("a"));
    let waiting = engine.dispatch_task(build("a")).unwrap();
    assert_eq!(waiting.state, TaskState::Queued);
    engine
        .apply_task_state_update(
            Some("a"),
            &running.task_id,
            TaskState::Failed,
            Some(1),
            None,
            None,
            1000,
        )
        .unwrap();
    let retry = engine.get_task(&running.task_id).unwrap().unwrap();
    assert_eq!(retry.assigned_node_id.as_deref(), Some("b"));
    assert_eq!(retry.retry_count, 1);
    assert_eq!(
        engine.storage.get_task_state(&waiting.task_id).unwrap(),
        Some(TaskState::Dispatched)
    );
    assert_eq!(receivers[0].len(), 2);
    assert_eq!(receivers[1].len(), 1);
}

#[test]
fn cancellation_is_not_bounded_by_the_children_display_limit() {
    let (engine, ..) = open_native_engine(":memory:", "sqlite-tree-test-secret").unwrap();
    let mut req = build("pc");
    req.requires_approval = true;
    let root = engine.dispatch_task(req.clone()).unwrap();
    req.parent_task_id = Some(root.task_id.clone());
    for _ in 0..100 {
        engine.dispatch_task(req.clone()).unwrap();
    }
    let mut late = engine.dispatch_task(req.clone()).unwrap();
    late.req.parent_task_id = Some(format!(" {} ", root.task_id));
    late.state = TaskState::Succeeded;
    engine.storage.upsert_task(&late).unwrap();
    req.parent_task_id = Some(late.task_id.clone());
    let grandchild = engine.dispatch_task(req).unwrap();
    assert!(engine.cancel_task_tree(&root.task_id).unwrap());
    assert_eq!(
        engine.storage.get_task_state(&late.task_id).unwrap(),
        Some(TaskState::Succeeded)
    );
    assert_eq!(
        engine.storage.get_task_state(&grandchild.task_id).unwrap(),
        Some(TaskState::Cancelled)
    );
    assert_eq!(
        engine
            .list_tasks(150)
            .unwrap()
            .iter()
            .filter(|t| t.state == TaskState::Cancelled)
            .count(),
        102
    );
}

#[tokio::test]
async fn re_pairing_recovers_in_flight_rows_even_with_empty_registry() {
    let (engine, ws_registry, health, event_tx) =
        open_native_engine(":memory:", "sqlite-recovery-test-secret").unwrap();
    let old = profile("pc", true);
    engine
        .storage
        .upsert_node("pc", Some("old"), &old, 1)
        .unwrap();
    let mut orphan = engine.dispatch_task(build("pc")).unwrap();
    orphan.state = TaskState::Running;
    engine.storage.upsert_task(&orphan).unwrap();
    let code = engine
        .create_pairing_code(CreatePairingCodeRequest {
            label: "replace".into(),
            ttl_secs: 300,
        })
        .unwrap();
    let state = crate::AppState {
        ssh: Default::default(),
        cloud_imports: Default::default(),
        engine: engine.clone(),
        ws_registry,
        health,
        event_tx,
        edition: RuntimeEdition::Api,
        admin_token: "unused".into(),
        snapshot_dir: Default::default(),
    };
    let result = crate::handle_complete_pairing(
        axum::extract::State(state),
        axum::Json(CompletePairingRequest {
            pairing_code: code.pairing_code,
            profile: old,
        }),
    )
    .await;
    assert!(result.status().is_success());
    assert_eq!(
        engine.storage.get_task_state(&orphan.task_id).unwrap(),
        Some(TaskState::Failed)
    );
}
