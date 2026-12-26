use super::*;

#[test]
fn cloud_queue_waits_for_return_channel_and_live_capacity() {
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(1000)),
        EnvelopeVault::from_master_secret("heartbeat-test-master-secret").unwrap(),
    );
    let id = "orch-cloud-muse_vm-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-test";
    let profile: NodeProfile = serde_json::from_value(serde_json::json!({
        "node_id":id,"display_name":"test","os":"linux","tags":[],"agents":[],"apps":[],
        "workspaces":[{"project_id":"build","root_path":"/build","is_primary_worktree":false}],
        "lan":{"lan_segment_id":"test","local_ips":[]},"metrics":NodeMetrics::default(),
        "online":false,"last_heartbeat_ms":1
    }))
    .unwrap();
    engine
        .storage
        .upsert_node(id, Some("hash"), &profile, 1)
        .unwrap();
    let submit = |mem| {
        let req = serde_json::from_value(serde_json::json!({
            "title":"queued","project_id":"build","pinned_node_id":id,
            "required_tags":[format!("orch:capacity:100:{mem}:1:1")],
            "payload":{"kind":"build_test","command":"echo","args":[],"env":{}}
        }))
        .unwrap();
        let t = engine.submit_task_with_workflow(req, None).unwrap();
        assert_eq!(t.state, TaskState::AwaitingApproval);
        let approved = engine
            .approve_task_internal(
                &t.task_id,
                ApproveTaskRequest {
                    approved: true,
                    reason: None,
                },
            )
            .unwrap();
        assert_eq!(approved.state, TaskState::Queued);
        t.task_id
    };
    let small = submit(1);
    let large = submit(8192);
    let state = |id: &str| engine.storage.get_task(id).unwrap().unwrap().state;
    engine.mark_node_connected(profile.clone()).unwrap();
    engine.flush_queued_tasks_for_node(id).unwrap();
    assert_eq!(state(&small), TaskState::Queued);
    let beat = |free_mem_mib| {
        engine
            .update_heartbeat(
                id,
                NodeMetrics {
                    free_mem_mib,
                    ..Default::default()
                },
                profile.workspaces.clone(),
                0,
            )
            .unwrap()
    };
    beat(4096);
    assert_eq!(state(&small), TaskState::Dispatched);
    assert_eq!(state(&large), TaskState::Queued);
    beat(8192);
    assert_eq!(state(&large), TaskState::Dispatched);
}

#[test]
fn undelivered_task_keeps_its_assignment_but_not_its_slot() {
    struct Signals(Cell<bool>);
    impl NodeSignalSink for Signals {
        fn is_node_connected(&self, _: &str) -> bool {
            true
        }
        fn send_to_node(&self, _: &str, _: HubToNodeFrame) -> bool {
            self.0.get()
        }
    }
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        Signals(Cell::new(false)),
        DeterministicClock(Cell::new(1000)),
        EnvelopeVault::from_master_secret("delivery-test-master-secret").unwrap(),
    );
    let profile = NodeProfile {
        node_id: "pc".into(),
        display_name: "pc".into(),
        os: OsFamily::Windows,
        tags: vec![],
        agents: vec![],
        apps: vec![],
        workspaces: vec![],
        lan: LanFingerprint {
            lan_segment_id: "test".into(),
            local_ips: vec![],
            peer_probe_port: None,
            project_origin_id: None,
        },
        metrics: NodeMetrics::default(),
        online: true,
        last_heartbeat_ms: 0,
    };
    engine
        .storage
        .upsert_node("pc", Some("hash"), &profile, 0)
        .unwrap();
    engine
        .update_heartbeat("pc", NodeMetrics::default(), vec![], u64::MAX)
        .unwrap();
    let node = || {
        engine
            .storage
            .get_node_with_token_hash("pc")
            .unwrap()
            .unwrap()
            .1
    };
    assert_eq!(node().last_heartbeat_ms, engine.clock.0.get());
    let req = serde_json::from_value(serde_json::json!({"title":"run","payload":{"kind":"build_test","command":"echo","args":[],"env":{}}})).unwrap();
    let task = engine.submit_task_with_workflow(req, None).unwrap();
    let saved = || engine.storage.get_task(&task.task_id).unwrap().unwrap();
    assert_eq!(task.state, TaskState::Queued);
    assert_eq!(saved().assigned_node_id.as_deref(), Some("pc"));
    assert_eq!(node().metrics.active_tasks, 0);
    assert_eq!(engine.drain_pending_queue().unwrap(), 0);
    engine.flush_queued_tasks_for_node("pc").unwrap();
    assert_eq!(node().metrics.active_tasks, 0);
    engine.signals.0.set(true);
    engine.flush_queued_tasks_for_node("pc").unwrap();
    assert_eq!(saved().state, TaskState::Dispatched);
    assert_eq!(saved().retry_count, 0);
    assert_eq!(node().metrics.active_tasks, 1);
}

#[test]
fn burst_dispatch_respects_live_max_concurrency_and_protects_terminal_cancel() {
    let vault = EnvelopeVault::from_master_secret("perf-bench-master-secret-2026").unwrap();
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(1_000)),
        vault,
    );

    let make_node = |id: &str, max_conc: u32, owns_proj: bool| NodeProfile {
        node_id: id.into(),
        display_name: id.into(),
        os: OsFamily::Windows,
        tags: vec!["rust".into()],
        agents: vec![],
        apps: vec![],
        workspaces: if owns_proj {
            vec![WorkspaceDescriptor {
                project_id: "ProjX".into(),
                root_path: "/tmp/projx".into(),
                is_primary_worktree: true,
                git_branch: None,
                lan_git_url: None,
            }]
        } else {
            vec![]
        },
        lan: LanFingerprint {
            lan_segment_id: "lan-192.168.1.0/24".into(),
            local_ips: vec!["192.168.1.10".into()],
            peer_probe_port: None,
            project_origin_id: None,
        },
        metrics: NodeMetrics {
            max_concurrency: max_conc,
            ..NodeMetrics::default()
        },
        online: true,
        last_heartbeat_ms: 1_000,
    };

    engine
        .storage
        .upsert_node(
            "pc-primary",
            Some("h1"),
            &make_node("pc-primary", 2, true),
            1_000,
        )
        .unwrap();
    engine
        .storage
        .upsert_node(
            "pc-peer",
            Some("h2"),
            &make_node("pc-peer", 4, false),
            1_000,
        )
        .unwrap();

    let submit_one = |i: usize| {
        engine
            .submit_task_with_workflow(
                SubmitTaskRequest {
                    title: format!("Burst #{i}"),
                    target_kind: Default::default(),
                    project_id: Some("ProjX".into()),
                    pinned_node_id: None,
                    affinity: AffinityMode::PreferLocal,
                    required_os: None,
                    required_tags: vec![],
                    payload: TaskPayload::BuildTest {
                        command: "cargo".into(),
                        args: vec!["check".into()],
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
                None,
            )
            .unwrap()
    };

    // First 2 burst tasks saturate `pc-primary` (`max_concurrency = 2`), 3rd task spills immediately to `pc-peer`!
    let t1 = submit_one(1);
    let t2 = submit_one(2);
    let t3 = submit_one(3);
    assert_eq!(t1.assigned_node_id.as_deref(), Some("pc-primary"));
    assert_eq!(t2.assigned_node_id.as_deref(), Some("pc-primary"));
    assert_eq!(
        t3.assigned_node_id.as_deref(),
        Some("pc-peer"),
        "3rd concurrent burst task must spill over to peer once primary reaches max_concurrency=2"
    );

    // Completing t1 frees 1 slot on `pc-primary` -> next task routes back to `pc-primary`!
    engine
        .apply_task_state_update(
            Some("pc-primary"),
            &t1.task_id,
            TaskState::Succeeded,
            Some(0),
            None,
            None,
            2_000,
        )
        .unwrap();
    let t4 = submit_one(4);
    assert_eq!(t4.assigned_node_id.as_deref(), Some("pc-primary"));

    // Spoofed/stale update from wrong node MUST be ignored!
    engine
        .apply_task_state_update(
            Some("pc-peer"),
            &t4.task_id,
            TaskState::Failed,
            Some(99),
            Some("spoofed".into()),
            None,
            2_500,
        )
        .unwrap();
    assert_eq!(
        engine.storage.get_task(&t4.task_id).unwrap().unwrap().state,
        TaskState::Dispatched,
        "spoofed state update from non-owner node must be ignored"
    );

    // Terminal task cannot be overwritten to Cancelled
    assert!(!orch_mcp::McpBackend::cancel_task(&engine, &t1.task_id).unwrap());
    assert_eq!(
        engine.storage.get_task(&t1.task_id).unwrap().unwrap().state,
        TaskState::Succeeded
    );
}

#[test]
fn elastic_fifo_queue_parks_saturated_tasks_and_auto_drains_on_completion() {
    let vault = EnvelopeVault::from_master_secret("perf-bench-master-secret-2026").unwrap();
    let engine = OrchestratorEngine::new(
        IndexedMemStore::default(),
        NoopSignals,
        DeterministicClock(Cell::new(1_000)),
        vault,
    );

    let solo = NodeProfile {
        node_id: "solo-pc".into(),
        display_name: "solo-pc".into(),
        os: OsFamily::Linux,
        tags: vec!["rust".into()],
        agents: vec![],
        apps: vec![],
        workspaces: vec![],
        lan: LanFingerprint {
            lan_segment_id: String::new(),
            local_ips: vec!["10.0.0.2".into()],
            peer_probe_port: None,
            project_origin_id: None,
        },
        metrics: NodeMetrics {
            max_concurrency: 2,
            ..NodeMetrics::default()
        },
        online: true,
        last_heartbeat_ms: 1_000,
    };
    engine
        .storage
        .upsert_node("solo-pc", Some("h"), &solo, 1_000)
        .unwrap();

    let mk_req = |title: &str, tags: Vec<String>| SubmitTaskRequest {
        title: title.into(),
        target_kind: Default::default(),
        project_id: None,
        pinned_node_id: None,
        affinity: AffinityMode::AnyCapable,
        required_os: None,
        required_tags: tags,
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

    // Impossible tag still fails fast (`422`) instead of queueing forever
    assert!(engine
        .submit_task_with_workflow(mk_req("impossible", vec!["quantum-asic".into()]), None)
        .is_err());

    // Submit 4 valid tasks onto a 2-slot node -> 2 Dispatched immediately, 2 parked in Queued!
    engine.clock.0.set(1_001);
    let a = engine
        .submit_task_with_workflow(mk_req("A", vec!["rust".into()]), None)
        .unwrap();
    engine.clock.0.set(1_002);
    let b = engine
        .submit_task_with_workflow(mk_req("B", vec!["rust".into()]), None)
        .unwrap();
    engine.clock.0.set(1_003);
    let c = engine
        .submit_task_with_workflow(mk_req("C", vec!["rust".into()]), None)
        .unwrap();
    engine.clock.0.set(1_004);
    let d = engine
        .submit_task_with_workflow(mk_req("D", vec!["rust".into()]), None)
        .unwrap();

    assert_eq!(a.state, TaskState::Dispatched);
    assert_eq!(b.state, TaskState::Dispatched);
    assert_eq!(c.state, TaskState::Queued);
    assert_eq!(d.state, TaskState::Queued);

    // Finishing `a` frees 1 slot -> `c` automatically drains into `Dispatched`!
    engine
        .apply_task_state_update(
            Some("solo-pc"),
            &a.task_id,
            TaskState::Succeeded,
            Some(0),
            None,
            None,
            2_000,
        )
        .unwrap();
    assert_eq!(
        engine.storage.get_task(&c.task_id).unwrap().unwrap().state,
        TaskState::Dispatched
    );
    assert_eq!(
        engine.storage.get_task(&d.task_id).unwrap().unwrap().state,
        TaskState::Queued
    );

    // Finishing `b` frees 1 slot -> `d` automatically drains into `Dispatched`!
    engine
        .apply_task_state_update(
            Some("solo-pc"),
            &b.task_id,
            TaskState::Succeeded,
            Some(0),
            None,
            None,
            3_000,
        )
        .unwrap();
    assert_eq!(
        engine.storage.get_task(&d.task_id).unwrap().unwrap().state,
        TaskState::Dispatched
    );
}
