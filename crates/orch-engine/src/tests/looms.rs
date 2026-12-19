use super::*;
use orch_mcp::McpBackend;

#[test]
fn loom_domains_stay_isolated_from_nodes_and_force_non_executable_status() {
    let loom_id = format!("loom-{}", "b".repeat(64));
    let mut inner = IndexedMemInner::default();
    inner.looms.push(LoomDomainEntry {
        loom_id: loom_id.clone(),
        label: "Loom B".into(),
        binding_version: 1,
        enrollment_generation: 1,
        last_enrolled_at: 100,
        state: LoomRegistrationState::Registered,
        uplink_connected: false,
        online: Some(true),
        can_execute: true,
        catalog_state: LoomCatalogState::Unavailable,
        catalog_revision: None,
        published_at_ms: None,
        hosts: vec![],
    });
    let store = IndexedMemStore(RefCell::new(inner));
    let vault = EnvelopeVault::from_master_secret("loom-domain-isolation-test-secret").unwrap();

    // Native mode leaves Loom domains disabled.
    let native_engine = OrchestratorEngine::new(
        store,
        NoopSignals,
        DeterministicClock(Cell::new(10)),
        vault.clone(),
    );
    assert!(!native_engine.supports_loom_domains());
    assert!(native_engine.list_loom_domains().unwrap().is_empty());

    // Account workspace mode exposes Loom domains read-only, never in nodes_list, never executable.
    let mut inner2 = IndexedMemInner::default();
    inner2.looms.push(LoomDomainEntry {
        loom_id: loom_id.clone(),
        label: "Loom B".into(),
        binding_version: 1,
        enrollment_generation: 1,
        last_enrolled_at: 100,
        state: LoomRegistrationState::Registered,
        uplink_connected: false,
        online: Some(true),
        can_execute: true,
        catalog_state: LoomCatalogState::Unavailable,
        catalog_revision: None,
        published_at_ms: None,
        hosts: vec![],
    });
    let cloud_engine = OrchestratorEngine::new(
        IndexedMemStore(RefCell::new(inner2)),
        NoopSignals,
        DeterministicClock(Cell::new(10)),
        vault,
    )
    .with_loom_domains_enabled(true);
    assert!(cloud_engine.list_nodes().unwrap().is_empty());
    let domains = cloud_engine.list_loom_domains().unwrap();
    assert_eq!(domains.len(), 1);
    assert_eq!(domains[0].loom_id, loom_id);
    assert_eq!(domains[0].online, None);
    assert!(!domains[0].can_execute);
}

#[test]
fn non_direct_node_targets_are_rejected_atomically_without_partial_tasks() {
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(10)),
        EnvelopeVault::from_master_secret("loom-target-rejection-test-secret").unwrap(),
    )
    .with_loom_domains_enabled(true);

    for kind in [TaskTargetKind::LoomDirected, TaskTargetKind::LoomDelegated] {
        let req = SubmitTaskRequest {
            title: "Unsupported Loom target".into(),
            target_kind: kind,
            project_id: None,
            pinned_node_id: None,
            affinity: AffinityMode::AnyCapable,
            required_os: None,
            required_tags: vec![],
            payload: TaskPayload::BuildTest {
                command: "echo".into(),
                args: vec![],
                env: BTreeMap::new(),
            },
            resource_leases: vec![],
            depends_on: vec![],
            parent_task_id: None,
            requires_approval: false,
            max_retries: 0,
            retry_on_disconnect: true,
            timeout_secs: None,
        };
        assert!(engine.submit_task_with_workflow(req.clone(), None).is_err());
        let mut existing = engine
            .submit_task_with_workflow(
                SubmitTaskRequest {
                    target_kind: TaskTargetKind::DirectNode,
                    requires_approval: true,
                    ..req.clone()
                },
                None,
            )
            .unwrap();
        existing.req.target_kind = kind;
        assert!(engine
            .route_and_dispatch_existing(&mut existing, &[])
            .unwrap_err()
            .contains("Loom target"));
        assert!(existing.assigned_node_id.is_none());

        let dag = SubmitWorkflowDagRequest {
            workflow_name: "mixed-dag".into(),
            steps: vec![
                WorkflowStepSpec {
                    step_key: "first".into(),
                    after_steps: vec![],
                    task: SubmitTaskRequest {
                        target_kind: TaskTargetKind::DirectNode,
                        ..req.clone()
                    },
                },
                WorkflowStepSpec {
                    step_key: "second".into(),
                    after_steps: vec!["first".into()],
                    task: req,
                },
            ],
        };
        assert!(engine.submit_workflow_dag_internal(dag).is_err());
    }
    let persisted = engine.storage.list_recent_tasks(10).unwrap();
    assert_eq!(persisted.len(), 2);
    assert!(persisted
        .iter()
        .all(|t| t.req.target_kind == TaskTargetKind::DirectNode
            && t.state == TaskState::AwaitingApproval));
}
