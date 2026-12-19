//! Strictly read-only offline SQLite Hub preflight (`--inspect-db`).
//! Opens the database with `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON`,
//! never creates `.orch.lock` or WAL files, verifies `PRAGMA quick_check(1)`,
//! validates `orch_native_binding` (or classifies legacy unbound state), and
//! verifies every account envelope decrypts under `ORCH_MASTER_SECRET`.

use super::*;
use anyhow::ensure;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::path::Path;

#[derive(Debug, Serialize)]
pub struct DbInspectionReceipt {
    pub binding_state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    pub snapshot_dir_present: bool,
    pub wal_present: bool,
    pub nodes_total: u64,
    pub tasks_total: u64,
    pub tasks_in_flight: u64,
    pub accounts_total: u64,
    pub mcp_clients_total: u64,
}

pub fn inspect_db(
    db: &Path,
    expected: Option<&str>,
    master_secret: &str,
) -> Result<DbInspectionReceipt> {
    ensure!(
        master_secret.trim().len() >= 16 && master_secret != "orch_dev_master_secret_kek_2026",
        "set a private ORCH_MASTER_SECRET (at least 16 bytes)"
    );
    if let Some(id) = expected {
        binding::validate_id(id)?;
    }
    ensure!(
        db.is_absolute(),
        "--inspect-db requires an absolute database path"
    );
    binding::check_directory(db.parent().context("missing database parent")?)?;
    super::backup::reject_in_place(db)?;
    let meta = fs::symlink_metadata(db).context("expected existing Hub database")?;
    ensure!(
        meta.is_file() && meta.len() > 0 && !crate::snapshot_files::linked(&meta),
        "expected nonempty regular Hub database"
    );

    let lock_path = binding::sibling(db, ".orch.lock")?;
    let mut held_lock = None;
    if let Ok(lock_meta) = fs::symlink_metadata(&lock_path) {
        ensure!(
            lock_meta.is_file() && !crate::snapshot_files::linked(&lock_meta),
            "invalid lock file next to Hub database"
        );
        let file = OpenOptions::new().read(true).write(true).open(&lock_path)?;
        file.try_lock()
            .context("database is locked by an active Hub; stop Hub before offline inspection")?;
        held_lock = Some(file);
    }

    let wal_path = binding::sibling(db, "-wal")?;
    let wal_present = fs::symlink_metadata(&wal_path)
        .ok()
        .is_some_and(|m| m.is_file() && m.len() > 0);

    let vault =
        EnvelopeVault::from_master_secret(master_secret).context("invalid ORCH_MASTER_SECRET")?;
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;")?;
    let integrity: String = conn.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
    ensure!(integrity == "ok", "SQLite quick_check failed");

    let (binding_state, hub_id, snapshot_dir_present) =
        if binding::has_table(&conn, "orch_native_binding")? {
            let id = binding::verify_identity(&conn, &vault, expected)?;
            let snap_dir = binding::sibling(&db.canonicalize()?, &format!(".snapshots-{id}"))?;
            let snap_ok = fs::symlink_metadata(&snap_dir)
                .ok()
                .is_some_and(|m| m.is_dir() && !crate::snapshot_files::linked(&m));
            ensure!(
                snap_ok,
                "missing or linked bound snapshot directory for Hub"
            );
            ("bound", Some(id), true)
        } else {
            ensure!(
                expected.is_none(),
                "expected Hub ID specified, but database is not yet bound"
            );
            ensure!(
                binding::has_table(&conn, "tasks")?
                    && binding::has_table(&conn, "nodes")?
                    && binding::has_table(&conn, "accounts")?,
                "unrecognized or incomplete legacy database"
            );
            ("legacy_unbound", None, false)
        };

    binding::verify_accounts(&conn, &vault)?;

    let count = |sql: &str| -> Result<u64> {
        let v: i64 = conn.query_row(sql, [], |r| r.get(0))?;
        Ok(u64::try_from(v).unwrap_or(0))
    };
    let nodes_total = count("SELECT COUNT(*) FROM nodes")?;
    let tasks_total = count("SELECT COUNT(*) FROM tasks")?;
    let tasks_in_flight =
        count("SELECT COUNT(*) FROM tasks WHERE state IN ('dispatched','running')")?;
    let accounts_total = count("SELECT COUNT(*) FROM accounts")?;
    let mcp_clients_total = if binding::has_table(&conn, "mcp_clients")? {
        count("SELECT COUNT(*) FROM mcp_clients")?
    } else {
        0
    };

    drop(held_lock);
    Ok(DbInspectionReceipt {
        binding_state,
        hub_id,
        snapshot_dir_present,
        wal_present,
        nodes_total,
        tasks_total,
        tasks_in_flight,
        accounts_total,
        mcp_clients_total,
    })
}
