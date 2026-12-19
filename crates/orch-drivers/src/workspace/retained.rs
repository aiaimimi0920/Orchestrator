//! A task-shaped directory name is not proof of ownership. Store the receipt
//! next to the retained workspace, never inside the checked-out project.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;

mod inventory;
mod quarantine;
pub use inventory::{inspect_scratch, ScratchInventory};
pub use quarantine::{quarantine_scratch, ScratchQuarantineReceipt};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    task_id: String,
    created_at_ms: u64,
    node_id: Option<String>,
    attempt: Option<TaskAttempt>,
    project_id: Option<String>,
    hub_hash: String,
    repo: Option<PathBuf>,
    completed: bool,
    directory_created: Option<SystemTime>,
}

fn hub_hash(hub: &str) -> String {
    hex::encode(Sha256::digest(hub.trim_end_matches('/').as_bytes()))
}

fn receipt_path(path: &Path) -> Result<PathBuf> {
    let task = path
        .file_name()
        .and_then(|v| v.to_str())
        .context("invalid session directory name")?;
    ensure!(portable_segment(task), "invalid retained task ID");
    Ok(path.with_file_name(format!(".orch-session-{task}.json")))
}

// A read followed by an unlink is not a claim: another worker can already
// have resumed the directory while cleanup is inspecting the old receipt.
// Keep the same exclusion through git worktree removal, too. After a crash
// an abandoned claim blocks reuse until an operator checks the workspace.
struct Claim(PathBuf);

impl Claim {
    fn take(record: &Path) -> Result<Self> {
        let path = record.with_extension("claim");
        fs::File::create_new(&path).context("workspace busy or pending recovery")?;
        Ok(Self(path))
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_file(&self.0) {
            eprintln!("workspace claim release failed: {e}");
        }
    }
}

pub(super) fn reserve_fresh(path: &Path) -> Result<()> {
    let record = receipt_path(path)?;
    let _claim = Claim::take(&record)?;
    ensure!(
        metadata_without_link(&record)?.is_none(),
        "session receipt already exists"
    );
    fs::create_dir(path).context("reserve fresh task scratch directory")
}

pub(super) fn verify_path(path: &Path) -> Result<fs::Metadata> {
    Ok(fs::metadata(checked_directory(path)?)?)
}

fn read(path: &Path) -> Result<Option<Receipt>> {
    let record = receipt_path(path)?;
    let Some(meta) = metadata_without_link(&record)? else {
        return Ok(None);
    };
    ensure!(
        meta.is_file() && meta.len() <= 16384,
        "invalid ownership receipt"
    );
    let mut bytes = Vec::new();
    fs::File::open(&record)?
        .take(16385)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 16384, "oversized ownership receipt");
    let row: Receipt = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("invalid ownership receipt JSON"))?;
    ensure!(
        row.attempt.is_some() == row.node_id.is_some(),
        "incomplete attempt binding"
    );
    ensure!(
        path.file_name() == Some(row.task_id.as_ref()),
        "wrong retained task ID"
    );
    ensure!(
        verify_path(path)?.created().ok() == row.directory_created,
        "retained directory changed"
    );
    Ok(Some(row))
}

impl PreparedWorkspace {
    /// Even if writing the receipt fails, do not erase the user's changes.
    pub fn retain(&mut self, task: &TaskRecord, hub: &str, completed: bool) -> Result<()> {
        if !self.owned {
            return Ok(());
        }
        self.preserve_for_session();
        let target = receipt_path(&self.path)?;
        let session = task.session.as_ref().context("missing session owner")?;
        let created = verify_path(&self.path)?.created().ok();
        let _claim = Claim::take(&target)?;
        let row = Receipt {
            task_id: task.task_id.clone(),
            created_at_ms: task.created_at_ms,
            node_id: Some(session.node_id.clone()),
            attempt: Some(task.attempt()),
            project_id: task.req.project_id.clone(),
            hub_hash: hub_hash(hub),
            repo: self.worktree_repo.clone(),
            completed,
            directory_created: created,
        };
        let bytes = serde_json::to_vec(&row)?;
        ensure!(bytes.len() <= 16384, "oversized ownership receipt");
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .context("reserve session receipt")?;
        std::io::Write::write_all(&mut file, &bytes)?;
        file.sync_all()?;
        Ok(())
    }
}

pub(super) fn resume(path: PathBuf, task: &TaskRecord, hub: &str) -> Result<PreparedWorkspace> {
    let record = receipt_path(&path)?;
    let _claim = Claim::take(&record)?;
    let row = read(&path)?
        .context("missing session ownership receipt; refusing to recreate or adopt workspace")?;
    ensure!(
        row.hub_hash == hub_hash(hub)
            && row.created_at_ms == task.created_at_ms
            && row.project_id == task.req.project_id,
        "session workspace belongs to a different task or Hub"
    );
    if let Some(previous) = row.attempt {
        let next = task.attempt();
        let session = task.session.as_ref().context("missing session owner")?;
        ensure!(
            row.node_id.as_ref() == Some(&session.node_id),
            "session belongs to another node"
        );
        ensure!(
            (next.turn_count == previous.turn_count && next.retry_count > previous.retry_count)
                || previous.turn_count.checked_add(1) == Some(next.turn_count),
            "duplicate or out-of-order workspace attempt"
        );
    }
    // Taking the receipt excludes an active workspace from offline cancellation.
    fs::remove_file(record).context("claim retained session")?;
    Ok(PreparedWorkspace {
        path,
        owned: true,
        worktree_repo: row.repo,
        receipt: None,
    })
}

/// Explicit local maintenance only. Do not pass a network frame to this API.
pub async fn cleanup_retained_workspace(root: &Path, hub: &str, id: &str) -> Result<()> {
    cleanup(root, hub, id, None).await
}

pub async fn cleanup_cancelled_workspace(
    root: &Path,
    hub: &str,
    id: &str,
    created_at_ms: u64,
    attempt: TaskAttempt,
    node_id: &str,
) -> Result<()> {
    cleanup(root, hub, id, Some((created_at_ms, attempt, node_id))).await
}

async fn cleanup(
    root: &Path,
    hub: &str,
    id: &str,
    expected: Option<(u64, TaskAttempt, &str)>,
) -> Result<()> {
    ensure!(portable_segment(id), "invalid cleanup task ID");
    let root = scratch_directory(root)?;
    for sub in ["scratch", "wan-snapshots", "lan-worktrees"] {
        let parent = root.join(sub);
        metadata_without_link(&parent)?;
        let path = parent.join(id);
        let record = receipt_path(&path)?;
        if metadata_without_link(&record)?.is_none() {
            continue;
        }
        let _claim = Claim::take(&record)?;
        let Some(row) = read(&path)? else {
            continue;
        };
        ensure!(
            row.hub_hash == hub_hash(hub),
            "retained workspace belongs to a different Hub"
        );
        if let Some((created, attempt, node)) = expected {
            ensure!(
                row.created_at_ms == created
                    && row.node_id.as_deref() == Some(node)
                    && row.attempt == Some(attempt),
                "unconfirmed workspace cancellation; preserving draft"
            );
        }
        PreparedWorkspace {
            path,
            owned: true,
            worktree_repo: row.repo,
            receipt: Some(record),
        }
        .cleanup()
        .await?;
    }
    Ok(())
}
