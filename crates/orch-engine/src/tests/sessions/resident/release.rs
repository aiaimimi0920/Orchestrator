use super::*;

#[test]
fn release_commits_before_signal_and_only_exact_exit_proof_finishes_it() {
    let e = setup_engine();
    let task = approved(&e);
    let id = &task.task_id;
    let get = || e.storage.get_task(id).unwrap().unwrap();
    let release = |task: &TaskRecord| {
        e.apply_turn_action(
            id,
            TurnActionRequest {
                expected: TurnTarget::from(task),
                action: TurnAction::Release {},
            },
        )
    };
    assert!(release(&task).is_err());
    e.apply_attempt_update(
        Some("desk-hc"),
        id,
        Some(task.attempt()),
        TaskState::Succeeded,
        Some(0),
        Some("preserved result".into()),
        Some(handle(&task).into()),
        6000,
    )
    .unwrap();
    let success = get();
    let owner = success.completed_resident("desk-hc").unwrap();
    let exit = |node: &str, owner: ResidentIdentity| {
        e.handle_node_frame(node, NodeToHubFrame::ResidentHostExited { owner })
            .unwrap()
    };
    e.signals.frames.borrow_mut().clear();
    exit("desk-hc", owner.clone());
    assert!(get().resident_release().is_none());
    assert!(e.signals.frames.borrow().is_empty());
    let receipt = release(&success).unwrap();
    assert_eq!(
        receipt.target.resident_release,
        Some(ResidentRelease::Requested)
    );
    assert!(matches!(
        release(&success),
        Err(crate::TurnActionError::Conflict)
    ));
    assert!(
        matches!(&e.signals.frames.borrow()[0].1, HubToNodeFrame::ReleaseResident {owner:x} if x==&owner)
    );
    assert!(e
        .continue_task_internal(
            id,
            ContinueTaskRequest {
                message: "late".into()
            }
        )
        .is_err());
    assert!(e.request_terminal_snapshot_internal(id, 80).is_err());
    e.apply_attempt_snapshot("desk-hc", id, Some(task.attempt()), "late".into(), None)
        .unwrap();
    assert!(get().session.unwrap().last_screen.is_none());
    e.signals.frames.borrow_mut().clear();
    exit("other", owner.clone());
    exit(
        "desk-hc",
        ResidentIdentity {
            created_at_ms: owner.created_at_ms + 1,
            ..owner.clone()
        },
    );
    exit(
        "desk-hc",
        ResidentIdentity {
            session_id: format!("hc1:{}", "f".repeat(32)),
            ..owner.clone()
        },
    );
    exit(
        "desk-hc",
        ResidentIdentity {
            attempt: TaskAttempt {
                turn_count: 1,
                retry_count: 0,
            },
            ..owner.clone()
        },
    );
    assert_eq!(get().resident_release(), Some(ResidentRelease::Requested));
    assert!(e.signals.frames.borrow().is_empty());
    let inventory = || {
        e.handle_node_frame(
            "desk-hc",
            NodeToHubFrame::ResidentInventory {
                owners: vec![IdleResident {
                    task_id: id.clone(),
                    session_id: owner.session_id.clone(),
                    completed_turn: 0,
                }],
            },
        )
        .unwrap()
    };
    inventory();
    assert!(
        matches!(&e.signals.frames.borrow()[0].1, HubToNodeFrame::ReleaseResident {owner:x} if x==&owner)
    );
    e.signals.frames.borrow_mut().clear();
    exit("desk-hc", owner.clone());
    let done = get();
    assert_eq!(done.resident_release(), Some(ResidentRelease::HostExited));
    assert_eq!(done.state, TaskState::Succeeded);
    assert_eq!(done.summary, success.summary);
    assert_eq!(done.exit_code, success.exit_code);
    assert!(release(&done).is_err());
    assert!(e
        .continue_task_internal(
            id,
            ContinueTaskRequest {
                message: "late".into()
            }
        )
        .is_err());
    let events = e.storage.get_events(id, 0).unwrap().len();
    exit("desk-hc", owner.clone());
    inventory();
    assert_eq!(e.storage.get_events(id, 0).unwrap().len(), events);
    let sent = e.signals.frames.borrow();
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(
        |(_, frame)| matches!(frame,HubToNodeFrame::ResidentExitRecorded {owner:x} if x==&owner)
    ));
}
