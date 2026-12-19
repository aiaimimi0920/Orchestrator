use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;

pub(super) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(meta) & 0x400 != 0 {
        return true;
    }
    meta.file_type().is_symlink()
}

// Object keys have already passed the HTTP component checks. Refuse links,
// junctions and non-regular files in restored or manually edited stores.
pub(super) fn check_object(root: &Path, path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(root)?;
    if !meta.is_dir() || linked(&meta) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut current = root.to_owned();
    for part in path
        .strip_prefix(root)
        .map_err(|_| io::ErrorKind::InvalidInput)?
        .components()
    {
        if !matches!(part, std::path::Component::Normal(_)) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        current.push(part);
        let meta = match fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        if linked(&meta)
            || (current == path && !meta.is_file())
            || (current != path && !meta.is_dir())
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(())
}

pub(super) fn read(root: &Path, path: &Path) -> io::Result<Vec<u8>> {
    check_object(root, path)?;
    let file = fs::File::open(path)?;
    let len = file.metadata()?.len();
    if len > super::MAX_SNAPSHOT_BODY_BYTES as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(super::MAX_SNAPSHOT_BODY_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > super::MAX_SNAPSHOT_BODY_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

pub(super) fn publish(path: &Path, bytes: &[u8], nonce: &str) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".orch-upload-{nonce}.tmp"));
    let mut file = fs::File::create_new(&temp)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn unlinked_dir(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) => Ok(m.is_dir() && !linked(&m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn prune_stale_upload_temps(dir: &Path, now_ms: u64) -> io::Result<()> {
    if !unlinked_dir(dir)? {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let is_upload_tmp = name
            .to_str()
            .and_then(|n| n.strip_prefix(".orch-upload-"))
            .and_then(|n| n.strip_suffix(".tmp"))
            .is_some_and(|nonce| {
                !nonce.is_empty()
                    && nonce.len() <= 64
                    && nonce.bytes().all(|b| b.is_ascii_alphanumeric())
            });
        if !is_upload_tmp {
            continue;
        }
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if !meta.is_file() || linked(&meta) {
            continue;
        }
        if let Ok(modified) = meta.modified() {
            let mtime_ms = modified
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            if now_ms.saturating_sub(mtime_ms) >= 3_600_000 {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

pub(super) fn prune_staged(root: &Path, now: u64) -> io::Result<()> {
    if !unlinked_dir(root)? {
        return Ok(());
    }
    let dir = root.join(orch_protocol::STAGED_SNAPSHOT_PREFIX.trim_end_matches('/'));
    if unlinked_dir(&dir)? {
        prune_stale_upload_temps(&dir, now)?;
        // Only our own flat, timestamped object namespace. Never touch CLI latest or arbitrary files.
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some((ts, nonce)) = name
                .to_str()
                .and_then(|n| n.strip_suffix(".bundle.json"))
                .and_then(|n| n.split_once('-'))
            else {
                continue;
            };
            if ts.len() != 16 || nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit())
            {
                continue;
            }
            if let Ok(created) = u64::from_str_radix(ts, 16) {
                let meta = match fs::symlink_metadata(entry.path()) {
                    Ok(m) => m,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                };
                if now.saturating_sub(created) >= 86_400_000 && meta.is_file() && !linked(&meta) {
                    fs::remove_file(entry.path())?;
                }
            }
        }
    }
    let snaps = root.join("snapshots");
    if unlinked_dir(&snaps)? {
        for entry in fs::read_dir(&snaps)? {
            let entry = entry?;
            prune_stale_upload_temps(&entry.path(), now)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn retention_only_removes_expired_generated_objects_and_stale_upload_temps() {
        let root = std::env::temp_dir().join(format!("orch-retention-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir(&root).unwrap();
        let staged = root.join("orch-staging");
        let latest = root.join("snapshots/app/latest.bundle.json");
        let object = |timestamp: u64| {
            staged.join(format!("{timestamp:016x}-{}.bundle.json", "e".repeat(32)))
        };
        let now = 86_400_123;
        let old = object(123);
        let fresh = object(now);
        for path in [&old, &fresh, &latest, &staged.join("manual.json")] {
            publish(path, b"before", "test").unwrap();
        }
        publish(&latest, b"after", "test").unwrap();
        assert_eq!(read(&root, &latest).unwrap(), b"after");

        let stale_tmp = root.join("snapshots/app/.orch-upload-deadbeef01.tmp");
        let fresh_tmp = staged.join(".orch-upload-active02.tmp");
        for (p, ts_ms) in [(&stale_tmp, 1_000u64), (&fresh_tmp, now - 60_000)] {
            let f = fs::File::create(p).unwrap();
            f.set_modified(UNIX_EPOCH + Duration::from_millis(ts_ms))
                .unwrap();
        }

        prune_staged(&root, now).unwrap();
        assert!(!old.exists());
        assert!(!stale_tmp.exists(), "stale >1h upload temp must be swept");
        assert!(fresh_tmp.exists(), "in-flight <1h upload temp must stay");
        assert_eq!(fs::read(fresh).unwrap(), b"before");
        assert!(staged.join("manual.json").exists());
        assert_eq!(fs::read(&latest).unwrap(), b"after");

        let oversized = staged.join("too-big.json");
        fs::File::create(&oversized)
            .unwrap()
            .set_len(super::super::MAX_SNAPSHOT_BODY_BYTES as u64 + 1)
            .unwrap();
        assert!(read(&root, &oversized).is_err());

        fs::remove_dir_all(root).unwrap();
    }
}
