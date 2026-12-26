use super::*;

#[test]
fn unchanged_heartbeat_does_not_scan_all_registered_nodes() {
    let (engine, ..) = open_native_engine(":memory:", "fixture-health-secret").unwrap();
    let db = &engine.storage;
    let runs = || {
        let conn = db.writer.lock().unwrap();
        let stmt = conn.prepare_cached(crate::store::health::COUNTS).unwrap();
        stmt.reset_status(rusqlite::StatementStatus::Run)
    };
    for i in 0..32 {
        let id = format!("node-{i}");
        db.upsert_node(&id, Some("hash"), &profile(&id, true), 1)
            .unwrap();
    }
    assert!(runs() > 0);
    assert_eq!(db.health.node_counts(), Some((32, 32)));
    for i in 0..32 {
        engine
            .update_heartbeat(
                &format!("node-{i}"),
                NodeMetrics {
                    free_mem_mib: 987,
                    ..Default::default()
                },
                vec![],
                2,
            )
            .unwrap();
    }
    assert_eq!(runs(), 0);
    let node = db.get_node_with_token_hash("node-0").unwrap().unwrap().1;
    assert_eq!(node.metrics.free_mem_mib, 987);
    assert!(node.last_heartbeat_ms > 2);
    engine.handle_node_disconnect("node-0").unwrap();
    assert!(runs() > 0);
    assert_eq!(db.health.node_counts(), Some((32, 31)));
    engine.mark_node_connected(profile("node-0", true)).unwrap();
    assert_eq!(db.health.node_counts(), Some((32, 32)));
    assert!(db.delete_node("node-1").unwrap());
    assert_eq!(db.health.node_counts(), Some((31, 31)));
    assert!(engine.mark_node_connected(profile("node-1", true)).is_err());
    assert_eq!(db.health.node_counts(), Some((31, 31)));
}

#[tokio::test]
async fn failed_health_sample_is_not_published_as_ok() {
    let (engine, ws_registry, health, event_tx) =
        open_native_engine(":memory:", "fixture-health-secret").unwrap();
    let state = crate::AppState {
        ssh: Default::default(),
        cloud_imports: Default::default(),
        engine: engine.clone(),
        ws_registry,
        health,
        event_tx,
        edition: RuntimeEdition::Api,
        admin_token: "fixture".into(),
        snapshot_dir: Default::default(),
    };
    let db = &engine.storage;
    db.upsert_node("one", Some("hash"), &profile("one", true), 1)
        .unwrap();
    let probe = || crate::handle_health(axum::extract::State(state.clone()));
    assert_eq!(probe().await.status(), 200);
    {
        let conn = db.writer.lock().unwrap();
        conn.execute_batch("ALTER TABLE nodes RENAME TO inaccessible")
            .unwrap();
        db.refresh_atomic_node_counts_on(&conn);
        conn.execute_batch("ALTER TABLE inaccessible RENAME TO nodes")
            .unwrap();
    }
    let response = probe().await;
    assert_eq!(response.status(), 503);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["status"], "unavailable");
    assert!(body.get("nodes_online").is_none() && body.get("nodes_total").is_none());
    db.sample_node_counts();
    assert_eq!(probe().await.status(), 200);
    assert_eq!(db.health.node_counts(), Some((1, 1)));

    // A bad projection must make the probe unavailable without reporting a
    // second, already committed registration as rejected.
    db.writer
        .lock()
        .unwrap()
        .execute("UPDATE nodes SET online=2", [])
        .unwrap();
    db.upsert_node("two", Some("hash"), &profile("two", false), 1)
        .unwrap();
    assert!(db.get_node_with_token_hash("two").unwrap().is_some());
    assert_eq!(probe().await.status(), 503);
    db.upsert_node("one", None, &profile("one", true), 2)
        .unwrap();
    assert_eq!(db.health.node_counts(), Some((2, 1)));
}
