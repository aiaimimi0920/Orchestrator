use super::MAX_SINGLE_FILE_BYTES;
use crate::paths::{is_link, metadata_without_link, portable_segment};
use anyhow::{ensure, Context, Result};
use std::path::{Path, PathBuf};

const EXCLUDED_DIRS: &[&str] = &[
    ".git",
    ".ssh",
    ".aws",
    ".gnupg",
    ".azure",
    ".kube",
    "target",
    "build",
    "dist",
    "node_modules",
    ".wrangler",
    ".tmp",
    "tmp",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".cache",
    ".turbo",
    ".vite",
    "release",
    "_remote",
];

fn excluded(name: &str, directory: bool) -> bool {
    let name = name.to_ascii_lowercase();
    // A linked Git worktree uses a .git file instead of a directory.
    name == ".git"
        || name == ".env"
        || (name.starts_with(".env.") && name != ".env.example")
        || name == ".dev.vars"
        || name.starts_with(".dev.vars.")
        || matches!(
            name.as_str(),
            ".npmrc"
                | ".pypirc"
                | ".netrc"
                | "_netrc"
                | "orch-node-credentials.json"
                | "id_ed25519"
                | "id_rsa"
                | "id_ecdsa"
                | "id_dsa"
        )
        || if directory {
            EXCLUDED_DIRS.contains(&name.as_str())
                || ["target-", "target_", ".tmp-", "tmp-"]
                    .iter()
                    .any(|s| name.starts_with(s))
        } else {
            [
                ".sqlite3",
                ".sqlite3-wal",
                ".sqlite3-shm",
                ".sqlite3-journal",
                ".sqlite",
                ".sqlite-wal",
                ".sqlite-shm",
                ".sqlite-journal",
                ".pem",
                ".key",
                ".p12",
                ".pfx",
                ".pyc",
                ".tmp",
            ]
            .iter()
            .any(|s| name.ends_with(s))
        }
}

/// Packing and pruning must visit exactly the same set of managed files.
pub(super) fn walk(
    dir: &Path,
    prefix: &str,
    prune_empty: bool,
    visit: &mut impl FnMut(&Path, &str) -> Result<()>,
) -> Result<()> {
    for entry in
        std::fs::read_dir(dir).with_context(|| format!("read directory {}", dir.display()))?
    {
        let entry = entry?;
        let path = entry.path();
        let meta = std::fs::symlink_metadata(&path)?;
        if is_link(&meta) {
            continue;
        }
        let os_name = entry.file_name();
        let Some(name) = os_name.to_str() else {
            continue;
        };
        if !portable_segment(name) || excluded(name, meta.is_dir()) {
            continue;
        }
        let rel = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        if meta.is_dir() {
            walk(&path, &rel, prune_empty, visit)?;
            if prune_empty && std::fs::read_dir(&path)?.next().is_none() {
                std::fs::remove_dir(path)?;
            }
        } else if meta.is_file() && meta.len() <= MAX_SINGLE_FILE_BYTES {
            visit(&path, &rel)?;
        }
    }
    Ok(())
}

pub(super) fn check_root(root: &Path) -> Result<()> {
    crate::paths::scratch_directory(root)?;
    Ok(())
}

pub(super) fn require_empty(root: &Path) -> Result<()> {
    if metadata_without_link(root)?.is_some() {
        ensure!(
            std::fs::read_dir(root)?.next().transpose()?.is_none(),
            "snapshot-pull requires a new or empty destination; existing files were not changed"
        );
    }
    Ok(())
}

pub(super) fn create_file(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let parent = path.parent().context("missing snapshot parent")?;
    check_root(parent)?;
    std::fs::create_dir_all(parent)?;
    let mut file = std::fs::File::create_new(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

pub(super) fn target(root: &Path, rel: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    let mut segments = rel.split('/').peekable();
    while let Some(name) = segments.next() {
        let directory = segments.peek().is_some();
        ensure!(
            portable_segment(name) && !excluded(name, directory),
            "invalid or unmanaged snapshot path: {rel}"
        );
        path.push(name);
        if let Some(meta) = metadata_without_link(&path)? {
            ensure!(
                if directory {
                    meta.is_dir()
                } else {
                    meta.is_file() && meta.len() <= MAX_SINGLE_FILE_BYTES
                },
                "snapshot target conflicts with local data: {rel}"
            );
        }
    }
    Ok(path)
}

// Replace the directory entry instead of mutating a possibly hard-linked file in place.
pub(super) fn write_file(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::{ErrorKind, Write};
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let parent = path.parent().context("missing snapshot parent")?;
    std::fs::create_dir_all(parent)?;
    loop {
        let tmp = parent.join(format!(
            ".orch-write-{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut file = match std::fs::File::create_new(&tmp) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        };
        let result = file.write_all(bytes);
        #[cfg(unix)]
        let result = result.and_then(|_| {
            use std::os::unix::fs::PermissionsExt;
            match std::fs::metadata(path) {
                Ok(m) => file.set_permissions(std::fs::Permissions::from_mode(
                    m.permissions().mode() & 0o777,
                )),
                Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            }
        });
        drop(file);
        if let Err(e) = result.and_then(|_| std::fs::rename(&tmp, path)) {
            std::fs::remove_file(tmp).context("clean up failed snapshot write")?;
            return Err(e.into());
        }
        return Ok(());
    }
}

#[cfg(test)]
mod tests {
    use super::super::{pack_workspace_snapshot, restore_new_workspace, unpack_workspace_snapshot};
    use std::fs;

    #[test]
    fn sensitive_files_are_neither_transferred_nor_pruned_and_restore_never_overwrites() {
        let root =
            std::env::temp_dir().join(format!("snapshot-local-state-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let dest = root.join("restore");
        let source = root.join("source");
        fs::create_dir(&source).unwrap();
        let empty = pack_workspace_snapshot(&source, "test").unwrap();
        let excluded = [
            ".env",
            ".env.local",
            ".ENV.Production",
            ".dev.vars",
            ".dev.vars.preview",
            "assets/auth.key",
            "test.pem",
            "config/.npmrc",
            ".ssh/config",
            ".aws/credentials",
            "orch-node-credentials.json",
            "store.sqlite-wal",
        ];
        for name in excluded {
            let file = source.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "fixture-only").unwrap();
            assert!(super::target(&source, name).is_err());
        }
        fs::write(source.join(".env.example"), "sample").unwrap();
        let bundle = pack_workspace_snapshot(&source, "test").unwrap();
        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].rel_path, ".env.example");
        assert_eq!(restore_new_workspace(&bundle, &dest).unwrap(), 1);
        fs::write(dest.join(".env.example"), "draft").unwrap();
        assert!(restore_new_workspace(&bundle, &dest).is_err());
        assert!(restore_new_workspace(&empty, &dest).is_err());
        assert!(super::create_file(&dest.join(".env.example"), b"other").is_err());
        assert_eq!(
            fs::read_to_string(dest.join(".env.example")).unwrap(),
            "draft"
        );
        unpack_workspace_snapshot(&empty, &source).unwrap();
        for name in excluded {
            assert_eq!(
                fs::read_to_string(source.join(name)).unwrap(),
                "fixture-only"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}
