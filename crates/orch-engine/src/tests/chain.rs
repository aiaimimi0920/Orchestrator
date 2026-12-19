use super::*;

#[test]
fn forty_step_chain_advances_with_2000_background_tasks_and_reaps_stale_nodes() {
    let vault = EnvelopeVault::from_master_secret("perf-bench-master-secret-2026").unwrap();
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(1_000)),
        vault,
    );

    engine
        .storage
        .upsert_node(
            "pc-1",
            Some("hash"),
            &NodeProfile {
                node_id: "pc-1".into(),
                display_name: "pc-1".into(),
                os: OsFamily::Windows,
                tags: vec!["rust".into()],
                agents: vec![AgentKind::Codex],
                apps: vec![],
                workspaces: vec![],
                lan: LanFingerprint {
                    lan_segment_id: "lan".into(),
                    local_ips: vec!["192.168.1.2".into()],
                    peer_probe_port: None,
                    project_origin_id: None,
                },
                metrics: NodeMetrics::default(),
                online: true,
                last_heartbeat_ms: 1000,
            },
            1000,
        )
        .unwrap();

    for i in 0..2000 {
        let tid = format!("hist_{i}");
        engine
            .storage
            .upsert_task(&TaskRecord {
                task_id: tid,
                workflow_id: None,
                req: SubmitTaskRequest {
                    title: "Historical".into(),
                    target_kind: Default::default(),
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
                },
                state: TaskState::Succeeded,
                assigned_node_id: Some("pc-1".into()),
                sync_plan: None,
                score_breakdown: None,
                granted_leases: vec![],
                retry_count: 0,
                session: None,
                created_at_ms: 1,
                updated_at_ms: 1,
                exit_code: Some(0),
                summary: None,
            })
            .unwrap();
    }

    let mut steps = Vec::new();
    for idx in 0..40 {
        steps.push(WorkflowStepSpec {
            step_key: format!("s{idx}"),
            after_steps: if idx == 0 {
                vec![]
            } else {
                vec![format!("s{}", idx - 1)]
            },
            task: SubmitTaskRequest {
                title: format!("Step {idx}"),
                target_kind: Default::default(),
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
            },
        });
    }

    let start = std::time::Instant::now();
    let wf = engine
        .submit_workflow_dag_internal(SubmitWorkflowDagRequest {
            workflow_name: "40-step-chain".into(),
            steps,
        })
        .unwrap();

    for idx in 0..40 {
        let tid = &wf.step_task_ids[&format!("s{idx}")];
        let cur = engine.storage.get_task(tid).unwrap().unwrap();
        assert_eq!(cur.state, TaskState::Dispatched);
        engine
            .apply_task_state_update(
                Some("pc-1"),
                tid,
                TaskState::Succeeded,
                Some(0),
                None,
                None,
                2000 + idx as u64,
            )
            .unwrap();
    }
    assert!(start.elapsed().as_millis() < 200);

    // Stale heartbeat reaper verification
    engine.clock.0.set(500_000);
    let reaped = engine.reap_stale_nodes(60_000).unwrap();
    assert_eq!(reaped, 1);
    assert!(engine.storage.list_nodes(true).unwrap().is_empty());
}
