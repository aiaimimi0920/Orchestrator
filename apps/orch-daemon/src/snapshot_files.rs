use std::fs;
use std::io::{self, Write};
use std::path::Path;

pub(super) fn publish(path: &Path, bytes: &[u8], nonce: &str) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".orch-upload-{nonce}.tmp"));
    let mut file = fs::File::create_new(&temp)?;
    let written = file.write_all(bytes);
    drop(file);
    let result = written.and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub(super) fn prune_staged(root: &Path, now: u64) -> io::Result<()> {
    let dir = root.join(orch_protocol::STAGED_SNAPSHOT_PREFIX.trim_end_matches('/'));
    // Never follow symlinks or Windows junctions for retention.
    for p in [root, &dir] {
        let meta = match fs::symlink_metadata(p) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        if !meta.file_type().is_dir() {
            return Ok(());
        }
        #[cfg(windows)]
        if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
            return Ok(());
        }
    }
    // Only our own flat, timestamped object namespace. Never touch CLI latest or arbitrary files.
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some((ts, nonce)) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".bundle.json"))
            .and_then(|n| n.split_once('-'))
        else {
            continue;
        };
        if ts.len() != 16 || nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        if let Ok(created) = u64::from_str_radix(ts, 16) {
            if now.saturating_sub(created) >= 86_400_000 && entry.file_type()?.is_file() {
                fs::remove_file(entry.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retention_only_removes_expired_generated_objects() {
        let root = std::env::temp_dir().join(format!("orch-retention-{}", std::process::id()));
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
        prune_staged(&root, now).unwrap();
        assert!(!old.exists());
        assert_eq!(fs::read(fresh).unwrap(), b"before");
        assert!(staged.join("manual.json").exists());
        assert_eq!(fs::read(latest).unwrap(), b"after");
        fs::remove_dir_all(root).unwrap();
    }
}
