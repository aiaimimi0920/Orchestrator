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
