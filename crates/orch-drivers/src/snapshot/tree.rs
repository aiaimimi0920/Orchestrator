use super::MAX_SINGLE_FILE_BYTES;
use crate::paths::{is_link, metadata_without_link, portable_segment};
use anyhow::{ensure, Context, Result};
use std::path::{Path, PathBuf};

const EXCLUDED_DIRS: &[&str] = &[
    ".git",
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
        || if directory {
            EXCLUDED_DIRS.contains(&name.as_str())
                || ["target-", "target_", ".tmp-", "tmp-"]
                    .iter()
                    .any(|s| name.starts_with(s))
        } else {
            [".sqlite3", ".sqlite3-wal", ".sqlite3-shm", ".pyc", ".tmp"]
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
    for ancestor in std::path::absolute(root)?.ancestors() {
        if let Some(meta) = metadata_without_link(ancestor)? {
            ensure!(
                meta.is_dir(),
                "snapshot root must be a directory: {}",
                ancestor.display()
            );
        }
    }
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
