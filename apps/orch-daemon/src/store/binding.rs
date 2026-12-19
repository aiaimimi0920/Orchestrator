//! A disk Hub owns one DB, a sibling snapshot directory and a signing domain.
//! Never import the old cwd-wide .tmp/hub-snapshots namespace automatically.
use super::*;
use anyhow::ensure;
use std::fs::{self, File, OpenOptions};
use std::path::PathBuf;

pub(super) struct NativeBinding {
    pub(super) id: String,
    snapshots: PathBuf,
    ephemeral_snapshots: bool,
    // Held for the lifetime of the WAL pool, released by the OS even on crash.
    _lock: Option<File>,
}

impl Drop for NativeBinding {
    fn drop(&mut self) {
        if self.ephemeral_snapshots {
            let _ = fs::remove_dir_all(&self.snapshots);
        }
    }
}

impl SqliteHubStorage {
    pub(crate) fn hub_id(&self) -> Result<&str> {
        Ok(&self
            .binding
            .as_ref()
            .context("missing native Hub binding")?
            .id)
    }

    pub(crate) fn snapshot_dir(&self) -> Result<PathBuf> {
        Ok(self
            .binding
            .as_ref()
            .context("missing native Hub binding")?
            .snapshots
            .clone())
    }
}

pub(super) fn sibling(path: &Path, suffix: &str) -> Result<PathBuf> {
    let mut name = path
        .file_name()
        .context("expected a database filename")?
        .to_owned();
    name.push(suffix);
    Ok(path.with_file_name(name))
}

pub(super) fn claim(db: &Path) -> Result<File> {
    super::backup::reject_in_place(db)?;
    let path = sibling(db, ".orch.lock")?;
    for file in [
        db,
        &path,
        &sibling(db, "-wal")?,
        &sibling(db, "-shm")?,
        &sibling(db, "-journal")?,
    ] {
        match fs::symlink_metadata(file) {
            Ok(meta) => ensure!(
                meta.is_file() && !crate::snapshot_files::linked(&meta),
                "expected regular database and lock files"
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    lock.try_lock()
        .context("cannot claim database; check for another running Hub")?;
    Ok(lock)
}

pub(super) fn validate_id(id: &str) -> Result<()> {
    ensure!(
        id.len() == 32
            && id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "expected 32 lowercase hex characters for Hub ID"
    );
    Ok(())
}

pub(super) fn require_existing(db: &Path, expected: &str) -> Result<()> {
    validate_id(expected)?;
    ensure!(
        db.is_absolute(),
        "an existing Hub requires an absolute --db or ORCH_DB_PATH"
    );
    check_directory(db.parent().context("missing database parent")?)?;
    let m = fs::symlink_metadata(db).context("expected existing Hub database")?;
    ensure!(
        m.is_file() && m.len() > 0 && !crate::snapshot_files::linked(&m),
        "expected nonempty regular Hub database"
    );
    Ok(())
}

pub(super) fn check_directory(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute()
            && !path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)),
        "expected an absolute local path without parent traversal"
    );
    #[cfg(windows)]
    ensure!(
        matches!(path.components().next(),Some(std::path::Component::Prefix(p))
        if matches!(p.kind(),std::path::Prefix::Disk(b'C'|b'c')|std::path::Prefix::VerbatimDisk(b'C'|b'c'))),
        "expected local C: storage"
    );
    for p in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let m = fs::symlink_metadata(p)?;
        ensure!(
            m.is_dir() && !crate::snapshot_files::linked(&m),
            "expected an unlinked local directory"
        );
    }
    Ok(())
}

pub(super) fn verify_identity(
    conn: &Connection,
    vault: &EnvelopeVault,
    expected: Option<&str>,
) -> Result<String> {
    let (id, proof): (String, String) = conn.query_row(
        "SELECT hub_id,proof FROM orch_native_binding WHERE singleton=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    validate_id(&id)?;
    ensure!(
        expected.is_none_or(|v| v == id)
            && orch_vault::constant_time_token_eq(&proof, &vault.native_binding_proof(&id)),
        "Native Hub identity or master secret mismatch"
    );
    if expected.is_some() {
        for table in [
            "nodes",
            "tasks",
            "task_deps",
            "task_events",
            "accounts",
            "pairing_codes",
            "lease_audit",
        ] {
            ensure!(has_table(conn, table)?, "incomplete Native Hub schema");
        }
    }
    Ok(id)
}

pub(super) fn has_table(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

fn verify_legacy(conn: &Connection, vault: &EnvelopeVault) -> Result<()> {
    if !has_table(conn, "accounts")? {
        let empty: bool = conn.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table')",
            [],
            |row| row.get(0),
        )?;
        ensure!(
            empty,
            "unrecognized legacy database; refusing to initialize"
        );
        return Ok(());
    }
    ensure!(
        has_table(conn, "tasks")? && has_table(conn, "nodes")?,
        "incomplete legacy Hub database"
    );
    verify_accounts(conn, vault)?;
    eprintln!(
        "binding legacy Native Hub; reissue tokens and verify snapshots independently before use"
    );
    Ok(())
}

// Check every envelope both at first binding and in the sealed recovery copy.
pub(super) fn verify_accounts(conn: &Connection, vault: &EnvelopeVault) -> Result<()> {
    let mut stmt = conn.prepare("SELECT account_id,encrypted_json FROM accounts")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let record: EncryptedAccountRecord = serde_json::from_str(&row.get::<_, String>(1)?)
            .map_err(|_| anyhow::anyhow!("invalid account record"))?;
        ensure!(
            record.account_id == row.get::<_, String>(0)? && vault.open_secret(&record).is_ok(),
            "cannot verify account; check the original master secret and backup"
        );
    }
    Ok(())
}

pub(super) fn bind(
    conn: &mut Connection,
    vault: &mut EnvelopeVault,
    db: &Path,
    lock: Option<File>,
    expected: Option<&str>,
) -> Result<NativeBinding> {
    let Some(lock) = lock else {
        let id = NativeClock.random_hex(16);
        vault.scope_native_signatures(&id);
        let snapshots = std::env::temp_dir().join(format!("orch_hub_snaps_{id}"));
        fs::create_dir(&snapshots)?;
        return Ok(NativeBinding {
            id,
            snapshots,
            ephemeral_snapshots: true,
            _lock: None,
        });
    };
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let existing = has_table(&tx, "orch_native_binding")?;
    let id = if existing {
        verify_identity(&tx, vault, expected)?
    } else {
        ensure!(
            expected.is_none(),
            "refusing to initialize or bind an unrecognized Hub"
        );
        verify_legacy(&tx, vault)?;
        let id = NativeClock.random_hex(16);
        tx.execute_batch("CREATE TABLE orch_native_binding (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), hub_id TEXT NOT NULL, proof TEXT NOT NULL
        )")?;
        tx.execute(
            "INSERT INTO orch_native_binding VALUES(1,?1,?2)",
            params![id, vault.native_binding_proof(&id)],
        )?;
        id
    };
    let snapshots = sibling(&db.canonicalize()?, &format!(".snapshots-{id}"))?;
    if !existing {
        let dir = &mut fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dir.mode(0o700);
        }
        dir.create(&snapshots)?;
    }
    let meta = fs::symlink_metadata(&snapshots).context(
        "missing bound snapshot directory; restore the matching database and snapshots together",
    )?;
    ensure!(
        meta.is_dir() && !crate::snapshot_files::linked(&meta),
        "invalid bound snapshot directory"
    );
    tx.commit()?;
    vault.scope_native_signatures(&id);
    Ok(NativeBinding {
        id,
        snapshots,
        ephemeral_snapshots: false,
        _lock: Some(lock),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    const MASTER: &str = "fixture-native-master-key";

    fn db() -> PathBuf {
        std::env::temp_dir().join(format!("orch-binding-{}.db", NativeClock.random_hex(12)))
    }

    #[test]
    fn scoped_tokens_and_tickets_survive_restart_but_not_another_database() {
        let path = db();
        let (a, ..) = open_native_engine(&path, MASTER).unwrap();
        let (b, ..) = open_native_engine(db(), MASTER).unwrap();
        let issued = a
            .create_mcp_share_token(CreateMcpShareTokenRequest {
                label: "fixture".into(),
                scopes: vec![McpTokenScope::TasksRead],
                ttl_secs: 300,
            })
            .unwrap();
        let share = issued.mcp_token;
        let exp = now_ms() + 30_000;
        let sig = a.vault.sign_snapshot_ticket("GET", "test", exp);
        assert!(b.vault.verify_mcp_share_token(&share, now_ms()).is_none());
        assert!(!b
            .vault
            .verify_snapshot_ticket("GET", "test", exp, &sig, now_ms()));
        drop(a);
        let (after, ..) = open_native_engine(&path, MASTER).unwrap();
        assert!(after
            .vault
            .verify_mcp_share_token(&share, now_ms())
            .is_some());
        assert!(after
            .vault
            .verify_snapshot_ticket("GET", "test", exp, &sig, now_ms()));
        assert!(after.verify_mcp_bearer(&share, "admin").is_some());
        assert_eq!(after.mcp_clients().unwrap()[0].token_id, issued.token_id);
        assert!(after.revoke_mcp_client(&issued.token_id).unwrap());
        drop(after);
        let (again, ..) = open_native_engine(&path, MASTER).unwrap();
        assert!(again.mcp_clients().unwrap().is_empty());
        assert!(again.verify_mcp_bearer(&share, "admin").is_none());
    }

    #[test]
    fn legacy_accounts_must_decrypt_before_first_binding_and_remain_readable() {
        let path = db();
        let old = SqliteHubStorage::open(&path, HealthMetrics::default(), broadcast::channel(1).0)
            .unwrap();
        let vault = EnvelopeVault::from_master_secret(MASTER).unwrap();
        let record = vault
            .seal_account(
                "test",
                "test",
                AccountProvider::Cloudflare,
                vec![],
                "fixture-secret",
                0,
                None,
                1,
                1,
                [3; 32],
                [4; 12],
                [5; 12],
            )
            .unwrap();
        old.writer
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO accounts VALUES('test','cloudflare',1,?1,1)",
                [serde_json::to_string(&record).unwrap()],
            )
            .unwrap();
        drop(old);
        assert!(open_native_engine(&path, "wrong-legacy-key").is_err());
        let (hub, ..) = open_native_engine(&path, MASTER).unwrap();
        let loaded = hub.storage.get_account("test").unwrap().unwrap();
        assert_eq!(hub.vault.open_secret(&loaded).unwrap(), "fixture-secret");
    }

    #[test]
    fn restoring_database_without_its_snapshot_directory_is_not_an_empty_new_hub() {
        let path = db();
        let (hub, ..) = open_native_engine(&path, MASTER).unwrap();
        drop(hub);
        let copy = db();
        fs::copy(&path, &copy).unwrap();
        assert!(open_native_engine(copy, MASTER).is_err());
    }
}
