use super::*;

fn fixture(slots: u32) -> (Arc<NativeHubEngine>, mpsc::Receiver<HubToNodeFrame>) {
    let (hub, registry, ..) =
        open_native_engine(":memory:", "sqlite-scheduling-fault-test").unwrap();
    let mut pc = profile("pc", true);
    pc.metrics.max_concurrency = slots;
    hub.storage.upsert_node("pc", Some("hash"), &pc, 1).unwrap();
    let (tx, rx) = mpsc::channel(32);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    (hub, rx)
}

fn sql(hub: &NativeHubEngine, sql: &str) {
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch(sql)
        .unwrap();
}

fn finish(hub: &NativeHubEngine, id: &str, state: TaskState) -> Result<(), String> {
    hub.apply_task_state_update(
        Some("pc"),
        id,
        state,
        Some(if state == TaskState::Succeeded { 0 } else { 1 }),
        Some("worker summary".into()),
        None,
        2000,
    )
}

fn after(hub: &NativeHubEngine, id: &str, gate: bool) -> String {
    let mut req = build("pc");
    req.depends_on = vec![id.into()];
    req.requires_approval = gate;
    hub.dispatch_task(req).unwrap().task_id
}

#[test]
fn leases_only_reach_delivery_and_retry_reissues_even_after_legacy_read() {
    let (hub, mut rx) = fixture(1);
    hub.register_account(RegisterAccountRequest {
        account_id: "pool".into(),
        label: "fixture".into(),
        provider: AccountProvider::GenericOAuth,
        scopes: vec!["read".into()],
        secret_payload: "fixture-key".into(),
        priority: 1,
        quota_limit: 2,
        quota_window_secs: None,
    })
    .unwrap();
    let mut req = guarded_build();
    req.resource_leases.push(ResourceLeaseRequirement {
        provider: AccountProvider::GenericOAuth,
        scopes: vec!["read".into()],
        preferred_account_label: None,
    });
    let receipt = hub.dispatch_task(req).unwrap();
    let id = &receipt.task_id;
    let mut read = || {
        let HubToNodeFrame::DispatchTask { task, .. } = rx.try_recv().unwrap() else {
            panic!()
        };
        assert!(!task.granted_leases[0].credential_value.is_empty());
        task
    };
    let delivered = read();
    let grant = &delivered.granted_leases[0];
    assert!(!format!("{grant:?}").contains(&grant.credential_value));
    assert_eq!(receipt.granted_leases[0].lease_id, grant.lease_id);
    assert!(receipt.granted_leases[0].credential_value.is_empty());
    assert!(hub.storage.upsert_task(&delivered).is_err());
    let raw = || {
        hub.storage
            .writer
            .lock()
            .unwrap()
            .query_row(
                "SELECT record_json FROM tasks WHERE task_id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
    };
    assert!(!raw().contains(&grant.credential_value));
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute(
            "UPDATE tasks SET record_json=?1 WHERE task_id=?2",
            params![serde_json::to_string(&delivered).unwrap(), id],
        )
        .unwrap();
    for row in [
        hub.storage.get_task(id).unwrap().unwrap(),
        hub.storage.list_recent_tasks(1).unwrap().remove(0),
        hub.storage
            .list_task_page(TaskState::Dispatched, Some("pc"), None, 1)
            .unwrap()
            .remove(0),
    ] {
        assert!(row.granted_leases[0].credential_value.is_empty());
    }
    assert!(
        raw().contains(&grant.credential_value),
        "reads do not rewrite old databases"
    );
    finish(&hub, id, TaskState::Failed).unwrap();
    let next = read();
    assert_ne!(next.granted_leases[0].lease_id, grant.lease_id);
    assert!(!raw().contains(&next.granted_leases[0].credential_value));
    assert!(!raw().contains(&grant.credential_value));
    assert_eq!(
        hub.storage.get_account("pool").unwrap().unwrap().quota_used,
        2
    );
}

#[test]
fn non_agent_retry_does_not_carry_screen_and_node_time_cannot_poison_replay() {
    let (hub, mut rx) = fixture(1);
    let task = hub.dispatch_task(guarded_build()).unwrap();
    let id = &task.task_id;
    rx.try_recv().unwrap();
    hub.apply_terminal_snapshot("pc", id, "old output".into(), None, 0)
        .unwrap();
    assert_eq!(
        hub.storage
            .get_task(id)
            .unwrap()
            .unwrap()
            .session
            .unwrap()
            .last_screen
            .as_deref(),
        Some("old output")
    );
    let receive = |frame| hub.handle_node_frame("pc", frame).unwrap();
    receive(NodeToHubFrame::TaskLog {
        task_id: id.clone(),
        attempt: Some(task.attempt()),
        stream: EventStreamKind::Stdout,
        message: "old clock".into(),
        ts_ms: 0,
    });
    receive(NodeToHubFrame::TaskLogBatch {
        task_id: id.clone(),
        attempt: Some(task.attempt()),
        entries: vec![LogBatchEntry {
            stream: EventStreamKind::Stdout,
            message: "future clock".into(),
            ts_ms: u64::MAX,
        }],
    });
    let events = hub.storage.get_events(id, 0).unwrap();
    for msg in ["old clock", "future clock"] {
        let ts = events
            .iter()
            .find(|e| e.message == msg)
            .unwrap()
            .timestamp_ms;
        assert!((task.created_at_ms..i64::MAX as u64).contains(&ts));
    }
    finish(&hub, id, TaskState::Failed).unwrap();
    let HubToNodeFrame::DispatchTask { task: retry, .. } = rx.try_recv().unwrap() else {
        panic!()
    };
    assert_eq!(retry.retry_count, 1);
    assert!(retry.session.is_none());
    receive(NodeToHubFrame::TaskStateUpdate {
        task_id: id.clone(),
        attempt: Some(retry.attempt()),
        state: TaskState::Succeeded,
        exit_code: Some(0),
        summary: Some("done".into()),
        session_id: None,
        ts_ms: u64::MAX,
    });
    let stored = hub.storage.get_task(id).unwrap().unwrap();
    assert_eq!(stored.state, TaskState::Succeeded);
    assert!((task.created_at_ms..i64::MAX as u64).contains(&stored.updated_at_ms));
    assert!(hub
        .storage
        .get_events(id, 0)
        .unwrap()
        .iter()
        .any(|e| e.message == "done" && e.timestamp_ms == stored.updated_at_ms));
}

#[test]
fn event_failure_does_not_skip_dag_or_release_a_slot_twice() {
    let (hub, rx) = fixture(1);
    let a = hub.dispatch_task(build("pc")).unwrap().task_id;
    let b = after(&hub, &a, false);
    let c = after(&hub, &b, true);
    let d = after(&hub, &c, false);
    let waiting = hub.dispatch_task(build("pc")).unwrap().task_id;
    sql(&hub,"CREATE TRIGGER reject_event BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT,'no log'); END;
        CREATE TRIGGER reject_counter BEFORE UPDATE ON nodes BEGIN SELECT RAISE(ABORT,'no counter'); END;");
    let state = |id: &str| hub.storage.get_task_state(id).unwrap().unwrap();
    finish(&hub, &a, TaskState::Succeeded).unwrap();
    finish(&hub, &a, TaskState::Succeeded).unwrap();
    assert_eq!(state(&b), TaskState::Dispatched);
    assert_eq!(state(&waiting), TaskState::Queued);
    assert_eq!(
        hub.storage.list_nodes(true).unwrap()[0]
            .metrics
            .active_tasks,
        1
    );
    assert_eq!(rx.len(), 2);
    finish(&hub, &b, TaskState::Failed).unwrap();
    assert_eq!(state(&c), TaskState::Cancelled);
    assert_eq!(state(&d), TaskState::Cancelled);
    assert_eq!(state(&waiting), TaskState::Dispatched);
    assert_eq!(rx.len(), 3);
    assert_eq!(
        hub.storage
            .get_node_with_token_hash("pc")
            .unwrap()
            .unwrap()
            .1
            .metrics
            .active_tasks,
        1
    );
}

#[test]
fn boot_and_reconnect_repair_interrupted_dag_including_later_pages() {
    let (hub, rx) = fixture(2);
    let a = hub.dispatch_task(build("pc")).unwrap().task_id;
    let gate = after(&hub, &a, true);
    let step = after(&hub, &a, false);
    for _ in 0..68 {
        after(&hub, &a, true);
    }
    sql(
        &hub,
        "CREATE TRIGGER reject_step BEFORE UPDATE ON tasks WHEN OLD.state='blocked_by_dependencies'
        BEGIN SELECT RAISE(ABORT,'step unavailable'); END;",
    );
    assert!(finish(&hub, &a, TaskState::Succeeded)
        .unwrap_err()
        .contains("step unavailable"));
    assert_eq!(
        hub.storage.get_task_state(&a).unwrap(),
        Some(TaskState::Succeeded)
    );
    assert_eq!(
        hub.storage.list_nodes(true).unwrap()[0]
            .metrics
            .active_tasks,
        0
    );
    sql(&hub, "DROP TRIGGER reject_step");
    repair_pending(&hub).unwrap();
    hub.flush_queued_tasks_for_node("pc").unwrap();
    assert_eq!(
        hub.storage.get_task_state(&gate).unwrap(),
        Some(TaskState::AwaitingApproval)
    );
    assert_eq!(
        hub.storage.get_task_state(&step).unwrap(),
        Some(TaskState::Dispatched)
    );
    assert_eq!(
        hub.storage
            .list_recent_tasks(99)
            .unwrap()
            .iter()
            .filter(|t| t.state == TaskState::AwaitingApproval)
            .count(),
        69
    );
    assert_eq!(rx.len(), 2);
}

#[test]
fn maintenance_finishes_partial_disconnect_without_reaping_the_replacement() {
    let (hub, _old) = fixture(2);
    let id = hub.dispatch_task(guarded_build()).unwrap().task_id;
    let next = after(&hub, &id, false);
    hub.signals.remove("pc");
    sql(
        &hub,
        "CREATE TRIGGER reject_disconnect BEFORE UPDATE ON tasks WHEN NEW.state='failed'
        BEGIN SELECT RAISE(ABORT,'offline transition interrupted'); END;",
    );
    assert!(hub.handle_node_disconnect("pc").is_err());
    assert!(hub.storage.list_nodes(true).unwrap().is_empty());
    assert_eq!(
        hub.storage.get_task_state(&id).unwrap(),
        Some(TaskState::Dispatched)
    );
    assert!(repair_pending(&hub).is_err());
    sql(&hub, "DROP TRIGGER reject_disconnect");
    repair_pending(&hub).unwrap();
    let lost = hub.storage.get_task(&id).unwrap().unwrap();
    assert_eq!(lost.state, TaskState::Failed);
    assert_eq!(lost.retry_count, 0);
    assert!(lost.summary.unwrap().contains("outcome unknown"));
    assert_eq!(
        hub.storage.get_task_state(&next).unwrap(),
        Some(TaskState::Cancelled)
    );
    let (tx, rx) = mpsc::channel(3);
    hub.signals
        .insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    hub.mark_node_connected(profile("pc", true)).unwrap();
    let replacement = hub.dispatch_task(guarded_build()).unwrap();
    repair_pending(&hub).unwrap();
    assert_eq!(
        hub.storage.get_task_state(&replacement.task_id).unwrap(),
        Some(TaskState::Dispatched)
    );
    assert!(hub.signals.is_node_connected("pc"));
    assert_eq!(rx.len(), 1);
}

#[test]
fn maintenance_repairs_rejection_with_no_disconnect_and_preserves_other_gates() {
    let (hub, rx) = fixture(1);
    let mut req = build("pc");
    req.requires_approval = true;
    let gate = hub.dispatch_task(req.clone()).unwrap().task_id;
    let independent = hub.dispatch_task(req).unwrap().task_id;
    let waiting = after(&hub, &independent, false);
    let mut fan_in = build("pc");
    fan_in.depends_on = vec![gate.clone(), independent.clone()];
    let blocked = hub.dispatch_task(fan_in).unwrap().task_id;
    let descendant = after(&hub, &blocked, true);
    let pending = || {
        hub.storage
            .pick_reader()
            .prepare(orch_engine::task_queries::DAG_REPAIR_PENDING)
            .unwrap()
            .exists([])
            .unwrap()
    };
    assert!(!pending());
    sql(
        &hub,
        "CREATE TRIGGER fail_skip BEFORE UPDATE ON tasks WHEN OLD.state='blocked_by_dependencies'
        BEGIN SELECT RAISE(ABORT,'skip unavailable'); END;",
    );
    assert!(hub
        .approve_task_internal(
            &gate,
            ApproveTaskRequest {
                approved: false,
                reason: None
            }
        )
        .unwrap_err()
        .contains("task update uncertain"));
    assert!(pending());
    assert!(repair_pending(&hub).is_err());
    sql(&hub, "DROP TRIGGER fail_skip");
    repair_pending(&hub).unwrap();
    assert!(!pending());
    for id in [gate, blocked, descendant] {
        assert_eq!(
            hub.storage.get_task_state(&id).unwrap(),
            Some(TaskState::Cancelled)
        );
    }
    assert_eq!(
        hub.storage.get_task_state(&waiting).unwrap(),
        Some(TaskState::BlockedByDependencies)
    );
    assert!(rx.is_empty());
}

#[test]
fn interrupted_cancellation_rolls_back_before_any_control() {
    let (hub, mut rx) = fixture(2);
    let root = hub.dispatch_task(build("pc")).unwrap();
    let mut req = build("pc");
    req.parent_task_id = Some(root.task_id.clone());
    let child = hub.dispatch_task(req).unwrap();
    rx.try_recv().unwrap();
    rx.try_recv().unwrap();
    for fault in ["ABORT,'child unavailable'", "IGNORE"] {
        sql(
            &hub,
            &format!(
                "CREATE TRIGGER reject_child BEFORE UPDATE ON tasks
          WHEN json_extract(OLD.record_json,'$.req.parent_task_id') IS NOT NULL
          BEGIN SELECT RAISE({fault}); END;"
            ),
        );
        assert!(hub.cancel_task_tree(&root.task_id).is_err());
        for id in [&root.task_id, &child.task_id] {
            assert_eq!(
                hub.storage.get_task(id).unwrap().unwrap().state,
                TaskState::Dispatched
            );
        }
        assert_eq!(
            hub.storage.list_nodes(true).unwrap()[0]
                .metrics
                .active_tasks,
            2
        );
        assert!(rx.is_empty());
        sql(&hub, "DROP TRIGGER reject_child");
    }
    assert!(hub.cancel_task_tree(&root.task_id).unwrap());
    assert!(!hub.cancel_task_tree(&root.task_id).unwrap());
    for id in [root.task_id, child.task_id] {
        assert!(matches!(rx.try_recv(),Ok(HubToNodeFrame::CancelTask{task_id,..}) if task_id==id));
    }
    assert!(rx.try_recv().is_err());
    assert_eq!(
        hub.storage.list_nodes(true).unwrap()[0]
            .metrics
            .active_tasks,
        0
    );
}

#[test]
fn legacy_cancelled_root_still_fences_live_descendants() {
    let (hub, mut rx) = fixture(2);
    let mut root = hub.dispatch_task(build("pc")).unwrap();
    let mut req = build("pc");
    req.parent_task_id = Some(root.task_id.clone());
    let child = hub.dispatch_task(req).unwrap();
    rx.try_recv().unwrap();
    rx.try_recv().unwrap();
    root.state = TaskState::Cancelled;
    hub.storage.upsert_task(&root).unwrap();
    assert!(hub.cancel_task_tree(&root.task_id).unwrap());
    assert!(!hub.cancel_task_tree(&root.task_id).unwrap());
    assert!(
        matches!(rx.try_recv(),Ok(HubToNodeFrame::CancelTask{task_id,..}) if task_id==child.task_id)
    );
    assert!(rx.is_empty());
}

#[test]
fn committed_cancellation_releases_capacity_despite_a_failed_dependency_write() {
    let (hub, mut rx) = fixture(1);
    let root = hub.dispatch_task(build("pc")).unwrap();
    rx.try_recv().unwrap();
    let blocked = after(&hub, &root.task_id, false);
    let unrelated = hub.dispatch_task(build("pc")).unwrap();
    assert_eq!(unrelated.state, TaskState::Queued);
    sql(
        &hub,
        "CREATE TRIGGER stop_skip BEFORE UPDATE ON tasks WHEN OLD.state='blocked_by_dependencies'
        BEGIN SELECT RAISE(ABORT,'private cascade error'); END;",
    );
    let request = TurnActionRequest {
        expected: TurnTarget::from(&root),
        action: TurnAction::Cancel {},
    };
    let err = hub.apply_turn_action(&root.task_id, request).unwrap_err();
    assert_eq!(err.status(), 503);
    assert!(!err.message().contains("private"));
    assert_eq!(
        hub.storage.get_task_state(&root.task_id).unwrap(),
        Some(TaskState::Cancelled)
    );
    assert!(
        matches!(rx.try_recv(),Ok(HubToNodeFrame::CancelTask{task_id,..}) if task_id==root.task_id)
    );
    sql(&hub, "DROP TRIGGER stop_skip");
    repair_pending(&hub).unwrap();
    assert_eq!(
        hub.storage.get_task_state(&blocked).unwrap(),
        Some(TaskState::Cancelled)
    );
    assert_eq!(
        hub.storage.get_task_state(&unrelated.task_id).unwrap(),
        Some(TaskState::Dispatched)
    );
    assert!(
        matches!(rx.try_recv(),Ok(HubToNodeFrame::DispatchTask{task,..}) if task.task_id==unrelated.task_id)
    );
    assert!(rx.is_empty());
}
