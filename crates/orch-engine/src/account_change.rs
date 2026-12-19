//! A single SQLite statement works in both native WAL and Durable Objects
//! (where raw BEGIN/COMMIT are unavailable). The view stores no credentials.
use orch_protocol::ShortLivedLeaseGrant;
use orch_vault::EncryptedAccountRecord;
use serde_json::json;

pub const VIEW: &str = "CREATE VIEW IF NOT EXISTS orch_account_change_v1
    (account_id, original, replacement, audit, stamp) AS
    SELECT account_id, encrypted_json, NULL, NULL, updated_at_ms FROM accounts WHERE 0";

pub const TRIGGER: &str = "CREATE TRIGGER IF NOT EXISTS orch_apply_account_change_v1
    INSTEAD OF INSERT ON orch_account_change_v1 BEGIN
        UPDATE accounts SET encrypted_json = NEW.replacement, updated_at_ms = NEW.stamp
        WHERE account_id = NEW.account_id AND encrypted_json = NEW.original;
        SELECT RAISE(ABORT, 'account changed; retry selection') WHERE changes() <> 1;
        INSERT INTO lease_audit (lease_id, account_id, task_id, scopes_json, expires_at_ms, created_at_ms)
        SELECT json_extract(NEW.audit, '$.lease_id'), NEW.account_id,
               json_extract(NEW.audit, '$.task_id'), json_extract(NEW.audit, '$.scopes'),
               json_extract(NEW.audit, '$.expires_at_ms'), NEW.stamp
        WHERE NEW.audit IS NOT NULL;
    END";

pub const APPLY: &str = "INSERT INTO orch_account_change_v1
    (account_id, original, replacement, audit, stamp) VALUES (?1, ?2, ?3, ?4, ?5)";
pub const READ: &str = "SELECT encrypted_json AS json_col FROM accounts WHERE account_id = ?1";

pub const CREATE: &str = "INSERT INTO accounts (account_id, provider, priority, encrypted_json, updated_at_ms)
    VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(account_id) DO NOTHING RETURNING account_id AS json_col";
pub const UPSERT: &str =
    "INSERT INTO accounts (account_id, provider, priority, encrypted_json, updated_at_ms)
    VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(account_id) DO UPDATE SET
    provider=excluded.provider, priority=excluded.priority, encrypted_json=excluded.encrypted_json,
    updated_at_ms=excluded.updated_at_ms RETURNING account_id AS json_col";
pub const DELETE: &str = "DELETE FROM accounts WHERE account_id=?1
    AND (?2 IS NULL OR json_extract(encrypted_json, '$.wrapped_dek_b64')=?2)
    RETURNING account_id AS json_col";

/// Updates quota, cooldown or the sealed credential, never the indexed
/// provider or priority. Never pass the issued credential to the audit store.
pub struct AccountChange<'a> {
    pub original: &'a EncryptedAccountRecord,
    pub replacement: EncryptedAccountRecord,
    pub audit: Option<String>,
    pub now: u64,
}

impl<'a> AccountChange<'a> {
    pub(crate) fn new(original: &'a EncryptedAccountRecord, now: u64) -> Self {
        let mut replacement = original.clone();
        replacement.refresh_time_windows(now);
        Self {
            original,
            replacement,
            audit: None,
            now,
        }
    }

    pub(crate) fn charge(mut self, grant: &ShortLivedLeaseGrant, task_id: Option<&str>) -> Self {
        self.replacement.quota_used = self.replacement.quota_used.saturating_add(1);
        self.audit = Some(
            json!({
                "lease_id":grant.lease_id, "task_id":task_id,
                "scopes":grant.scopes, "expires_at_ms":grant.expires_at_ms
            })
            .to_string(),
        );
        self
    }

    // Compare the selection semantically, then bind the exact stored bytes to
    // APPLY. Older records can omit optional window fields or use another key
    // order. Never silently discard an unrecognised field from a newer writer.
    pub fn checked_replacement(&self, stored: &str) -> Result<Option<String>, String> {
        if self.original.provider != self.replacement.provider
            || self.original.priority != self.replacement.priority
            || self.original.account_id != self.replacement.account_id
        {
            return Err("account change would invalidate indexes".into());
        }
        let expected = serde_json::to_string(self.original).map_err(|e| e.to_string())?;
        if expected != stored {
            let mut row: serde_json::Value =
                serde_json::from_str(stored).map_err(|e| e.to_string())?;
            let fields = row.as_object_mut().ok_or("invalid stored account")?;
            for name in ["quota_window_secs", "quota_reset_at_ms"] {
                fields.entry(name).or_insert(serde_json::Value::Null);
            }
            if row != serde_json::to_value(self.original).map_err(|e| e.to_string())? {
                return Ok(None);
            }
        }
        serde_json::to_string(&self.replacement)
            .map(Some)
            .map_err(|e| e.to_string())
    }
}
