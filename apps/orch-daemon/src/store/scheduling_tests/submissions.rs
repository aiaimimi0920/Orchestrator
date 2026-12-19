use super::*;
use orch_engine::submission::{Command, Error};

const KEY: &str = "cd71c6aa552c7989aada906461a90b9f";

fn submit(task: &SubmitTaskRequest) -> Command {
    Command::Submit {
        key: KEY.into(),
        task: Box::new(task.clone()),
    }
}

fn lookup() -> Command {
    Command::Lookup { key: KEY.into() }
}

pub(super) fn fixture() -> (Arc<NativeHubEngine>, mpsc::Receiver<HubToNodeFrame>) {
    let (hub, registry, ..) = open_native_engine(":memory:", "sqlite-submission-fixture").unwrap();
    let (tx, rx) = mpsc::channel(8);
    registry.insert("pc".into(), tx, tokio::sync::oneshot::channel().0);
    hub.storage
        .upsert_node("pc", Some("hash"), &profile("pc", true), 1)
        .unwrap();
    (hub, rx)
}

#[test]
fn replay_reads_the_current_record_without_resending_or_charging_the_lease() {
    let (hub, mut rx) = fixture();
    hub.register_account(RegisterAccountRequest {
        account_id: "pool".into(),
        label: "synthetic".into(),
        provider: AccountProvider::GenericOAuth,
        scopes: vec!["read".into()],
        secret_payload: "fixture-key".into(),
        priority: 1,
        quota_limit: 3,
        quota_window_secs: None,
    })
    .unwrap();
    let mut req = guarded_build();
    req.resource_leases.push(ResourceLeaseRequirement {
        provider: AccountProvider::GenericOAuth,
        scopes: vec!["read".into()],
        preferred_account_label: None,
    });
    let first = hub.task_submission(submit(&req)).unwrap();
    assert!(first.created);
    assert_eq!(first.task.state, TaskState::Dispatched);
    let HubToNodeFrame::DispatchTask { task, .. } = rx.try_recv().unwrap() else {
        panic!()
    };
    assert_eq!(task.task_id, first.task.task_id);
    assert!(!task.granted_leases[0].credential_value.is_empty());
    assert!(first.task.granted_leases[0].credential_value.is_empty());
    let mut current = first.task;
    // Later turns can change the pin and affinity without changing the admission.
    current.req.affinity = AffinityMode::PinLocalOnly;
    current.state = TaskState::Succeeded;
    hub.storage.upsert_task(&current).unwrap();
    hub.storage.delete_node("pc").unwrap();
    for action in [submit(&req), lookup()] {
        let replay = hub.task_submission(action).unwrap();
        assert!(!replay.created);
        assert_eq!(replay.task.task_id, task.task_id);
        assert_eq!(replay.task.state, TaskState::Succeeded);
        assert!(replay.task.granted_leases[0].credential_value.is_empty());
    }
    assert!(matches!(
        hub.task_submission(submit(&current.req)),
        Err(Error::Conflict)
    ));
    assert!(rx.try_recv().is_err());
    assert_eq!(
        hub.storage.get_account("pool").unwrap().unwrap().quota_used,
        1
    );
    assert_eq!(hub.storage.list_recent_tasks(10).unwrap().len(), 1);
}

#[test]
fn failed_preflight_and_aborted_edge_insert_do_not_consume_a_key_or_create_a_task() {
    let (hub, rx) = fixture();
    let mut req = build("pc");
    req.required_tags.push("unsupported".into());
    assert!(matches!(
        hub.task_submission(submit(&req)),
        Err(Error::Rejected(_))
    ));
    assert!(matches!(hub.task_submission(lookup()), Err(Error::Missing)));
    let mut gate = build("pc");
    gate.requires_approval = true;
    let parent = hub.dispatch_task(gate).unwrap();
    req.required_tags.clear();
    req.depends_on = vec![parent.task_id.clone(); 2];
    hub.storage.writer.lock().unwrap().execute_batch(
        "CREATE TRIGGER reject_edge BEFORE INSERT ON task_deps BEGIN SELECT RAISE(ABORT,'fixture'); END"
    ).unwrap();
    assert!(matches!(
        hub.task_submission(submit(&req)),
        Err(Error::Unavailable)
    ));
    assert!(matches!(hub.task_submission(lookup()), Err(Error::Missing)));
    assert_eq!(hub.storage.list_recent_tasks(10).unwrap().len(), 1);
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_edge")
        .unwrap();
    let child = hub.task_submission(submit(&req)).unwrap().task;
    assert_eq!(child.state, TaskState::BlockedByDependencies);
    assert_eq!(
        hub.storage
            .list_blocked_dependents_of(&parent.task_id)
            .unwrap()
            .len(),
        1
    );
    hub.approve_task_internal(
        &parent.task_id,
        ApproveTaskRequest {
            approved: false,
            reason: None,
        },
    )
    .unwrap();
    let replay = hub.task_submission(submit(&req)).unwrap();
    assert_eq!(replay.task.task_id, child.task_id);
    assert_eq!(replay.task.state, TaskState::Cancelled);
    assert_eq!(rx.len(), 0);
}

#[test]
fn admission_precedes_delivery_and_replay_is_not_a_scheduler() {
    let (hub, rx) = fixture();
    hub.storage.writer.lock().unwrap().execute_batch(
        "CREATE TRIGGER fail_delivery BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'fixture'); END"
    ).unwrap();
    let req = build("pc");
    assert!(matches!(
        hub.task_submission(submit(&req)),
        Err(Error::Unavailable)
    ));
    let queued = hub.task_submission(lookup()).unwrap();
    assert_eq!(queued.task.state, TaskState::Queued);
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_delivery")
        .unwrap();
    let replay = hub.task_submission(submit(&req)).unwrap();
    assert_eq!(queued.task.task_id, replay.task.task_id);
    assert!(!replay.created);
    assert_eq!(rx.len(), 0);
    repair_pending(&hub).unwrap();
    assert_eq!(rx.len(), 1);
    let conn = hub.storage.writer.lock().unwrap();
    super::super::submissions::verify_archive(&conn).unwrap();
    conn.execute("DELETE FROM task_submissions", []).unwrap();
    assert!(super::super::submissions::verify_archive(&conn).is_err());
    conn.execute("DROP TABLE task_submissions", []).unwrap();
    assert!(super::super::submissions::initialize(&conn).is_err());
}

#[test]
fn persistent_delivery_error_does_not_spend_quota_on_every_maintenance_pass() {
    let (hub, rx) = fixture();
    hub.register_account(RegisterAccountRequest {
        account_id: "pool".into(),
        label: "synthetic".into(),
        provider: AccountProvider::GenericOAuth,
        scopes: vec!["read".into()],
        secret_payload: "fixture-key".into(),
        priority: 1,
        quota_limit: 10,
        quota_window_secs: None,
    })
    .unwrap();
    let mut req = build("pc");
    req.resource_leases.push(ResourceLeaseRequirement {
        provider: AccountProvider::GenericOAuth,
        scopes: vec!["read".into()],
        preferred_account_label: None,
    });
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_dispatch BEFORE UPDATE ON tasks WHEN NEW.state='dispatched'
         BEGIN SELECT RAISE(ABORT,'persistent delivery error'); END",
        )
        .unwrap();
    assert!(matches!(
        hub.task_submission(submit(&req)),
        Err(Error::Unavailable)
    ));
    let used = || hub.storage.get_account("pool").unwrap().unwrap().quota_used;
    assert_eq!(used(), 1);
    assert!(repair_pending(&hub).is_err());
    assert_eq!(used(), 2);
    for _ in 0..3 {
        repair_pending(&hub).unwrap();
        let replay = hub.task_submission(submit(&req)).unwrap();
        assert_eq!(replay.task.state, TaskState::Queued);
        assert!(replay.task.assigned_node_id.is_none());
        assert!(!replay.created);
    }
    assert_eq!(rx.len(), 0);
    assert_eq!(used(), 2);
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_dispatch")
        .unwrap();
    hub.flush_queued_tasks_for_node("pc").unwrap();
    assert_eq!(rx.len(), 1);
    assert_eq!(used(), 3);
}
