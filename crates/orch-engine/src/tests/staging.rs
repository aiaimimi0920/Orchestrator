use super::*;
use serde_json::json;

#[derive(Default)]
struct Signals {
    source_online: Cell<bool>,
    reject_stage: Cell<bool>,
    sent: RefCell<Vec<HubToNodeFrame>>,
}
impl NodeSignalSink for Signals {
    fn is_node_connected(&self, id: &str) -> bool {
        id != "source" || self.source_online.get()
    }
    fn send_to_node(&self, _: &str, frame: &HubToNodeFrame) -> bool {
        self.sent.borrow_mut().push(frame.clone());
        !(matches!(frame, HubToNodeFrame::StageWorkspaceSnapshot { .. }) && self.reject_stage.get())
    }
}
type Engine = OrchestratorEngine<IndexedMemStore, Signals, DeterministicClock>;
fn engine() -> Engine {
    OrchestratorEngine::new(
        IndexedMemStore::default(),
        Signals::default(),
        DeterministicClock(Cell::new(1000)),
        EnvelopeVault::from_master_secret("staging-test-master-secret").unwrap(),
    )
}
fn task() -> TaskRecord {
    serde_json::from_value(json!({"task_id":"task-wan","req":{"title":"snapshot","project_id":"app","payload":{"kind":"build_test","command":"echo","args":[],"env":{}}},
        "state":"queued","assigned_node_id":"peer","sync_plan":{"strategy":"wan_snapshot","provider":"cloudflare_r2","source_node_id":"source","object_key":"snapshots/app/latest.bundle.json"},
        "granted_leases":[],"created_at_ms":1,"updated_at_ms":1})).unwrap()
}
fn key(task: &TaskRecord) -> &str {
    let Some(SyncPlan::WanSnapshot { object_key, .. }) = &task.sync_plan else {
        panic!()
    };
    object_key
}
fn account(engine: &Engine, id: &str, scopes: &[&str], priority: u32) {
    engine.register_account(RegisterAccountRequest {
        account_id: id.into(), label: id.into(), provider: AccountProvider::Cloudflare,
        secret_payload: json!({"account_id":id,"bucket":"test","access_key_id":"fixture-id","secret_access_key":"fixture-secret"}).to_string(),
        scopes: scopes.iter().map(|s| s.to_string()).collect(), priority, quota_limit:0, quota_window_secs:None
    }).unwrap();
}
#[test]
fn delivery_refreshes_snapshot_but_preserves_live_business_grant_and_offline_latest() {
    let engine = engine();
    let mut t = task();
    t.req.resource_leases.push(ResourceLeaseRequirement {
        provider: AccountProvider::Google,
        scopes: vec!["svc".into()],
        preferred_account_label: None,
    });
    let business = ShortLivedLeaseGrant {
        lease_id: "business".into(),
        account_id: "acct".into(),
        provider: AccountProvider::Google,
        scopes: vec!["svc".into()],
        credential_kind: IssuedCredentialKind::OAuthAccessToken,
        credential_value: "opaque-fixture".into(),
        expires_at_ms: 9999999,
    };
    t.granted_leases.push(business.clone());
    engine.prepare_delivery(&mut t, 2000).unwrap();
    assert_eq!(key(&t), "snapshots/app/latest.bundle.json");
    assert!(engine.signals.sent.borrow().is_empty());
    engine.signals.source_online.set(true);
    t.granted_leases[1].expires_at_ms = 1;
    engine.prepare_delivery(&mut t, 3000).unwrap();
    let first_key = key(&t).to_owned();
    assert!(first_key.starts_with(STAGED_SNAPSHOT_PREFIX));
    assert!(t.granted_leases[1].credential_value.contains(&first_key));
    t.retry_count += 1;
    engine.prepare_delivery(&mut t, 4000).unwrap();
    assert_ne!(key(&t), first_key);
    assert_eq!(t.granted_leases.len(), 2);
    assert_eq!(t.granted_leases[0], business);
    engine.signals.source_online.set(false);
    assert!(
        engine.prepare_delivery(&mut t, 5000).is_err(),
        "prior live attempt must not fall back"
    );
}
#[test]
fn explicit_external_read_stages_to_same_bucket_and_refuses_missing_write_authority() {
    let engine = engine();
    engine.signals.source_online.set(true);
    account(
        &engine,
        "read-write",
        &["snapshot:read", "snapshot:write"],
        1,
    );
    account(&engine, "write-only", &["snapshot:write"], 99);
    let mut t = task();
    t.req.resource_leases.push(ResourceLeaseRequirement {
        provider: AccountProvider::Cloudflare,
        scopes: vec!["snapshot:read".into()],
        preferred_account_label: None,
    });
    engine.prepare_delivery(&mut t, 2000).unwrap();
    let read = &t.granted_leases[0];
    assert_eq!(read.account_id, "read-write");
    let object = format!(
        "https://read-write.r2.cloudflarestorage.com/test/{}?",
        key(&t)
    );
    assert!(read.credential_value.starts_with(&object));
    assert!(
        matches!(engine.signals.sent.borrow().last(),Some(HubToNodeFrame::StageWorkspaceSnapshot{upload_url,..}) if upload_url.starts_with(&object))
    );
    account(&engine, "read-write", &["snapshot:read"], 1);
    engine.signals.sent.borrow_mut().clear();
    engine.deliver_task(&mut t, "peer", 3000).unwrap();
    assert_eq!(t.state, TaskState::Failed);
    assert!(engine.signals.sent.borrow().is_empty());
}
#[test]
fn negative_stage_send_never_dispatches_or_reserves_a_slot() {
    let engine = engine();
    engine.signals.source_online.set(true);
    engine.signals.reject_stage.set(true);
    let mut t = task();
    assert!(!engine.deliver_task(&mut t, "peer", 2000).unwrap());
    assert_eq!(t.state, TaskState::Failed);
    assert!(t.summary.unwrap().contains("not delivered"));
    assert!(!engine
        .signals
        .sent
        .borrow()
        .iter()
        .any(|f| matches!(f, HubToNodeFrame::DispatchTask { .. })));
}

#[test]
fn disconnect_recovers_more_than_one_page_even_without_an_available_route() {
    let engine = engine();
    let mut t = task();
    t.state = TaskState::Running;
    t.assigned_node_id = Some("source".into());
    t.req.max_retries = 1;
    for i in 0..130 {
        t.task_id = format!("interrupted-{i}");
        engine.storage.upsert_task(&t).unwrap();
    }
    engine.handle_node_disconnect("source").unwrap();
    engine.handle_node_disconnect("source").unwrap();
    let saved = engine.storage.list_recent_tasks(131).unwrap();
    assert_eq!(saved.len(), 130);
    assert!(saved.iter().all(|r| r.state == TaskState::Queued
        && r.assigned_node_id.is_none()
        && r.retry_count == 1));
}
