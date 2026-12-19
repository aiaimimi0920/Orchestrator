//! Both hosts run these independent, bounded SQLite writes on maintenance
//! ticks. Never rely on physical deletion to enforce credential lifetimes.

pub const LEASE_AUDIT_MS: u64 = 7 * 86_400_000;

const PAIRING: &str = "DELETE FROM pairing_codes WHERE rowid IN (
    SELECT rowid FROM pairing_codes WHERE expires_at_ms<=?1 ORDER BY expires_at_ms LIMIT 256)";
const AUDITS: &str = "DELETE FROM lease_audit WHERE rowid IN (
    SELECT rowid FROM lease_audit WHERE created_at_ms<=?1 ORDER BY created_at_ms LIMIT 256)";

/// One indexed min per unbounded table. The client registry holds at most 128
/// rows. A NULL deadline means an idle workspace need not keep waking up.
pub const NEXT: &str = "SELECT min(due) AS deadline FROM (
    SELECT min(expires_at_ms) AS due FROM pairing_codes
    UNION ALL SELECT min(created_at_ms)+?1 FROM lease_audit
    UNION ALL SELECT min(expires_at_ms) FROM mcp_clients)";

/// Report only the affected tables, not SQLite errors containing private data.
/// One broken table must not block cleanup of the other two.
pub fn sweep<E>(
    now_ms: u64,
    mut execute: impl FnMut(&str, i64) -> Result<(), E>,
) -> Result<(), String> {
    let now = i64::try_from(now_ms).map_err(|_| "invalid maintenance time")?;
    let mut failed = Vec::new();
    for (name, sql, cutoff) in [
        ("pairing_codes", PAIRING, now),
        ("lease_audit", AUDITS, now - LEASE_AUDIT_MS as i64),
        ("mcp_clients", crate::mcp_clients::PRUNE, now),
    ] {
        if execute(sql, cutoff).is_err() {
            failed.push(name);
        }
    }
    if failed.is_empty() {
        Ok(())
    } else {
        Err(failed.join(","))
    }
}
