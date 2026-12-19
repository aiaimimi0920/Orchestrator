use super::*;
use serde_json::json;

fn pool(limit: u64) -> (Arc<NativeHubEngine>, AcquireLeaseRequest) {
    let (engine, ..) = open_native_engine(":memory:", "sqlite-lease-test-secret").unwrap();
    engine
        .register_account(RegisterAccountRequest {
            account_id: "pool".into(),
            label: "fixture".into(),
            provider: AccountProvider::GenericOAuth,
            scopes: vec!["read".into()],
            secret_payload: "local-only".into(),
            priority: 1,
            quota_limit: limit,
            quota_window_secs: None,
        })
        .unwrap();
    let req = serde_json::from_value(json!({
        "provider":"generic_o_auth","scopes":["read"],"task_id":"job","ttl_secs":60
    }))
    .unwrap();
    (engine, req)
}

fn counts(engine: &NativeHubEngine) -> (u64, u64) {
    let account = engine.storage.get_account("pool").unwrap().unwrap();
    let audits = engine
        .storage
        .writer
        .lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM lease_audit WHERE account_id='pool' AND task_id='job'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    (account.quota_used, audits)
}

#[test]
fn invalid_scopes_do_not_charge_or_sign_a_generic_credential_for_an_object() {
    let (engine, mut req) = pool(2);
    for scope in [vec![], vec!["".into()], vec!["*".into()]] {
        req.scopes = scope;
        assert!(engine.acquire_lease_sync(req.clone()).is_err());
    }
    req.provider = AccountProvider::Cloudflare;
    req.scopes = vec!["snapshot:read".into()];
    req.object_key = Some("snapshots/app/latest.bundle.json".into());
    engine
        .register_account(RegisterAccountRequest {
            provider: req.provider.clone(),
            scopes: req.scopes.clone(),
            secret_payload: "opaque-fixture".into(),
            ..google()
        })
        .unwrap();
    assert!(engine.acquire_lease_sync(req).is_err());
    assert_eq!(counts(&engine), (0, 0));
}

#[test]
fn returned_account_id_is_not_proof_of_commit() {
    let (engine, _) = pool(2);
    let db = &engine.storage;
    let original = db.get_account("pool").unwrap().unwrap();
    db.writer.lock().unwrap().execute_batch(
        "PRAGMA foreign_keys=ON;
         CREATE TABLE account_guard(id TEXT REFERENCES accounts(account_id) DEFERRABLE INITIALLY DEFERRED);
         INSERT INTO account_guard VALUES('pool');
         CREATE TRIGGER reject_insert AFTER INSERT ON accounts
           BEGIN INSERT INTO account_guard VALUES('missing'); END;
         CREATE TRIGGER reject_update AFTER UPDATE ON accounts
           BEGIN INSERT INTO account_guard VALUES('missing'); END;"
    ).unwrap();
    let mut new = original.clone();
    new.account_id = "fresh".into();
    let create = db.write_account(&new, now_ms(), true);
    assert!(db.get_account("fresh").unwrap().is_none());
    new.account_id = original.account_id.clone();
    new.priority += 1;
    let replace = db.write_account(&new, now_ms(), false);
    assert_eq!(
        db.get_account("pool").unwrap().unwrap().priority,
        original.priority
    );
    let remove = db.delete_account("pool", Some(&original.wrapped_dek_b64));
    assert!(db.get_account("pool").unwrap().is_some());
    assert_eq!(
        [create.is_err(), replace.is_err(), remove.is_err()],
        [true; 3],
        "rolled-back create, replace and remove must all report storage failure"
    );
    let result = engine.edit_account(AccountEdit::Remove {
        account_id: original.account_id.clone(),
        expected_revision: original.credential_revision(),
    });
    assert!(matches!(
        result,
        Err(orch_engine::AccountEditError::Storage)
    ));
}

#[test]
fn concurrent_account_read_does_not_break_guarded_removal() {
    let (engine, _) = pool(1);
    let db = &engine.storage;
    let record = db.get_account("pool").unwrap().unwrap();
    // Hold a real SQLite read transaction across the delete attempt. A WAL
    // writer can finish immediately; a serialized writer can wait for release.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let mut reader = db.pick_reader();
        let snapshot = reader.transaction().unwrap();
        assert!(snapshot
            .prepare("SELECT 1 FROM accounts WHERE account_id='pool'")
            .unwrap()
            .exists([])
            .unwrap());
        let removal = scope.spawn(|| {
            tx.send(()).unwrap();
            let result = db.delete_account("pool", Some(&record.wrapped_dek_b64));
            tx.send(()).unwrap();
            result
        });
        rx.recv().unwrap();
        let _ = rx.recv_timeout(std::time::Duration::from_millis(100));
        snapshot.commit().unwrap();
        drop(reader);
        assert!(removal.join().unwrap().unwrap());
    });
    assert!(db.get_account("pool").unwrap().is_none());
}

#[test]
fn stale_deletion_guard_cannot_remove_a_replacement_even_after_the_read() {
    let (engine, req) = pool(2);
    let old = engine.storage.get_account("pool").unwrap().unwrap();
    engine
        .register_account(RegisterAccountRequest {
            provider: req.provider,
            secret_payload: "local-only".into(),
            ..google()
        })
        .unwrap();
    assert!(!engine
        .storage
        .delete_account("pool", Some(&old.wrapped_dek_b64))
        .unwrap());
    let new = engine.storage.get_account("pool").unwrap().unwrap();
    assert_ne!(old.credential_revision(), new.credential_revision());
    assert_eq!(engine.vault.open_secret(&new).unwrap(), "local-only");
}

#[test]
fn wrong_master_key_cannot_issue_opaque_grants_or_charge_accounts() {
    for provider in [
        AccountProvider::GenericOAuth,
        AccountProvider::Cloudflare,
        AccountProvider::Google,
        AccountProvider::GoogleDrive,
    ] {
        let (mut engine, mut req) = pool(1);
        req.provider = provider.clone();
        engine
            .register_account(RegisterAccountRequest {
                provider,
                secret_payload: "opaque-fixture".into(),
                ..google()
            })
            .unwrap();
        let engine = Arc::get_mut(&mut engine).unwrap();
        engine.vault = EnvelopeVault::from_master_secret("unrelated-test-key").unwrap();
        let rejected = engine.acquire_lease_sync(req.clone()).is_err();
        assert_eq!(counts(engine), (0, 0), "{:?}", req.provider);
        assert!(rejected, "{:?}", req.provider);
    }
}

#[test]
fn rejected_audit_never_spends_quota_and_retry_charges_once() {
    let (engine, req) = pool(1);
    engine
        .storage
        .writer
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_audit BEFORE INSERT ON lease_audit
         BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;",
        )
        .unwrap();
    assert!(engine
        .acquire_lease_sync(req.clone())
        .unwrap_err()
        .contains("fixture audit failure"));
    assert_eq!(counts(&engine), (0, 0));
    engine
        .storage
        .writer
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_audit")
        .unwrap();
    engine.acquire_lease_sync(req.clone()).unwrap();
    assert!(engine.acquire_lease_sync(req).is_err());
    assert_eq!(counts(&engine), (1, 1));
}

fn google() -> RegisterAccountRequest {
    RegisterAccountRequest {
        account_id: "pool".into(),
        label: "fixture".into(),
        provider: AccountProvider::GoogleDrive,
        scopes: vec!["read".into()],
        priority: 1,
        quota_limit: 1,
        quota_window_secs: None,
        secret_payload: json!({"client_id":"test+a","client_secret":"b&c","refresh_token":"x=y"})
            .to_string(),
    }
}

fn token(value: &str, lifetime: u64) -> Result<orch_engine::oauth::GoogleToken, String> {
    Ok(serde_json::from_value(
        json!({"access_token":value,"token_type":"Bearer","expires_in":lifetime}),
    )
    .unwrap())
}

#[tokio::test]
async fn simultaneous_refreshes_cannot_overspend_the_last_quota_unit() {
    let (engine, mut req) = pool(1);
    engine.register_account(google()).unwrap();
    req.provider = AccountProvider::GoogleDrive;
    let barrier = &tokio::sync::Barrier::new(2);
    let refresh = |form: String| async move {
        assert_eq!(
            form,
            "client_id=test%2Ba&client_secret=b%26c&refresh_token=x%3Dy&grant_type=refresh_token"
        );
        barrier.wait().await;
        token("access", 15)
    };
    let (a, b) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(
            engine.acquire_http_lease(req.clone(), refresh),
            engine.acquire_http_lease(req, refresh)
        )
    })
    .await
    .unwrap();
    assert_ne!(a.is_ok(), b.is_ok());
    let grant = a.or(b).unwrap();
    assert_eq!(
        grant.credential_kind,
        IssuedCredentialKind::OAuthAccessToken
    );
    assert_eq!(grant.credential_value, "access");
    assert!(grant.expires_at_ms <= now_ms() + 15_000);
    assert_eq!(counts(&engine), (1, 1));
}

#[tokio::test]
async fn removed_rotated_and_paused_accounts_cannot_finish_an_old_refresh() {
    let (engine, mut req) = pool(1);
    req.provider = AccountProvider::GoogleDrive;
    for action in ["rotate", "revoke", "cool", "remove"] {
        engine.register_account(google()).unwrap();
        let result = engine
            .acquire_http_lease(req.clone(), |_| async {
                match action {
                    "remove" => {
                        engine.remove_account("pool").unwrap();
                    }
                    "rotate" => {
                        engine.register_account(google()).unwrap();
                    }
                    _ => {
                        engine
                            .report_cooldown(ReportAccountCooldownRequest {
                                account_id: "pool".into(),
                                cooldown_secs: if action == "cool" { 120 } else { 0 },
                                mark_unhealthy: action == "revoke",
                                reason: None,
                            })
                            .unwrap();
                    }
                }
                token("stale", 3600)
            })
            .await;
        assert!(result.is_err(), "accepted stale grant after {action}");
        if action == "remove" {
            assert!(engine.storage.get_account("pool").unwrap().is_none());
        } else {
            assert_eq!(counts(&engine), (0, 0));
        }
    }
}

#[tokio::test]
async fn oauth_errors_never_fall_back_to_internal_tokens_or_spend_quota() {
    let (engine, mut req) = pool(1);
    engine.register_account(google()).unwrap();
    req.provider = AccountProvider::GoogleDrive;
    assert!(engine.acquire_lease_sync(req.clone()).is_err());
    for response in [
        Err("refresh unavailable".into()),
        token("", 60),
        token("not valid", 60),
        token(&"a".repeat(8193),60),
        Ok(serde_json::from_value(json!({"access_token":"value","token_type":"mac","expires_in":60})).unwrap()),
        Ok(serde_json::from_value(json!({"access_token":"value","token_type":"Bearer","expires_in":60,"error":"ambiguous"})).unwrap()),
        token("access", 0),
    ] {
        assert!(engine
            .acquire_http_lease(req.clone(), |_| async { response })
            .await
            .is_err());
    }
    assert_eq!(counts(&engine), (0, 0));
    let mut invalid = google();
    invalid.secret_payload = "{".into();
    assert!(engine.register_account(invalid).is_err());
    let mut overflow = google();
    overflow.quota_window_secs = Some(u64::MAX);
    assert!(engine.register_account(overflow).is_err());
    assert_eq!(counts(&engine), (0, 0));
}

#[test]
fn stale_writers_cannot_undo_a_charge_or_recreate_a_deleted_account() {
    let (engine, req) = pool(2);
    let original = engine.storage.get_account("pool").unwrap().unwrap();
    let stale_change = || orch_engine::account_change::AccountChange {
        original: &original,
        replacement: original.clone(),
        audit: None,
        now: now_ms(),
    };
    engine.acquire_lease_sync(req).unwrap();
    assert!(engine.storage.apply_account_change(stale_change()).is_err());
    assert_eq!(counts(&engine), (1, 1));
    engine.remove_account("pool").unwrap();
    assert!(engine.storage.apply_account_change(stale_change()).is_err());
    assert!(engine.storage.get_account("pool").unwrap().is_none());
}

#[test]
fn legacy_accounts_with_missing_window_fields_remain_writable() {
    let (engine, req) = pool(2);
    let acc = engine.storage.get_account("pool").unwrap().unwrap();
    let mut row = serde_json::to_value(acc).unwrap();
    row.as_object_mut().unwrap().remove("quota_window_secs");
    row.as_object_mut().unwrap().remove("quota_reset_at_ms");
    engine
        .storage
        .writer
        .lock()
        .unwrap()
        .execute(
            "UPDATE accounts SET encrypted_json=?1 WHERE account_id='pool'",
            [serde_json::to_string_pretty(&row).unwrap()],
        )
        .unwrap();
    engine.acquire_lease_sync(req).unwrap();
    let summary = engine
        .report_cooldown(ReportAccountCooldownRequest {
            account_id: "pool".into(),
            cooldown_secs: 90,
            mark_unhealthy: false,
            reason: None,
        })
        .unwrap();
    assert!(summary.cooldown_until_ms.is_some());
    assert_eq!(counts(&engine), (1, 1));
}

#[test]
fn every_rolling_window_observes_the_same_minimum() {
    let (engine, _) = pool(1);
    let mut acc = google();
    acc.quota_window_secs = Some(0);
    let first = engine
        .register_account(acc)
        .unwrap()
        .quota_reset_at_ms
        .unwrap();
    let mut record = engine.storage.get_account("pool").unwrap().unwrap();
    record.quota_used = 1;
    assert!(record.refresh_time_windows(first));
    assert_eq!(record.quota_used, 0);
    assert_eq!(record.quota_reset_at_ms, Some(first + 60_000));
    record.quota_used = 1;
    assert!(!record.refresh_time_windows(first + 1));
    assert_eq!(record.quota_used, 1);
}
