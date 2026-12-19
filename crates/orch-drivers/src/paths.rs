use anyhow::{ensure, Result};
use std::fs::Metadata;
use std::path::{Component, Path};

/// Names travel between Windows and Unix nodes; use a single, unambiguous spelling.
pub(crate) fn portable_segment(name: &str) -> bool {
    orch_protocol::portable_file_segment(name)
        && matches!(
            Path::new(name).components().next(),
            Some(Component::Normal(_))
        )
}

pub(crate) fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

pub fn metadata_without_link(path: &Path) -> Result<Option<Metadata>> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(!is_link(&meta), "refusing linked path: {}", path.display());
            Ok(Some(meta))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Check ancestors in order before resolving any children through them.
/// Call again at use time: a project directory can change after discovery.
pub fn checked_directory(path: &Path) -> Result<std::path::PathBuf> {
    directory(path, false)
}

/// Scratch roots may be new. Reject a redirected ancestor *before* creating
/// any directories, including the case where the leaf does not yet exist.
pub(crate) fn scratch_directory(path: &Path) -> Result<std::path::PathBuf> {
    directory(path, true)
}

fn directory(path: &Path, allow_missing: bool) -> Result<std::path::PathBuf> {
    let path = std::path::absolute(path)?;
    #[cfg(windows)]
    {
        const DRIVE_FIXED: u32 = 3;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetDriveTypeW(root_path_name: *const u16) -> u32;
        }
        let drive = match path.components().next() {
            Some(Component::Prefix(p)) => match p.kind() {
                std::path::Prefix::Disk(d) | std::path::Prefix::VerbatimDisk(d)
                    if d.is_ascii_alphabetic() =>
                {
                    Some(d.to_ascii_uppercase())
                }
                _ => None,
            },
            _ => None,
        };
        let is_fixed = drive.is_some_and(|d| {
            let root = [u16::from(d), u16::from(b':'), u16::from(b'\\'), 0];
            // SAFETY: `root` is a valid NUL-terminated UTF-16 drive root `"X:\\\0"`.
            unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_FIXED }
        });
        ensure!(is_fixed, "expected a local fixed-drive directory");
    }
    ensure!(
        !path.components().any(|c| matches!(c, Component::ParentDir)),
        "unexpected parent directory"
    );
    let mut stack_ancestors: [Option<&Path>; 16] = [None; 16];
    let mut depth = 0usize;
    let mut overflow_ancestors: Option<Vec<&Path>> = None;
    for anc in path.ancestors() {
        if let Some(vec) = &mut overflow_ancestors {
            vec.push(anc);
        } else if depth < stack_ancestors.len() {
            stack_ancestors[depth] = Some(anc);
            depth += 1;
        } else {
            let mut vec = Vec::with_capacity(32);
            for slot in stack_ancestors.iter().flatten() {
                vec.push(*slot);
            }
            vec.push(anc);
            overflow_ancestors = Some(vec);
        }
    }
    let check_dir = |dir: &Path| -> Result<bool> {
        let meta = metadata_without_link(dir)?;
        if allow_missing && meta.is_none() {
            return Ok(true);
        }
        ensure!(
            meta.is_some_and(|m| m.is_dir()),
            "not a directory: {}",
            dir.display()
        );
        Ok(false)
    };
    if let Some(vec) = &overflow_ancestors {
        for &dir in vec.iter().rev() {
            if check_dir(dir)? {
                break;
            }
        }
    } else {
        for dir in stack_ancestors[..depth].iter().rev().flatten() {
            if check_dir(dir)? {
                break;
            }
        }
    }
    Ok(path)
}

/// Local repositories are only used by explicit worktree plans. Never attempt
/// filesystem metadata operations on URLs or implicit network shares.
pub fn validate_lan_git_source(source: &str) -> Result<()> {
    if Path::new(source).is_absolute() {
        checked_directory(Path::new(source))?;
        return Ok(());
    }
    let url = reqwest::Url::parse(source).map_err(|_| anyhow::anyhow!("invalid LAN Git URL"))?;
    ensure!(
        ["ssh://", "https://"].iter().any(|s| source.starts_with(s))
            && url.has_host()
            && url.password().is_none()
            && (url.scheme() == "ssh" || url.username().is_empty())
            && url.fragment().is_none()
            && url.query().is_none()
            && !source.contains('\\')
            && !source.chars().any(|c| c.is_control() || c.is_whitespace()),
        "LAN Git requires an SSH or HTTPS repository URL without credentials, query or fragment"
    );
    Ok(())
}
