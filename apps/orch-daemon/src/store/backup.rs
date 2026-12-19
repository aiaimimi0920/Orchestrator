//! Offline only. Do not initialize a Hub, reconcile tasks, issue tokens or
//! prune staged objects while capturing or checking a recovery point.
use super::*;
use anyhow::ensure;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::PathBuf;

const DB: &str = "hub.sqlite3";
const INDEX: &str = "manifest.json";
const MAX_INDEX: usize = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 65536;

// Do this before creating the persistent lock or opening SQLite for writes.
// Check the enclosing layout rather than relying on case-sensitive filenames.
pub(super) fn reject_in_place(db: &Path) -> Result<()> {
    let dir = db.parent().context("missing database parent")?;
    ensure!(
        !(dir.join(INDEX).try_exists()? && dir.join(DB).try_exists()?),
        "refusing to open a sealed backup in place; restore a separate copy"
    );
    Ok(())
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Entry {
    path: String,
    size: u64,
    sha256: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format_version: u32,
    hub_id: String,
    created_at_ms: u64,
    database: Entry,
    objects: Vec<Entry>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signed {
    manifest: Manifest,
    proof: String,
}
#[derive(Serialize)]
pub struct Receipt {
    hub_id: String,
    created_at_ms: u64,
    objects: usize,
    manifest_sha256: String,
}

fn regular(path: &Path) -> Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_file() && !crate::snapshot_files::linked(&meta),
        "expected regular archive file"
    );
    Ok(meta)
}

fn entry(path: &Path, rel: String, copy: Option<&Path>) -> Result<Entry> {
    let meta = regular(path)?;
    let mut source = File::open(path)?;
    let mut dest = copy.map(File::create_new).transpose()?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = source.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        ensure!(size <= meta.len(), "archive input grew while reading");
        hash.update(&buf[..n]);
        if let Some(to) = &mut dest {
            to.write_all(&buf[..n])?;
        }
    }
    ensure!(size == meta.len(), "archive input changed while reading");
    if let Some(to) = dest {
        to.sync_all()?;
    }
    Ok(Entry {
        path: rel,
        size,
        sha256: hex::encode(hash.finalize()),
    })
}

// Walk the trusted filesystem namespace, not paths supplied by a manifest.
fn inventory(root: &Path, copy: Option<&Path>) -> Result<Vec<Entry>> {
    binding::check_directory(root)?;
    let mut todo = vec![PathBuf::new()];
    let mut objects = Vec::new();
    let mut total = 0usize;
    let mut name_bytes = 0usize;
    while let Some(dir) = todo.pop() {
        if let Some(dest) = copy {
            fs::create_dir(dest.join(&dir))?;
        }
        for item in fs::read_dir(root.join(&dir))? {
            let item = item?;
            let component = item.file_name();
            let name = component.to_str().context("non-UTF8 object name")?;
            ensure!(
                !name.contains(['\\', ':']) && !name.chars().any(char::is_control),
                "unsafe object name"
            );
            let rel = dir.join(name);
            total += 1;
            name_bytes += rel.as_os_str().len();
            ensure!(
                total <= MAX_ENTRIES && name_bytes <= MAX_INDEX && rel.components().count() <= 128,
                "object tree exceeds offline backup limits"
            );
            let path = root.join(&rel);
            let meta = fs::symlink_metadata(&path)?;
            ensure!(
                !crate::snapshot_files::linked(&meta),
                "linked snapshot object"
            );
            if meta.is_dir() {
                todo.push(rel);
                continue;
            }
            let key = rel
                .to_str()
                .context("non-UTF8 object key")?
                .replace('\\', "/");
            objects.push(entry(&path, key, copy.map(|d| d.join(&rel)).as_deref())?);
        }
    }
    objects.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(objects)
}

fn snapshots(db: &Path, id: &str) -> Result<PathBuf> {
    binding::sibling(db, &format!(".snapshots-{id}"))
}

fn vault(secret: &str) -> Result<EnvelopeVault> {
    ensure!(
        secret.trim().len() >= 16 && secret != "orch_dev_master_secret_kek_2026",
        "invalid Native backup key"
    );
    Ok(EnvelopeVault::from_master_secret(secret)?)
}

/// Empty destination must not exist; the signed index is published last.
/// A failed destination is never reused, repaired or silently deleted.
pub fn create(db: &Path, dir: &Path, expected: &str, secret: &str) -> Result<Receipt> {
    binding::require_existing(db, expected)?;
    let vault = vault(secret)?;
    let _lock = binding::claim(db)?;
    let src = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    src.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    binding::verify_identity(&src, &vault, Some(expected))?;
    let root = snapshots(db, expected)?;
    binding::check_directory(&root)?;
    let parent = dir.parent().context("missing archive parent")?;
    binding::check_directory(parent)?;
    ensure!(
        dir.is_absolute()
            && dir.file_name().is_some()
            && !parent.canonicalize()?.starts_with(root.canonicalize()?),
        "backup destination must be a new directory outside the snapshot tree"
    );
    let builder = &mut fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .context("reserve new backup directory")?;
    // Check again after creation for case-insensitive path aliases.
    ensure!(
        !dir.canonicalize()?.starts_with(root.canonicalize()?),
        "recursive backup destination"
    );
    let dest = dir.join(DB);
    {
        File::create_new(&dest)?;
        let mut out = Connection::open_with_flags(&dest, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        let backup = rusqlite::backup::Backup::new(&src, &mut out)?;
        ensure!(
            matches!(backup.step(-1)?, rusqlite::backup::StepResult::Done),
            "SQLite backup busy or incomplete"
        );
        drop(backup);
        let mode: String = out.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
        ensure!(mode == "delete", "archive database not self-contained");
        out.close().map_err(|(_, e)| e)?;
    }
    fs::OpenOptions::new().write(true).open(&dest)?.sync_all()?;
    let manifest = Manifest {
        format_version: 1,
        hub_id: expected.into(),
        created_at_ms: now_ms(),
        database: entry(&dest, DB.into(), None)?,
        objects: inventory(&root, Some(&snapshots(&dest, expected)?))?,
    };
    let proof = vault.native_backup_proof(&serde_json::to_vec(&manifest)?);
    let bytes = serde_json::to_vec(&Signed { manifest, proof })?;
    ensure!(bytes.len() <= MAX_INDEX, "backup manifest too large");
    let mut file = File::create_new(dir.join(INDEX))?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    verify(dir, expected, secret)
}

/// Verifier opens the authenticated, self-contained copy read-only. No schema
/// migration or boot recovery runs. Unlisted SQLite sidecars are not tolerated.
pub fn verify(dir: &Path, expected: &str, secret: &str) -> Result<Receipt> {
    binding::validate_id(expected)?;
    binding::check_directory(dir)?;
    let vault = vault(secret)?;
    let index = dir.join(INDEX);
    ensure!(
        regular(&index)?.len() <= MAX_INDEX as u64,
        "oversized backup manifest"
    );
    let mut bytes = Vec::new();
    File::open(index)?
        .take(MAX_INDEX as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MAX_INDEX, "oversized backup manifest");
    let Signed { manifest: m, proof } =
        serde_json::from_slice(&bytes).context("invalid backup manifest")?;
    ensure!(
        m.format_version == 1
            && m.hub_id == expected
            && orch_vault::constant_time_token_eq(
                &proof,
                &vault.native_backup_proof(&serde_json::to_vec(&m)?)
            ),
        "backup identity, key or signature mismatch"
    );
    let db = dir.join(DB);
    let root = snapshots(&db, expected)?;
    for item in fs::read_dir(dir)? {
        let p = item?.path();
        ensure!(
            p == db || p == root || p == dir.join(INDEX),
            "unexpected backup file or SQLite sidecar"
        );
    }
    ensure!(
        m.database == entry(&db, DB.into(), None)?,
        "backup database digest mismatch"
    );
    ensure!(
        m.objects == inventory(&root, None)?,
        "backup object set or digest mismatch"
    );
    let conn = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    binding::verify_identity(&conn, &vault, Some(expected))?;
    binding::verify_accounts(&conn, &vault)?;
    mcp_clients::verify_archive(&conn)?;
    recovery::verify_records(&conn)?;
    let integrity: String = conn.query_row("PRAGMA integrity_check(1)", [], |r| r.get(0))?;
    ensure!(integrity == "ok", "backup SQLite integrity check failed");
    Ok(Receipt {
        hub_id: m.hub_id,
        created_at_ms: m.created_at_ms,
        objects: m.objects.len(),
        manifest_sha256: hex::encode(Sha256::digest(bytes)),
    })
}
