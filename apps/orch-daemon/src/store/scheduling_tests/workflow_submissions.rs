use super::{submissions::fixture, *};
use orch_engine::{submission::Error, workflow_submission::Command};

const KEY: &str = "0123456789abcdef0123456789abcdef";

fn dag() -> SubmitWorkflowDagRequest {
    let task = build("pc");
    serde_json::from_value(json!({"workflow_name":"三路并行","steps":[
        {"step_key":"join","after_steps":["a"," b ","a"],"task":task},
        {"step_key":"c","task":task},
        {"step_key":" b ","task":task},
        {"step_key":"a","task":task},
        {"step_key":"gate","after_steps":["join"],"task":task}
    ]}))
    .unwrap()
}

fn submit(workflow: SubmitWorkflowDagRequest) -> Command {
    Command::Submit {
        key: KEY.into(),
        workflow,
    }
}

fn lookup() -> Command {
    Command::Lookup { key: KEY.into() }
}

#[test]
fn rejected_late_edge_rolls_back_every_root_before_any_dispatch_even_unkeyed() {
    let (hub, rx) = fixture();
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_late_edge BEFORE INSERT ON task_deps WHEN
            (SELECT count(*) FROM task_deps)=2 BEGIN SELECT RAISE(ABORT,'third edge'); END",
        )
        .unwrap();
    assert!(matches!(
        hub.workflow_submission(submit(dag())),
        Err(Error::Unavailable)
    ));
    assert!(matches!(
        hub.workflow_submission(lookup()),
        Err(Error::Missing)
    ));
    assert!(matches!(
        hub.unkeyed_workflow(dag()),
        Err(Error::UnconfirmedWorkflow)
    ));
    assert!(hub.list_tasks(10).unwrap().is_empty());
    assert_eq!(rx.len(), 0);
    {
        let conn = hub.storage.writer.lock().unwrap();
        for table in ["task_deps", "task_events", "workflow_submissions"] {
            assert!(!conn
                .prepare(&format!("SELECT 1 FROM {table}"))
                .unwrap()
                .exists([])
                .unwrap());
        }
        conn.execute_batch("DROP TRIGGER reject_late_edge").unwrap();
    }
    let result = hub.workflow_submission(submit(dag())).unwrap();
    assert!(result.created);
    let ids = &result.workflow.step_task_ids;
    let states: Vec<_> = result.workflow.tasks.iter().map(|t| t.state).collect();
    use TaskState::*;
    assert_eq!(
        states,
        [
            Dispatched,
            Dispatched,
            Queued,
            BlockedByDependencies,
            BlockedByDependencies
        ]
    );
    assert_eq!(
        result.workflow.tasks[3].req.depends_on,
        [ids["a"].clone(), ids["b"].clone()]
    );
    assert_eq!(rx.len(), 2);
    let mut changed = dag();
    changed.steps[0].after_steps.pop();
    assert!(matches!(
        hub.workflow_submission(submit(changed)),
        Err(Error::Conflict)
    ));
    let mut changed = dag();
    changed.steps[1].task.max_retries = 1;
    assert!(matches!(
        hub.workflow_submission(submit(changed)),
        Err(Error::Conflict)
    ));
    hub.cancel_task(&ids["a"]).unwrap();
    let after = rx.len();
    for action in [submit(dag()), lookup()] {
        let replay = hub.workflow_submission(action).unwrap();
        assert!(!replay.created);
        assert_eq!(replay.workflow.step_task_ids, *ids);
        assert_eq!(replay.workflow.tasks[0].task_id, ids["a"]);
        assert_eq!(replay.workflow.tasks[4].state, Cancelled);
    }
    assert_eq!(rx.len(), after);
    assert_eq!(hub.list_tasks(10).unwrap().len(), 5);
}

#[test]
fn admission_is_complete_when_second_delivery_fails_and_lookup_never_resumes_it() {
    let (hub, rx) = fixture();
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER stop_delivery BEFORE UPDATE ON tasks WHEN NEW.state='dispatched'
         AND EXISTS (SELECT 1 FROM tasks WHERE state='dispatched')
         BEGIN SELECT RAISE(ABORT,'fixture'); END",
        )
        .unwrap();
    assert!(matches!(
        hub.workflow_submission(submit(dag())),
        Err(Error::Unavailable)
    ));
    let original = hub.workflow_submission(lookup()).unwrap().workflow;
    assert_eq!(original.tasks.len(), 5);
    assert_eq!(original.tasks[0].state, TaskState::Dispatched);
    assert_eq!(original.tasks[1].state, TaskState::Queued);
    assert_eq!(original.tasks[4].state, TaskState::BlockedByDependencies);
    hub.storage
        .writer
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER stop_delivery")
        .unwrap();
    let replay = hub.workflow_submission(submit(dag())).unwrap();
    assert!(!replay.created);
    assert_eq!(replay.workflow.workflow_id, original.workflow_id);
    assert_eq!(rx.len(), 1);
    repair_pending(&hub).unwrap();
    assert_eq!(rx.len(), 2);
    repair_pending(&hub).unwrap();
    assert_eq!(rx.len(), 2);
    let restored = hub.workflow_submission(lookup()).unwrap().workflow;
    assert_eq!(restored.tasks[1].state, TaskState::Dispatched);
    assert_eq!(restored.tasks[2].state, TaskState::Queued);
    assert!(restored.tasks[2].score_breakdown.is_some());
    let conn = hub.storage.writer.lock().unwrap();
    use super::super::submissions::{initialize, verify_archive};
    verify_archive(&conn).unwrap();
    conn.execute_batch("SAVEPOINT edges; DELETE FROM task_deps")
        .unwrap();
    assert!(verify_archive(&conn).is_err());
    conn.execute_batch("ROLLBACK TO edges; RELEASE edges")
        .unwrap();
    verify_archive(&conn).unwrap();
    conn.execute(
        "UPDATE workflow_submissions SET steps_json=json_remove(steps_json,'$[4]')",
        [],
    )
    .unwrap();
    assert!(verify_archive(&conn).is_err());
    conn.execute("DELETE FROM workflow_submissions", [])
        .unwrap();
    assert!(verify_archive(&conn).is_err());
    conn.execute("DROP TABLE workflow_submissions", []).unwrap();
    assert!(initialize(&conn).is_err());
}

#[test]
fn initial_receipt_reflects_cascades_during_planning_and_lease_preparation() {
    let (hub, rx) = fixture();
    let mut workflow = dag();
    let mut external = build("pc");
    external.requires_approval = true;
    let cancelled = hub.dispatch_task(external).unwrap();
    hub.cancel_task(&cancelled.task_id).unwrap();
    workflow.steps[1].task.depends_on = vec![cancelled.task_id; 2];
    workflow.steps.push(WorkflowStepSpec {
        step_key: "after-c".into(),
        after_steps: vec!["c".into()],
        task: build("pc"),
    });
    workflow.steps[3]
        .task
        .resource_leases
        .push(ResourceLeaseRequirement {
            provider: AccountProvider::GenericOAuth,
            scopes: vec!["read".into()],
            preferred_account_label: None,
        });
    let receipt = hub.workflow_submission(submit(workflow.clone())).unwrap();
    let replay = hub.workflow_submission(submit(workflow)).unwrap();
    assert_eq!(
        serde_json::to_value(&receipt.workflow).unwrap(),
        serde_json::to_value(&replay.workflow).unwrap()
    );
    let ids = &receipt.workflow.step_task_ids;
    let state = |key: &str| hub.storage.get_task_state(&ids[key]).unwrap().unwrap();
    for key in ["c", "after-c", "join", "gate"] {
        assert_eq!(state(key), TaskState::Cancelled);
    }
    assert_eq!(state("a"), TaskState::Failed);
    assert_eq!(state("b"), TaskState::Dispatched);
    assert_eq!(rx.len(), 1);
}
