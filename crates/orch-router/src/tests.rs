use super::*;
use orch_protocol::*;
use std::collections::BTreeMap;

#[test]
fn resource_limits_rechecked_at_dispatch_and_cannot_be_spoofed_by_tags() {
    let mut n = sample_node("pc", OsFamily::Linux, "lan", "10.0.0.1", 70., Some("build"));
    n.metrics.active_tasks = 2;
    let mut req = base_req(Some("build"));
    for (spec, potential, now) in [
        ("70:16384:200:2", true, true),
        ("69:1:1:1", true, false),
        ("100:16385:1:1", true, false),
        ("100:1:201:1", true, false),
        ("100:1:1:3", true, false),
        ("100:1:1:0", false, false),
        ("101:1:1:1", false, false),
        ("100:1:1:1:1", false, false),
    ] {
        req.required_tags = vec![format!("orch:capacity:{spec}")];
        n.tags = req.required_tags.clone();
        assert_eq!(eligible(&n, &req, Availability::Potential, 1), potential);
        assert_eq!(eligible(&n, &req, Availability::Now, 1), now);
    }
}

fn sample_node(
    id: &str,
    os: OsFamily,
    lan_seg: &str,
    ip: &str,
    cpu: f32,
    primary_proj: Option<&str>,
) -> NodeProfile {
    let mut workspaces = Vec::new();
    if let Some(p) = primary_proj {
        workspaces.push(WorkspaceDescriptor {
            project_id: p.to_string(),
            root_path: format!("/projects/{p}"),
            is_primary_worktree: true,
            git_branch: Some("main".into()),
            lan_git_url: Some(format!("ssh://{ip}/projects/{p}")),
        });
    }
    NodeProfile {
        node_id: id.to_string(),
        display_name: id.to_string(),
        os,
        tags: vec!["rust".into(), "node".into()],
        agents: vec![
            AgentKind::Codex,
            AgentKind::ClaudeCode,
            AgentKind::GeminiCli,
        ],
        apps: vec![LocalAppDescriptor {
            app_id: "loom".into(),
            display_name: "Loom".into(),
            protocol: AppTriggerProtocol::LoomHttp,
            healthy: true,
        }],
        workspaces,
        lan: LanFingerprint {
            lan_segment_id: lan_seg.to_string(),
            local_ips: vec![ip.to_string()],
            peer_probe_port: Some(4891),
            project_origin_id: None,
        },
        metrics: NodeMetrics {
            cpu_usage_pct: cpu,
            free_mem_mib: 16384,
            free_disk_gib: 200,
            active_tasks: 0,
            max_concurrency: 4,
        },
        online: true,
        last_heartbeat_ms: 1_000,
    }
}

fn base_req(project_id: Option<&str>) -> SubmitTaskRequest {
    SubmitTaskRequest {
        title: "Test".into(),
        target_kind: Default::default(),
        project_id: project_id.map(str::to_string),
        pinned_node_id: None,
        affinity: AffinityMode::PreferLocal,
        required_os: None,
        required_tags: vec!["rust".into()],
        payload: TaskPayload::BuildTest {
            command: "cargo".into(),
            args: vec!["build".into()],
            env: BTreeMap::new(),
        },
        resource_leases: vec![],
        depends_on: vec![],
        parent_task_id: None,
        requires_approval: false,
        max_retries: 0,
        retry_on_disconnect: true,
        timeout_secs: None,
    }
}

#[test]
fn ssh_never_receives_unpinned_or_unapproved_tasks() {
    let router = SoftAffinityRouter::default();
    let id = "orch-ssh-0123456789abcdef0123456789abcdef";
    let mut ssh = sample_node(id, OsFamily::Linux, "", "", 5.0, Some("demo"));
    ssh.workspaces[0].is_primary_worktree = false;
    let mut req = base_req(Some("demo"));
    req.requires_approval = true;
    assert!(!router.has_potentially_capable_node(std::slice::from_ref(&ssh), &req));
    req.pinned_node_id = Some(id.into());
    let primary = sample_node("main", OsFamily::Linux, "", "", 1.0, Some("demo"));
    let nodes = [ssh, primary];
    let decision = router.select_node(&nodes, &req, "test").unwrap();
    assert_eq!(decision.target_node_id, id);
    assert!(
        matches!(decision.sync_plan, SyncPlan::LocalClosedLoop { workspace_path } if workspace_path=="/projects/demo")
    );
    let reject = |r: &SubmitTaskRequest| {
        assert!(!router.has_potentially_capable_node(&nodes, r));
        assert!(router.select_node(&nodes, r, "test").is_err());
    };
    req.requires_approval = false;
    reject(&req);
    req.requires_approval = true;
    req.max_retries = 1;
    reject(&req);
    req.max_retries = 0;
    req.project_id = Some("other".into());
    reject(&req);
    req.project_id = Some("demo".into());
    if let TaskPayload::BuildTest { env, .. } = &mut req.payload {
        env.insert("VAR".into(), "value".into());
    }
    reject(&req);
}

#[test]
fn herdr_requires_explicit_adapter_and_primary_project_not_legacy_hc() {
    let router = SoftAffinityRouter::default();
    let mut no_hc = sample_node(
        "plain-pc",
        OsFamily::Windows,
        "lan-1",
        "10.0.0.2",
        10.0,
        None,
    );
    no_hc.agents = vec![orch_protocol::AgentKind::Codex];
    let mut with_hc = sample_node(
        "hc-pc",
        OsFamily::Windows,
        "lan-1",
        "10.0.0.3",
        10.0,
        Some("P"),
    );
    with_hc.agents = vec![orch_protocol::AgentKind::Codex];
    with_hc.tags.push("hc".into());

    let mut req = base_req(Some("P"));
    req.required_tags.clear();
    req.payload = TaskPayload::AgentDispatch {
        agent: orch_protocol::AgentKind::Codex,
        prompt: "inspect repo".into(),
        extra_args: vec![],
        inject_mcp_url: None,
        session_mode: orch_protocol::AgentSessionMode::HerdrInteractive,
        role_template: None,
    };

    assert!(!router.has_potentially_capable_node(&[no_hc.clone()], &req));
    assert!(!router.has_potentially_capable_node(&[with_hc.clone()], &req));
    with_hc.tags.push(orch_protocol::resident_tag(
        &orch_protocol::AgentKind::Codex,
        "P",
    ));
    let mut other = with_hc.clone();
    other.workspaces[0].is_primary_worktree = false;
    assert!(!router.has_potentially_capable_node(&[other], &req));
    let routed = router.select_node(&[no_hc, with_hc], &req, "t1").unwrap();
    assert_eq!(routed.target_node_id, "hc-pc");
}

#[test]
fn admission_and_dispatch_share_constraints_but_not_liveness() {
    let router = SoftAffinityRouter::default();
    let mut node = sample_node("worker", OsFamily::Linux, "", "10.0.0.1", 0.0, None);
    let mut req = base_req(Some("p"));
    req.affinity = AffinityMode::PinLocalOnly;
    req.payload = TaskPayload::AppAction {
        app_id: "LOOM".into(),
        action: "ping".into(),
        params: Default::default(),
    };
    let check = |node: &NodeProfile, req: &SubmitTaskRequest, expected: (bool, bool)| {
        let nodes = std::slice::from_ref(node);
        assert_eq!(
            (
                router.has_potentially_capable_node(nodes, req),
                router.select_node(nodes, req, "t").is_ok()
            ),
            expected
        );
    };
    check(&node, &req, (false, false));
    req.pinned_node_id = Some("worker".into());
    check(&node, &req, (true, true));
    node.apps[0].healthy = false;
    check(&node, &req, (true, false));
    node.apps[0].healthy = true;
    node.metrics.max_concurrency = 0;
    check(&node, &req, (true, false));
    node.metrics.max_concurrency = 1;
    node.online = false;
    check(&node, &req, (true, false));
    node.online = true;
    req.required_tags.push("missing".into());
    check(&node, &req, (false, false));
    assert!(matches!(
        router.select_node_excluding(
            std::slice::from_ref(&node),
            &req,
            "t",
            &[node.node_id.clone()]
        ),
        Err(RouteError::NoOnlineNodes)
    ));
}

#[test]
fn rejects_duplicate_empty_unknown_and_self_referential_canonical_keys() {
    let step = |key: &str, parents: &[&str]| WorkflowStepSpec {
        step_key: key.into(),
        after_steps: parents.iter().map(|p| p.to_string()).collect(),
        task: base_req(None),
    };
    for steps in [
        vec![],
        vec![step(" ", &[])],
        vec![step("a", &[]), step(" a ", &[])],
        vec![step("a", &[" b "])],
        vec![step("a", &[" a "])],
        (0..65).map(|i| step(&i.to_string(), &[])).collect(),
    ] {
        assert!(matches!(
            plan_workflow_dag(steps),
            Err(RouteError::InvalidDag(_))
        ));
    }
    let limit = (0..64).map(|i| step(&format!("s{i:02}"), &[])).collect();
    assert_eq!(plan_workflow_dag(limit).unwrap().len(), 64);
}

#[test]
fn public_172_64_ip_is_never_misclassified_as_private_lan() {
    let a = sample_node("n1", OsFamily::Linux, "", "172.64.10.5", 10.0, None);
    let b = sample_node("n2", OsFamily::Linux, "", "172.64.10.9", 10.0, None);
    assert!(
        !is_same_lan(&a, &b),
        "172.64.0.0/16 is public, not RFC1918!"
    );

    let c = sample_node("n3", OsFamily::Linux, "", "172.16.10.5", 10.0, None);
    let d = sample_node("n4", OsFamily::Linux, "", "172.16.10.9", 10.0, None);
    assert!(
        is_same_lan(&c, &d),
        "172.16.10.0/24 is RFC1918 private LAN!"
    );
}

#[test]
fn prefers_local_closed_loop_when_primary_node_healthy() {
    let router = SoftAffinityRouter::default();
    let pc_a = sample_node(
        "pc-a",
        OsFamily::Windows,
        "home-lan",
        "192.168.50.10",
        45.0,
        Some("AppA"),
    );
    let pc_b = sample_node(
        "pc-b",
        OsFamily::Windows,
        "home-lan",
        "192.168.50.11",
        10.0,
        None,
    );
    let req = base_req(Some("AppA"));

    let decision = router.select_node(&[pc_a, pc_b], &req, "t-1").unwrap();
    assert_eq!(decision.target_node_id, "pc-a");
    assert!(matches!(
        decision.sync_plan,
        SyncPlan::LocalClosedLoop { .. }
    ));
}

#[test]
fn falls_back_to_lan_git_worktree_when_primary_needs_other_os_or_saturated() {
    let router = SoftAffinityRouter::default();
    let pc_a = sample_node(
        "pc-a",
        OsFamily::Windows,
        "home-lan",
        "192.168.50.10",
        98.0,
        Some("AppA"),
    );
    let pc_b = sample_node(
        "pc-b",
        OsFamily::Linux,
        "home-lan",
        "192.168.50.12",
        12.0,
        None,
    );
    let mut req = base_req(Some("AppA"));
    let mut nodes = [pc_a, pc_b];
    // The primary is eligible, but its 98% CPU load outweighs soft locality.
    let saturated = router.select_node(&nodes, &req, "busy").unwrap();
    assert_eq!(saturated.target_node_id, "pc-b");

    req.required_os = Some(OsFamily::Linux);
    let decision = router.select_node(&nodes, &req, "t-2").unwrap();
    assert_eq!(decision.target_node_id, "pc-b");
    assert!(matches!(
        decision.sync_plan,
        SyncPlan::LanGitWorktree {
            ref source_node_id,
            peer_probe_addr: Some(_),
            ..
        } if source_node_id == "pc-a"
    ));
    nodes[0].workspaces[0].lan_git_url = None;
    let fallback = router.select_node(&nodes, &req, "t-2").unwrap();
    assert!(matches!(fallback.sync_plan, SyncPlan::WanSnapshot { .. }));
    assert!(!fallback.explanation.contains("lan_git_worktree"));
}

#[test]
fn selects_wan_snapshot_over_r2_or_drive_for_remote_network_peer() {
    let router = SoftAffinityRouter::default();
    let mut pc_a = sample_node(
        "pc-a",
        OsFamily::Windows,
        "home-lan",
        "192.168.50.10",
        20.0,
        Some("AppA"),
    );
    pc_a.online = false;
    let pc_cloud = sample_node(
        "pc-remote",
        OsFamily::Linux,
        "office-wan",
        "10.88.1.5",
        15.0,
        None,
    );
    let mut req = base_req(Some("AppA"));
    req.resource_leases = vec![ResourceLeaseRequirement {
        provider: AccountProvider::GoogleDrive,
        scopes: vec!["drive.file".into()],
        preferred_account_label: None,
    }];

    let decision = router.select_node(&[pc_a, pc_cloud], &req, "t-3").unwrap();
    assert_eq!(decision.target_node_id, "pc-remote");
    assert_eq!(
        decision.sync_plan,
        SyncPlan::WanSnapshot {
            source_node_id: Some("pc-a".into()),
            provider: SnapshotProvider::GoogleDrive,
            object_key: "snapshots/AppA/latest.bundle.json".into(),
        }
    );
}

#[test]
fn validates_dag_topological_order_and_rejects_cycles() {
    let valid_steps = vec![
        WorkflowStepSpec {
            step_key: "test".into(),
            after_steps: vec!["code".into()],
            task: base_req(Some("AppA")),
        },
        WorkflowStepSpec {
            step_key: "code".into(),
            after_steps: vec![],
            task: base_req(Some("AppA")),
        },
        WorkflowStepSpec {
            step_key: "notify".into(),
            after_steps: vec!["test".into()],
            task: base_req(None),
        },
    ];
    let order = validate_workflow_dag(&valid_steps).unwrap();
    assert_eq!(order, vec!["code", "test", "notify"]);

    let cyclic_steps = vec![
        WorkflowStepSpec {
            step_key: "a".into(),
            after_steps: vec!["b".into()],
            task: base_req(None),
        },
        WorkflowStepSpec {
            step_key: "b".into(),
            after_steps: vec!["a".into()],
            task: base_req(None),
        },
    ];
    assert!(validate_workflow_dag(&cyclic_steps).is_err());
}

#[test]
fn low_disk_blocks_workspace_dispatch_and_fails_over_to_healthy_peer() {
    let router = SoftAffinityRouter::default();
    let mut disk_full_primary = sample_node(
        "pc-primary",
        OsFamily::Linux,
        "lan-1",
        "10.0.0.10",
        10.0,
        Some("AppA"),
    );
    disk_full_primary.metrics.free_disk_gib = 0;

    let mut healthy_peer =
        sample_node("pc-peer", OsFamily::Linux, "lan-1", "10.0.0.11", 15.0, None);
    healthy_peer.metrics.free_disk_gib = 80;

    let build_req = base_req(Some("AppA"));
    // Queue admission still recognizes the primary node as potentially capable once disk is freed.
    assert!(
        router.has_potentially_capable_node(std::slice::from_ref(&disk_full_primary), &build_req)
    );
    // Immediate dispatch refuses the 0 GiB node with an explicit diagnostic.
    let err = router
        .select_node(
            std::slice::from_ref(&disk_full_primary),
            &build_req,
            "t-disk",
        )
        .unwrap_err();
    assert!(err.to_string().contains("insufficient disk"));

    // With a healthy peer online, PreferLocal automatically fails over to the peer.
    let failover = router
        .select_node(
            &[disk_full_primary.clone(), healthy_peer],
            &build_req,
            "t-disk",
        )
        .unwrap();
    assert_eq!(failover.target_node_id, "pc-peer");

    // Non-workspace AppAction triggers are unaffected by workspace disk headroom.
    let mut app_req = base_req(None);
    app_req.required_tags.clear();
    app_req.payload = TaskPayload::AppAction {
        app_id: "loom".into(),
        action: "ping".into(),
        params: Default::default(),
    };
    assert_eq!(
        router
            .select_node(std::slice::from_ref(&disk_full_primary), &app_req, "t-app")
            .unwrap()
            .target_node_id,
        "pc-primary"
    );
}
