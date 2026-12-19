use super::*;

struct AtDeadline;
impl EntropyClock for AtDeadline {
    fn now_ms(&self) -> u64 {
        1000
    }
    fn fill_entropy(&self, dest: &mut [u8]) {
        dest.fill(1);
    }
}

fn memory() -> SqliteHubStorage {
    SqliteHubStorage::open(
        ":memory:",
        HealthMetrics::default(),
        broadcast::channel(8).0,
    )
    .unwrap()
}

#[test]
fn pairing_expiry_must_be_valid_live_and_consumed() {
    let hub = OrchestratorEngine::new(
        memory(),
        WsHubRegistry::default(),
        AtDeadline,
        EnvelopeVault::from_master_secret("pairing-fixture-secret").unwrap(),
    );
    hub.storage.writer.lock().unwrap().execute_batch(
        "PRAGMA foreign_keys=ON;
         INSERT INTO pairing_codes VALUES ('deadline','',1000),('negative','',-1),('kept','',1001),('rollback','',1001),('live','',1001);
         CREATE TABLE pairing_guard(id TEXT REFERENCES pairing_codes(code) DEFERRABLE INITIALLY DEFERRED);
         INSERT INTO pairing_guard VALUES('rollback');
         CREATE TRIGGER skip_consume BEFORE DELETE ON pairing_codes WHEN OLD.code='kept'
         BEGIN SELECT RAISE(IGNORE); END;"
    ).unwrap();
    let pair = |code: &str| {
        hub.complete_pairing(CompletePairingRequest {
            pairing_code: code.to_owned(),
            profile: profile(code, false),
        })
        .is_ok()
    };
    assert_eq!(
        [
            pair("deadline"),
            pair("negative"),
            pair("kept"),
            pair("rollback")
        ],
        [false; 4]
    );
    assert!(hub.list_nodes().unwrap().is_empty());
    assert!(pair("live"));
    assert!(!pair("live"));
}

#[test]
fn sweeps_bound_each_table_retry_failures_and_keep_live_rows() {
    use orch_engine::retention::{LEASE_AUDIT_MS, NEXT};
    let db = memory();
    let now = LEASE_AUDIT_MS + 1000;
    let sql = |batch| db.writer.lock().unwrap().execute_batch(batch).unwrap();
    const COUNTS: &str = "SELECT (SELECT count(*) FROM pairing_codes),
        (SELECT count(*) FROM lease_audit), (SELECT count(*) FROM mcp_clients)";
    let counts = || {
        db.pick_reader()
            .query_row(COUNTS, [], |r| {
                Ok([r.get::<_, usize>(0)?, r.get(1)?, r.get(2)?])
            })
            .unwrap()
    };
    let wake = || {
        db.pick_reader()
            .query_row(NEXT, [LEASE_AUDIT_MS], |r| r.get::<_, Option<u64>>(0))
            .unwrap()
    };
    sql(
        "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<260)
           INSERT INTO pairing_codes SELECT 'old'||n,'',604801000 FROM seq;
         INSERT INTO lease_audit SELECT code,'pool',NULL,'[]',2000,1000 FROM pairing_codes;
         INSERT INTO pairing_codes VALUES ('live','',604801002);
         INSERT INTO lease_audit VALUES ('live','pool',NULL,'[]',2000,1001);
         INSERT INTO mcp_clients VALUES ('old',604801000,'{}'),('live',604801003,'{}');
         CREATE TRIGGER stop_delete BEFORE DELETE ON pairing_codes
            BEGIN SELECT RAISE(ABORT,'private data'); END;",
    );
    assert_eq!(wake(), Some(now));
    assert_eq!(db.prune_expired(now).unwrap_err(), "pairing_codes");
    assert_eq!(counts(), [261, 5, 1]);
    sql("DROP TRIGGER stop_delete");
    db.prune_expired(now).unwrap();
    assert_eq!(counts(), [5, 1, 1]);
    db.prune_expired(now).unwrap();
    assert_eq!(counts(), [1, 1, 1]);
    for (delta, expected) in [(1, [1, 0, 1]), (2, [0, 0, 1]), (3, [0, 0, 0])] {
        assert_eq!(wake(), Some(now + delta));
        db.prune_expired(now + delta).unwrap();
        assert_eq!(counts(), expected);
    }
    assert_eq!(wake(), None);
}
