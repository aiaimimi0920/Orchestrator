use super::*;

fn engine() -> OrchestratorEngine<IndexedMemStore, NoopSignals, DeterministicClock> {
    OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(1000)),
        EnvelopeVault::from_master_secret("workflow-regression-test-secret").unwrap(),
    )
}

fn step(key: &str, parents: &[&str]) -> WorkflowStepSpec {
    WorkflowStepSpec {
        step_key: key.into(),
        after_steps: parents.iter().map(|s| s.to_string()).collect(),
        task: SubmitTaskRequest {
            title: key.into(),
            target_kind: Default::default(),
            payload: TaskPayload::BuildTest {
                command: "echo".into(),
                args: vec![],
                env: BTreeMap::new(),
            },
            requires_approval: true,
            project_id: None,
            pinned_node_id: None,
            affinity: AffinityMode::AnyCapable,
            required_os: None,
            required_tags: vec![],
            resource_leases: vec![],
            depends_on: vec![],
            parent_task_id: None,
            max_retries: 0,
            retry_on_disconnect: true,
            timeout_secs: None,
        },
    }
}

fn workflow(steps: Vec<WorkflowStepSpec>) -> SubmitWorkflowDagRequest {
    SubmitWorkflowDagRequest {
        workflow_name: "regression".into(),
        steps,
    }
}

#[test]
fn padded_step_key_resolves_to_the_validated_task() {
    let result = engine()
        .submit_workflow_dag_internal(workflow(vec![step(" build ", &[])]))
        .unwrap();
    assert_eq!(result.step_task_ids["build"], result.tasks[0].task_id);
}

#[test]
fn canonical_parent_edges_are_unique_and_keep_topological_order() {
    let result = engine()
        .submit_workflow_dag_internal(workflow(vec![
            step("join", &[" b ", "a", "b"]),
            step("b", &[]),
            step("a", &[]),
        ]))
        .unwrap();
    let titles: Vec<_> = result.tasks.iter().map(|t| t.req.title.as_str()).collect();
    assert_eq!(titles, ["a", "b", "join"]);
    assert_eq!(
        result.tasks[2].req.depends_on,
        [
            result.step_task_ids["b"].clone(),
            result.step_task_ids["a"].clone()
        ]
    );
    assert_eq!(result.tasks[2].state, TaskState::BlockedByDependencies);
}

#[test]
fn failed_upstream_beats_pending_regardless_of_input_order() {
    let engine = engine();
    let roots = engine
        .submit_workflow_dag_internal(workflow(vec![step("pending", &[]), step("failed", &[])]))
        .unwrap();
    let pending = &roots.step_task_ids["pending"];
    let failed = &roots.step_task_ids["failed"];
    engine.cancel_task(failed).unwrap();
    for deps in [[pending, failed], [failed, pending]] {
        let mut task = step("join", &[]).task;
        task.depends_on = deps.into_iter().cloned().collect();
        let join = engine.dispatch_task(task).unwrap();
        assert_eq!(join.state, TaskState::Cancelled);
        assert!(join.summary.unwrap().contains(failed));
    }
}

#[test]
fn unknown_upstream_is_not_masked_by_a_pending_or_cancelled_task() {
    let engine = engine();
    let parent = engine.dispatch_task(step("parent", &[]).task).unwrap();
    for cancel in [false, true] {
        if cancel {
            engine.cancel_task(&parent.task_id).unwrap();
        }
        let mut task = step("join", &[]).task;
        task.depends_on = vec![parent.task_id.clone(), "missing-task".into()];
        let error = engine.dispatch_task(task).unwrap_err();
        assert!(error.contains("missing-task"), "{error}");
        assert_eq!(engine.list_tasks(10).unwrap().len(), 1);
    }
}

#[test]
fn unknown_external_dependency_in_last_step_creates_no_workflow_tasks() {
    let engine = engine();
    let mut last = step("last", &["first"]);
    last.task.depends_on.push("unknown-external-id".into());
    let error = engine
        .submit_workflow_dag_internal(workflow(vec![step("first", &[]), last]))
        .unwrap_err();
    assert!(error.contains("unknown-external-id"), "{error}");
    assert!(engine.list_tasks(10).unwrap().is_empty());
}

#[test]
fn malformed_parent_in_late_step_never_starts_earlier_steps() {
    let engine = engine();
    for pid in ["missing-parent", "   "] {
        let mut last = step("last", &["first"]);
        last.task.parent_task_id = Some(pid.into());
        let error = engine
            .submit_workflow_dag_internal(workflow(vec![step("first", &[]), last]))
            .unwrap_err();
        assert!(error.contains("parent_task_id"), "{error}");
        assert!(engine.list_tasks(10).unwrap().is_empty());
    }
}

#[test]
fn impossible_late_root_does_not_leave_an_earlier_approval() {
    let engine = engine();
    let mut last = step("z", &[]);
    last.task.requires_approval = false;
    let error = engine
        .submit_workflow_dag_internal(workflow(vec![step("a", &[]), last]))
        .unwrap_err();
    assert!(error.contains("step 'z'"), "{error}");
    assert!(engine.list_tasks(10).unwrap().is_empty());
}

#[test]
fn parent_id_is_stored_as_validated_and_cancellation_reaches_children() {
    let engine = engine();
    let parent = engine.dispatch_task(step("parent", &[]).task).unwrap();
    let mut child = step("child", &[]).task;
    child.parent_task_id = Some(format!("  {}  ", parent.task_id));
    let child = engine.dispatch_task(child).unwrap();
    assert_eq!(child.req.parent_task_id.as_ref(), Some(&parent.task_id));
    assert!(engine.cancel_task(&parent.task_id).unwrap());
    assert_eq!(
        engine.storage.get_task_state(&child.task_id).unwrap(),
        Some(TaskState::Cancelled)
    );
}

#[test]
fn unlocked_step_without_a_worker_waits_in_the_recoverable_queue() {
    let engine = engine();
    let mut build = step("build", &["gate"]);
    build.task.requires_approval = false;
    let result = engine
        .submit_workflow_dag_internal(workflow(vec![
            step("gate", &[]),
            build,
            step("verify", &["build"]),
        ]))
        .unwrap();
    let ids = result.step_task_ids;
    let state = |key: &str| engine.storage.get_task_state(&ids[key]).unwrap().unwrap();
    engine
        .apply_task_state_update(
            None,
            &ids["gate"],
            TaskState::Succeeded,
            None,
            None,
            None,
            2000,
        )
        .unwrap();
    assert_eq!(state("build"), TaskState::Queued);
    assert_eq!(state("verify"), TaskState::BlockedByDependencies);
    assert_eq!(engine.drain_pending_queue().unwrap(), 0);
    let node = NodeProfile {
        node_id: "new".into(),
        display_name: "new".into(),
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
        metrics: NodeMetrics::default(),
        online: true,
        last_heartbeat_ms: 0,
    };
    engine.mark_node_connected(node).unwrap();
    engine.flush_queued_tasks_for_node("new").unwrap();
    assert_eq!(state("build"), TaskState::Dispatched);
    engine
        .apply_task_state_update(
            Some("new"),
            &ids["build"],
            TaskState::Succeeded,
            None,
            None,
            None,
            2100,
        )
        .unwrap();
    assert_eq!(state("verify"), TaskState::AwaitingApproval);
}

#[test]
fn successful_wakeup_cascades_a_previously_persisted_sibling_failure() {
    let engine = engine();
    let result = engine
        .submit_workflow_dag_internal(workflow(vec![
            step("a", &[]),
            step("b", &[]),
            step("join", &["a", "b"]),
            step("tail", &["join"]),
        ]))
        .unwrap();
    let ids = result.step_task_ids;
    // A previously persisted failure whose notification was not observed.
    let mut failed = engine.get_task(&ids["b"]).unwrap().unwrap();
    failed.state = TaskState::Failed;
    engine.storage.upsert_task(&failed).unwrap();
    engine
        .apply_task_state_update(
            None,
            &ids["a"],
            TaskState::Succeeded,
            None,
            None,
            None,
            2000,
        )
        .unwrap();
    for key in ["join", "tail"] {
        assert_eq!(
            engine.get_task(&ids[key]).unwrap().unwrap().state,
            TaskState::Cancelled
        );
    }
}
