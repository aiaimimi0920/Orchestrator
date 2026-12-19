//! Non-destructive offline scratch quarantine (`--quarantine-scratch`).
//! Atomically moves non-bound entries (`legacy_receipts`, `foreign`, `unmarked`,
//! `orphan_receipts`, `claims`, and unexpected regular items) into a fresh
//! operator-specified directory on the same volume while leaving verified `bound`
//! session pairs untouched. Never deletes files and never follows symlinks.

use super::*;
use std::collections::BTreeSet;

#[derive(Debug, Default, Serialize)]
pub struct ScratchQuarantineReceipt {
    pub moved_entries: usize,
    pub preserved_bound: usize,
}

pub fn quarantine_scratch(
    root: &Path,
    archive_to: &Path,
    hub: &str,
    node: &str,
) -> Result<ScratchQuarantineReceipt> {
    crate::control_endpoint(hub)?;
    ensure!(orch_protocol::valid_node_id(node), "invalid node ID");
    ensure!(root.is_absolute(), "expected absolute scratch path");
    ensure!(archive_to.is_absolute(), "expected absolute archive path");
    let root =
        checked_directory(root).map_err(|_| anyhow::anyhow!("missing or unsafe scratch root"))?;
    let archive_parent = archive_to.parent().context("missing archive parent")?;
    let archive_parent = checked_directory(archive_parent)
        .map_err(|_| anyhow::anyhow!("missing or unsafe archive parent"))?;
    let archive_name = archive_to
        .file_name()
        .filter(|n| !n.is_empty())
        .context("invalid archive directory name")?;
    let archive_dest = archive_parent.join(archive_name);
    ensure!(
        !archive_dest.starts_with(&root) && !root.starts_with(&archive_dest),
        "archive directory must not overlap scratch root"
    );
    ensure!(
        metadata_without_link(&archive_dest)?.is_none(),
        "archive directory must not already exist"
    );

    let expected_hub = hub_hash(hub);
    let mut moves: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut seen_entries = 0usize;
    let mut preserved_bound = 0usize;
    let mut count_entry = || -> Result<()> {
        seen_entries += 1;
        ensure!(
            seen_entries <= 65_536,
            "scratch inventory exceeds 65536 entries"
        );
        Ok(())
    };

    for top in fs::read_dir(&root)? {
        let top = top?;
        count_entry()?;
        let meta = fs::symlink_metadata(top.path())?;
        ensure!(
            !is_link(&meta),
            "refusing to quarantine linked entry in scratch root"
        );
        let Ok(bucket_name) = top.file_name().into_string() else {
            bail!("non-UTF-8 entry in scratch root");
        };
        if meta.is_dir()
            && matches!(
                bucket_name.as_str(),
                "scratch" | "wan-snapshots" | "lan-worktrees"
            )
        {
            plan_bucket_moves(
                &top.path(),
                Path::new(&bucket_name),
                &expected_hub,
                node,
                &mut count_entry,
                &mut moves,
                &mut preserved_bound,
            )?;
        } else {
            moves.push((top.path(), PathBuf::from("_root").join(bucket_name)));
        }
    }

    fs::create_dir(&archive_dest).context("create quarantine archive directory")?;
    for (idx, (src, rel_dst)) in moves.iter().enumerate() {
        let dst = archive_dest.join(rel_dst);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Err(err) = fs::rename(src, &dst) {
            if idx == 0 {
                let _ = fs::remove_dir_all(&archive_dest);
            }
            return Err(err).context(
                "quarantine move failed (ensure archive directory is on the same volume as scratch root)",
            );
        }
    }

    let post = inspect_scratch(&root, hub, node)?;
    ensure!(
        !post.needs_review() && post.bound == preserved_bound,
        "post-quarantine verification failed"
    );
    Ok(ScratchQuarantineReceipt {
        moved_entries: moves.len(),
        preserved_bound,
    })
}

fn plan_bucket_moves(
    parent: &Path,
    rel_bucket: &Path,
    expected_hub: &str,
    node: &str,
    count_entry: &mut impl FnMut() -> Result<()>,
    moves: &mut Vec<(PathBuf, PathBuf)>,
    preserved_bound: &mut usize,
) -> Result<()> {
    let mut dirs = BTreeSet::new();
    let mut receipts = BTreeSet::new();
    let mut extras = Vec::new();

    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        count_entry()?;
        let meta = fs::symlink_metadata(entry.path())?;
        ensure!(
            !is_link(&meta),
            "refusing to quarantine linked entry in scratch bucket"
        );
        let Ok(name) = entry.file_name().into_string() else {
            bail!("non-UTF-8 entry in scratch bucket");
        };
        if meta.is_dir() && portable_segment(&name) {
            dirs.insert(name);
        } else if let Some(suffix) = name
            .strip_prefix(".orch-session-")
            .filter(|_| meta.is_file())
        {
            if let Some(id) = suffix
                .strip_suffix(".json")
                .filter(|id| portable_segment(id))
            {
                receipts.insert(id.to_owned());
            } else {
                extras.push(name);
            }
        } else {
            extras.push(name);
        }
    }

    for id in dirs.difference(&receipts) {
        moves.push((parent.join(id), rel_bucket.join(id)));
    }
    for id in receipts.difference(&dirs) {
        let fname = format!(".orch-session-{id}.json");
        moves.push((parent.join(&fname), rel_bucket.join(fname)));
    }
    for name in extras {
        moves.push((parent.join(&name), rel_bucket.join(name)));
    }
    for id in dirs.intersection(&receipts) {
        let dir_path = parent.join(id);
        let is_bound = match read(&dir_path) {
            Ok(Some(row)) => {
                row.hub_hash == expected_hub
                    && row.node_id.as_deref() == Some(node)
                    && row.attempt.is_some()
            }
            Ok(None) | Err(_) => false,
        };
        if is_bound {
            *preserved_bound += 1;
        } else {
            let fname = format!(".orch-session-{id}.json");
            moves.push((dir_path, rel_bucket.join(id)));
            moves.push((parent.join(&fname), rel_bucket.join(fname)));
        }
    }
    Ok(())
}
