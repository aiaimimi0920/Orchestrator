use super::*;
use serde_json::{json, Value};

impl builds::Store for IndexedMemStore {
    fn rows(&self, sql: &'static str, args: &[&str]) -> Result<Vec<String>, String> {
        let inner = self.0.borrow();
        let mut stmt = inner.builds.as_ref().unwrap().prepare(sql).unwrap();
        let result = stmt
            .query_map(rusqlite::params_from_iter(args), |r| r.get(0))
            .unwrap();
        result
            .collect::<rusqlite::Result<_>>()
            .map_err(|e| e.to_string())
    }
}

fn domain(ch: char) -> LoomDomainEntry {
    serde_json::from_value(json!({
        "loomId":format!("loom-{}",ch.to_string().repeat(64)), "label":"Studio",
        "bindingVersion":1,"enrollmentGeneration":2,"lastEnrolledAt":1,"state":"registered",
        "uplinkConnected":false,"canExecute":false,"catalogState":"valid","catalogRevision":3,"publishedAtMs":2,
        "hosts":[{"hostId":"pc","name":"child","identityScope":"registry_record","kind":"computer",
            "isLocal":false,"enabled":true,"online":true,"canExecute":false,
            "connections":[{"kind":"device_session","state":"active","online":true}],
            "apps":[{"appId":"otter","displayName":"Otter","connected":true,"executionState":"idle"}]}]
    })).unwrap()
}

fn engine() -> OrchestratorEngine<IndexedMemStore, NoopSignals, DeterministicClock> {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    for sql in [builds::RESOURCES, builds::JOBS, builds::ACTIVE_INDEX] {
        db.execute_batch(sql).unwrap();
    }
    let inner = IndexedMemInner {
        builds: Some(db),
        looms: vec![domain('a'), domain('b')],
        ..Default::default()
    };
    OrchestratorEngine::new(
        IndexedMemStore(RefCell::new(inner)),
        NoopSignals,
        DeterministicClock(Cell::new(10)),
        EnvelopeVault::from_master_secret("loom-test-builds").unwrap(),
    )
    .with_loom_domains_enabled(true)
}
fn probe(t: &Value) -> Value {
    json!({"action":"probe_loom","id":t["id"],"epoch":t["epoch"]})
}

#[test]
fn only_managed_local_herdr_can_resume_and_drain_requires_idle() {
    exercise_managed_herdr(false);
}

#[test]
fn signed_otter_supports_outputs_writable_herdr_and_resume_but_manual_local_does_not() {
    exercise_managed_herdr(true);
}

fn exercise_managed_herdr(otter: bool) {
    let h = engine();
    let mut local = domain('a').hosts[0].clone();
    local.host_id = "local".into();
    local.is_local = true;
    local.identity_scope = LoomHostIdentityScope::LoomInstallation;
    local.connections[0].kind = LoomHostConnectionKind::Local;
    local.apps.clear();
    h.storage.0.borrow_mut().looms[0].hosts.push(local);
    if otter {
        h.storage.0.borrow_mut().looms[0].hosts[0].compute_epoch = Some("a".repeat(64));
    }
    let targets = &h.build_service().unwrap().dashboard().unwrap()["loom_targets"];
    let local = targets[1]["node_id"].as_str().unwrap();
    let remote = targets[0]["node_id"].as_str().unwrap();
    let (host, manual) = if otter {
        (remote, local)
    } else {
        (local, remote)
    };
    let register = |id: &str, writable: &str| {
        let mut profile = NodeProfile {
            node_id: id.into(),
            display_name: "unit".into(),
            os: OsFamily::Windows,
            tags: vec![
                "loom-managed-v1".into(),
                "loom-output-v1".into(),
                "loom-bundle-v1".into(),
                resident_write_tag(writable),
                resident_tag(&AgentKind::Codex, "demo"),
            ],
            agents: vec![AgentKind::Codex],
            apps: vec![],
            lan: LanFingerprint {
                lan_segment_id: "test".into(),
                local_ips: vec![],
                peer_probe_port: None,
                project_origin_id: None,
            },
            workspaces: vec![WorkspaceDescriptor {
                project_id: "demo".into(),
                root_path: "C:/demo".into(),
                is_primary_worktree: true,
                git_branch: None,
                lan_git_url: None,
            }],
            metrics: NodeMetrics::default(),
            online: true,
            last_heartbeat_ms: 1,
        };
        if id == remote {
            profile.tags.push("loom-otter-v1".into());
        }
        if id == manual {
            profile.tags.retain(|tag| tag != "loom-managed-v1");
        }
        if h.storage.get_node_auth_raw(id).unwrap().is_none() {
            let target = if id == local {
                &targets[1]
            } else {
                &targets[0]
            };
            let pair = h
                .build_service()
                .unwrap()
                .manage(json!({
                    "action":"pair_loom", "id":target["id"], "epoch":target["epoch"]
                }))
                .unwrap();
            let code = pair["pairing_code"].as_str().unwrap();
            let complete = |p: &NodeProfile| {
                h.complete_pairing(CompletePairingRequest {
                    pairing_code: code.into(),
                    profile: p.clone(),
                })
            };
            let mut forged = profile.clone();
            if id == manual {
                forged.tags.push("loom-managed-v1".into());
            } else {
                // The account Worker marks this exact digest after checking
                // the installation proof. A manual code cannot claim it.
                assert!(complete(&profile).is_err());
                let key = crate::nodes::cloud_code_key(id, code);
                let scope = if id == local { "local" } else { "otter" };
                let mut inner = h.storage.0.borrow_mut();
                let expiry = inner.pairing_codes.remove(&key).unwrap();
                inner.pairing_codes.insert(format!("{key}:{scope}"), expiry);
                forged.tags.retain(|t| t != "loom-managed-v1");
            }
            assert!(complete(&forged).is_err());
            let mut wrong_scope = profile.clone();
            if id == local {
                wrong_scope.tags.push("loom-otter-v1".into());
            } else {
                wrong_scope.tags.retain(|tag| tag != "loom-otter-v1");
            }
            if id != manual {
                assert!(complete(&wrong_scope).is_err());
            }
            let paired = complete(&profile).unwrap();
            assert!(h.storage.0.borrow().pairing_codes.is_empty());
            assert!(h
                .node_credentials_match(id, &paired.node_token, &profile)
                .unwrap());
            assert!(!h
                .node_credentials_match(id, &paired.node_token, &forged)
                .unwrap());
            if id != manual {
                assert!(!h
                    .node_credentials_match(id, &paired.node_token, &wrong_scope)
                    .unwrap());
            }
            assert!(complete(&profile).is_err());
        }
        h.mark_node_connected(profile.clone()).unwrap();
        h.update_heartbeat(id, profile.metrics, profile.workspaces, 10)
            .unwrap();
    };
    register(manual, "demo");
    assert!(h
        .storage
        .get_node_auth_raw(manual)
        .unwrap()
        .unwrap()
        .1
        .tags
        .is_empty());
    register(host, "other");
    let req = |id: &str| {
        serde_json::from_value::<SubmitTaskRequest>(json!({"title":"review","project_id":"demo","pinned_node_id":id,
        "payload":{"kind":"agent_dispatch","agent":"codex","prompt":"check","session_mode":"herdr_interactive"}})).unwrap()
    };
    assert!(h.dispatch_task(req(manual)).is_err());
    let implement = |id: &str| {
        let mut r = req(id);
        if let TaskPayload::AgentDispatch { role_template, .. } = &mut r.payload {
            *role_template = Some(AgentRoleTemplate::Implementer);
        }
        r
    };
    assert!(h.dispatch_task(implement(manual)).is_err());
    assert!(h.dispatch_task(implement(host)).is_err());
    register(host, "demo");
    let output = |id: &str, name: &str| {
        serde_json::from_value::<SubmitTaskRequest>(json!({"title":"compile","project_id":"demo","pinned_node_id":id,
        "required_tags":["loom-output-v1"],"payload":{"kind":"build_test","command":"rustc","args":["lib.rs","-o",name],"env":{}}})).unwrap()
    };
    assert!(h.dispatch_task(output(manual, "out.obj")).is_err());
    let mut command = output(manual, "out.obj");
    command.required_tags.clear();
    assert_eq!(
        h.dispatch_task(command).unwrap().state,
        TaskState::AwaitingApproval
    );
    let mut bundle = output(host, "out.obj");
    bundle.required_tags.push("loom-bundle-v1".into());
    assert!(h.dispatch_task(bundle.clone()).is_err());
    bundle.required_tags.remove(0);
    assert_eq!(
        h.dispatch_task(bundle).unwrap().req.loom_output(),
        Some("orch-out.zip")
    );
    for bad in [
        "../old",
        "C:/other",
        ".hidden",
        "-flag",
        "a:b",
        "CON",
        "dir\\file",
    ] {
        assert!(h.dispatch_task(output(host, bad)).is_err(), "{bad}");
    }
    let build = h.dispatch_task(output(host, "out.obj")).unwrap();
    assert_eq!(build.state, TaskState::AwaitingApproval);
    assert_eq!(build.req.loom_output(), Some("out.obj"));
    let mut wrong = req(host);
    wrong.max_retries = 1;
    assert!(h.dispatch_task(wrong).is_err());
    let node = || h.storage.get_node_with_token_hash(host).unwrap().unwrap().1;
    assert!(!node().workspaces[0].is_primary_worktree);
    let delayed = h.dispatch_task(req(host)).unwrap();
    assert_eq!(delayed.state, TaskState::AwaitingApproval);
    let rec = h.dispatch_task(implement(host)).unwrap();
    assert_eq!(rec.state, TaskState::AwaitingApproval);
    let t = h
        .approve_task_internal(
            &rec.task_id,
            ApproveTaskRequest {
                approved: true,
                reason: None,
            },
        )
        .unwrap();
    assert_eq!(t.state, TaskState::Dispatched);
    h.drain_loom(host).unwrap();
    assert_eq!(node().metrics.max_concurrency, 1);
    let session = t.session.as_ref().unwrap().session_id.clone().unwrap();
    assert!(valid_resident_handle(&session));
    let finish = |task: &TaskRecord| {
        h.apply_attempt_update(
            Some(host),
            &task.task_id,
            Some(task.attempt()),
            TaskState::Succeeded,
            Some(0),
            None,
            Some(session.clone()),
            30,
        )
        .unwrap()
    };
    finish(&t);
    let next = || {
        h.continue_task_internal(
            &rec.task_id,
            ContinueTaskRequest {
                message: "next".into(),
            },
        )
    };
    let turn = next().unwrap();
    assert_eq!(turn.state, TaskState::Dispatched);
    assert_eq!(
        turn.session.as_ref().unwrap().session_id.as_ref(),
        Some(&session)
    );
    finish(&turn);
    h.drain_loom(host).unwrap();
    h.update_heartbeat(host, NodeMetrics::default(), node().workspaces, 40)
        .unwrap();
    assert_eq!(node().metrics.max_concurrency, 0);
    h.handle_node_frame(host, NodeToHubFrame::LoomResume)
        .unwrap();
    assert_eq!(node().metrics.max_concurrency, 0);
    h.update_heartbeat(host, NodeMetrics::default(), node().workspaces, 41)
        .unwrap();
    assert_eq!(node().metrics.max_concurrency, 1);
    h.drain_loom(host).unwrap();
    register(host, "other");
    assert_eq!(node().metrics.max_concurrency, 1);
    assert!(next().is_err());
    register(host, "demo");
    let index = if otter { 0 } else { 1 };
    h.storage.0.borrow_mut().looms[0].hosts[index].enabled = false;
    assert!(next().is_err());
    h.storage.0.borrow_mut().looms[0].hosts[index].enabled = true;
    if otter {
        h.handle_node_disconnect(host).unwrap();
        let approve_stale = |id: &str| {
            let approved = h
                .approve_task_internal(
                    id,
                    ApproveTaskRequest {
                        approved: true,
                        reason: None,
                    },
                )
                .unwrap();
            assert_eq!(approved.state, TaskState::Failed);
            assert_eq!(
                h.storage.get_task_state(id).unwrap(),
                Some(TaskState::Failed)
            );
        };
        let mut peer = h.storage.0.borrow_mut().looms[0].hosts.remove(index);
        approve_stale(&build.task_id);
        peer.compute_epoch = Some("b".repeat(64));
        h.storage.0.borrow_mut().looms[0].hosts.insert(index, peer);
        let refreshed = &h.build_service().unwrap().dashboard().unwrap()["loom_targets"];
        assert_ne!(refreshed[0]["node_id"], host);
        assert_eq!(refreshed[1]["node_id"], local);
        approve_stale(&delayed.task_id);
        assert!(h.dispatch_task(req(host)).is_err());
    }
    h.clock.0.set(60_003);
    assert!(next().is_err());
}

#[test]
fn local_and_otter_pairing_is_scoped_fresh_and_exclusive_with_handoff() {
    let h = engine();
    let mut local = domain('a').hosts[0].clone();
    local.host_id = "device-000-local".into();
    local.is_local = true;
    local.identity_scope = LoomHostIdentityScope::LoomInstallation;
    local.connections[0].kind = LoomHostConnectionKind::Local;
    local.apps.clear();
    h.storage.0.borrow_mut().looms[0].hosts.push(local);
    let s = h.build_service().unwrap();
    let targets = &s.dashboard().unwrap()["loom_targets"];
    let (child, host, other) = (&targets[0], &targets[1], &targets[2]);
    assert_eq!(host["host_id"], "device-000-local");
    assert_ne!(child["node_id"], host["node_id"]);
    assert_ne!(child["node_id"], other["node_id"]);
    let pair = |t: &Value| s.manage(json!({"action":"pair_loom","id":t["id"],"epoch":t["epoch"]}));
    for t in [host, child] {
        let issued = pair(t).unwrap();
        assert_eq!(issued["node_id"], t["node_id"]);
        assert!(issued["pairing_code"]
            .as_str()
            .unwrap()
            .starts_with("orch_loom_"));
    }
    h.storage.0.borrow_mut().looms[0].hosts[0].apps[0].execution_state = Some("running".into());
    assert!(pair(child).is_err());
    assert!(pair(host).is_ok());
    h.storage.0.borrow_mut().looms[0].enrollment_generation += 1;
    assert!(pair(host).is_err());
    assert!(s
        .require_loom_executor(child["node_id"].as_str().unwrap())
        .is_err());
    s.manage(probe(other)).unwrap();
    assert!(pair(other).is_err());
    let fresh = &s.dashboard().unwrap()["loom_targets"][1];
    assert_ne!(host["node_id"], fresh["node_id"]);
    h.clock.0.set(60_002);
    assert!(pair(fresh).is_err());
    assert!(s.manage(probe(fresh)).is_ok());
}

#[test]
fn scoped_handoff_requires_current_loom_and_otter_but_never_enqueues_shell_work() {
    let h = engine();
    let s = h.build_service().unwrap();
    let targets = &s.dashboard().unwrap()["loom_targets"];
    let a = &targets[0];
    let b = &targets[1];
    assert_ne!(a["id"], b["id"]);
    assert!(s
        .manage(json!({"action":"add","provider":"loom","environment":"fake","name":"fake"}))
        .is_err());
    assert!(s
        .manage(json!({"action":"probe_loom","id":a["id"],"epoch":b["epoch"]}))
        .is_err());
    let j = s.manage(probe(a)).unwrap();
    assert_eq!(j["state"], "handoff");
    assert!(s.manage(probe(a)).is_err());
    assert!(s.manage(json!({"action":"probe","id":a["id"]})).is_err());
    assert!(s.manage(probe(b)).is_ok());
    assert!(h.storage.0.borrow().tasks.is_empty());
    let inspect = || s.manage(json!({"action":"inspect","id":j["id"]})).unwrap();
    assert!(inspect()["script"].is_string());
    assert!(inspect()["destination"].as_str().unwrap().contains("child"));
    for mutate in [
        |d: &mut LoomDomainEntry| d.hosts[0].online = Some(false),
        |d: &mut LoomDomainEntry| d.hosts[0].enabled = false,
        |d: &mut LoomDomainEntry| d.hosts[0].apps[0].connected = false,
        |d: &mut LoomDomainEntry| d.hosts[0].connections.clear(),
        |d: &mut LoomDomainEntry| d.hosts[0].apps[0].execution_state = Some("running".into()),
        |d: &mut LoomDomainEntry| d.enrollment_generation += 1,
        |d: &mut LoomDomainEntry| d.state = LoomRegistrationState::Revoked,
    ] {
        let mut d = domain('a');
        mutate(&mut d);
        h.storage.0.borrow_mut().looms[0] = d;
        assert!(inspect()["script"].is_null());
    }
    h.storage.0.borrow_mut().looms[0] = domain('a');
    h.clock.0.set(300_000);
    assert!(s.dashboard().unwrap()["loom_targets"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(inspect()["script"].is_null());
    assert!(s.manage(probe(a)).is_err());
    s.manage(json!({"action":"cancel","id":j["id"]})).unwrap();
    s.manage(json!({"action":"confirm_stopped","id":j["id"]}))
        .unwrap();
}

#[test]
fn manual_projects_need_a_successful_probe_an_explicit_target_and_current_approval() {
    let h = engine();
    let s = h.build_service().unwrap();
    let a = &s.dashboard().unwrap()["loom_targets"][0];
    let j = s.manage(probe(a)).unwrap();
    let mut spec = json!({"timeout_secs":300});
    for k in [
        "id",
        "resource_id",
        "provider",
        "project",
        "commit",
        "profile",
        "target",
    ] {
        spec[k] = j[k].clone();
    }
    let receipt = json!({"manifest":{"spec":spec,"exit_code":0,"elapsed_ms":10,"toolchain":"1.90.0","filename":"build.zip","size":182,
        "sha256":"08e547fc4ee7abfbfaa6b63d0cc995dcd8f94565a2313a16013a0252f3b90fc2"},
        "platform":{"os":"Linux","arch":"x86_64","toolchain":"1.90.0","cpu":2,"memory_mib":null,"disk_mib":123},
        "lines":["source ok","build ok","test ok"],
        "zip_base64":"UEsDBBQAAAAAAAAAIQAr0sIsQAAAAEAAAAAKAAAAcmVzdWx0LmJpbn9FTEYCAQEAAAAAAAAAAAAAAD4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQSwECFAMUAAAAAAAAACEAK9LCLEAAAABAAAAACgAAAAAAAAAAAAAAgIEAAAAAcmVzdWx0LmJpblBLBQYAAAAAAQABADgAAABoAAAAAAA="});
    s.manage(json!({"action":"running","id":j["id"],"remote_id":"fixture"}))
        .unwrap();
    s.manage(json!({"action":"finish","id":j["id"],"remote_id":"fixture","receipt":receipt}))
        .unwrap();
    let mut req = json!({"project":"org/repo","commit":"a".repeat(40),"profile":"release","target":"x86_64-unknown-linux-gnu"});
    let mut policy = req.clone();
    policy.as_object_mut().unwrap().extend(json!({"output":"target/release/app","script":"ci/build.sh","max_cost_cents":0,"concurrency":1,"clients":[],"timeout_secs":300}).as_object().unwrap().clone());
    s.manage(json!({"action":"configure","id":a["id"],"policy":policy}))
        .unwrap();
    s.manage(json!({"action":"enable","id":a["id"],"enabled":true}))
        .unwrap();
    let list = s.tool("owner", "list_build_resources", json!({})).unwrap();
    assert_eq!(list[0]["accepting_requests"], true);
    assert!(!list.to_string().contains("child"));
    req["key"] = json!("a".repeat(32));
    assert!(s.tool("owner", "submit_build", req.clone()).is_err());
    req["resource_id"] = a["id"].clone();
    let job = s.tool("owner", "submit_build", req).unwrap();
    let handoff = json!({"action":"handoff","id":job["id"]});
    h.storage.0.borrow_mut().looms[0].hosts[0].enabled = false;
    assert!(s.manage(handoff.clone()).is_err());
    h.storage.0.borrow_mut().looms[0] = domain('a');
    assert_eq!(s.manage(handoff).unwrap()["state"], "handoff");
    let inspect = json!({"action":"inspect","id":job["id"]});
    assert!(s.manage(inspect.clone()).unwrap()["script"].is_string());
    h.storage.0.borrow_mut().looms[0].enrollment_generation += 1;
    assert!(s.manage(inspect).unwrap()["script"].is_null());
    assert_eq!(
        s.tool("owner", "list_build_resources", json!({})).unwrap(),
        json!([])
    );
}
