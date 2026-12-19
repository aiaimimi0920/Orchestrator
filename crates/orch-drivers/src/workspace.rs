use super::{paths::*, probe_lan_peer, shared_http_client, snapshot, TaskLogSink};
use anyhow::{bail, ensure, Context, Result};
use orch_protocol::*;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(test)]
use tokio::sync::mpsc;
use tokio::{process::Command, sync::watch};

mod retained;
#[cfg(test)]
mod tests;
pub use retained::{
    cleanup_cancelled_workspace, cleanup_retained_workspace, inspect_scratch, quarantine_scratch,
    ScratchInventory, ScratchQuarantineReceipt,
};

/// Cleanup is only possible through a handle returned for this particular preparation.
pub struct PreparedWorkspace {
    path: PathBuf,
    owned: bool,
    worktree_repo: Option<PathBuf>,
    receipt: Option<PathBuf>,
}

impl PreparedWorkspace {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn preserve_for_session(&mut self) {
        self.owned = false;
    }

    pub async fn cleanup(self) -> Result<()> {
        if !self.owned {
            return Ok(());
        }
        retained::verify_path(&self.path)?;
        if let Some(repo) = self.worktree_repo {
            ensure!(
                repo.is_absolute(),
                "expected an absolute worktree repository"
            );
            let mut cmd = git();
            cmd.current_dir(checked_directory(&repo)?)
                .args(["worktree", "remove", "--force", "--"])
                .arg(self.path);
            checked_git(cmd, "worktree removal").await?;
        } else {
            std::fs::remove_dir_all(self.path).context("remove owned task scratch directory")?;
        }
        if let Some(receipt) = self.receipt {
            std::fs::remove_file(receipt).context("remove session ownership receipt")?;
        }
        Ok(())
    }
}

fn git() -> Command {
    let mut cmd = super::environment::payload_command("git");
    // The supervisor may itself run inside a Git hook or a worktree.
    // Never let its repository overrides redirect this task's operations.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
    ] {
        cmd.env_remove(key);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn checked_git(mut cmd: Command, action: &str) -> Result<()> {
    // Avoid writing remote URLs (possibly containing credentials) to task logs.
    let status = tokio::time::timeout(Duration::from_secs(120), cmd.status())
        .await
        .with_context(|| format!("git {action} timed out"))??;
    ensure!(status.success(), "git {action} failed: {status}");
    Ok(())
}

async fn prepare_git(dir: &Path, source: &str, branch: &str) -> Result<Option<PathBuf>> {
    validate_lan_git_source(source)?;
    let mut validate = git();
    validate.args(["check-ref-format", "--branch", branch]);
    checked_git(validate, "branch validation").await?;
    let mut cmd = git();
    if Path::new(source).is_absolute() {
        // If this task is retried, reuse its branch without resetting existing commits.
        let repo = checked_directory(Path::new(source))?;
        ensure!(
            metadata_without_link(&repo.join(".git"))?.is_some(),
            "missing local Git metadata"
        );
        let exists = tokio::time::timeout(
            Duration::from_secs(30),
            git()
                .current_dir(&repo)
                .args(["show-ref", "--verify", "--quiet"])
                .arg(format!("refs/heads/{branch}"))
                .status(),
        )
        .await
        .context("git branch lookup timed out")??;
        cmd.current_dir(&repo).args(["worktree", "add"]);
        if exists.success() {
            cmd.arg("--").arg(dir).arg(branch);
        } else {
            ensure!(
                exists.code() == Some(1),
                "git branch lookup failed: {exists}"
            );
            cmd.args(["-b", branch, "--"]).arg(dir).arg("HEAD");
        }
        checked_git(cmd, "worktree creation").await?;
        Ok(Some(repo))
    } else {
        cmd.args([
            "-c",
            "http.followRedirects=false",
            "clone",
            "--depth",
            "1",
            "--",
            source,
        ])
        .arg(dir);
        checked_git(cmd, "clone").await?;
        let mut cmd = git();
        cmd.current_dir(dir).args(["checkout", "-b", branch]);
        checked_git(cmd, "checkout").await?;
        Ok(None)
    }
}

async fn download_snapshot(url: &str, staging: bool) -> Result<snapshot::WorkspaceSnapshotBundle> {
    const MAX_BYTES: usize = orch_protocol::MAX_SNAPSHOT_BYTES;
    let target = crate::endpoint::transfer_endpoint(url)?;
    let attempts = if staging { 20 } else { 10 };
    for attempt in 1..=attempts {
        let mut resp = shared_http_client()?
            .get(target.clone())
            .send()
            .await
            .map_err(reqwest::Error::without_url)
            .context("request workspace snapshot")?;
        if resp.status().as_u16() == 404 && attempt < attempts {
            drop(resp);
            let delay = if staging {
                (150 * attempt).min(1500)
            } else {
                150
            };
            tokio::time::sleep(Duration::from_millis(delay)).await;
            continue;
        }
        ensure!(
            resp.status().is_success(),
            "snapshot download failed: HTTP {}",
            resp.status()
        );
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(reqwest::Error::without_url)? {
            ensure!(
                body.len().saturating_add(chunk.len()) <= MAX_BYTES,
                "snapshot exceeds 32 MiB"
            );
            body.extend_from_slice(&chunk);
        }
        // A server can reflect its signed URL into a malformed field. Serde
        // type errors include the offending value; keep only the location.
        return serde_json::from_slice(&body).map_err(|e| {
            anyhow::anyhow!(
                "invalid workspace snapshot JSON at line {} column {}",
                e.line(),
                e.column()
            )
        });
    }
    unreachable!("the final attempt returns its HTTP result")
}

pub async fn prepare_workspace_sync(
    task: &TaskRecord,
    hub_http_url: &str,
    scratch_root: &Path,
    log_tx: &impl TaskLogSink,
) -> Result<PreparedWorkspace> {
    let (_owner, mut cancel) = watch::channel(false);
    prepare_workspace_cancellable(task, hub_http_url, scratch_root, log_tx, &mut cancel)
        .await?
        .context("workspace preparation cancelled")
}

/// Never race the entire reservation future against cancellation: once the
/// directory is owned, all exits must pass through its cleanup path.
pub async fn prepare_workspace_cancellable(
    task: &TaskRecord,
    hub_http_url: &str,
    scratch_root: &Path,
    log_tx: &impl TaskLogSink,
    cancel: &mut watch::Receiver<bool>,
) -> Result<Option<PreparedWorkspace>> {
    if *cancel.borrow() {
        return Ok(None);
    }
    let log = |msg| {
        log_tx.emit((EventStreamKind::System, msg));
    };
    let plan = task.sync_plan.as_ref();
    let kind = match plan {
        Some(SyncPlan::LocalClosedLoop { workspace_path }) => {
            let path = checked_directory(Path::new(workspace_path))
                .context("local workspace not found")?;
            log(format!(
                "Using primary local workspace directly: {}",
                path.display()
            ));
            return Ok(Some(PreparedWorkspace {
                path,
                owned: false,
                worktree_repo: None,
                receipt: None,
            }));
        }
        Some(SyncPlan::LanGitWorktree { .. }) => "lan-worktrees",
        Some(SyncPlan::WanSnapshot { .. }) => "wan-snapshots",
        Some(SyncPlan::StatelessScratch) | None => {
            ensure!(
                task.req.project_id.is_none(),
                "project task has no workspace sync plan"
            );
            "scratch"
        }
    };
    ensure!(portable_segment(&task.task_id), "invalid scratch task ID");
    let root = scratch_directory(scratch_root)?;
    let parent = root.join(kind);
    metadata_without_link(&parent)?;
    std::fs::create_dir_all(&parent)?;
    let path = parent.join(&task.task_id);
    let turn = task.session.as_ref().map_or(0, |s| s.turn_count);
    if matches!(task.req.payload, TaskPayload::AgentDispatch { .. })
        && (turn > 0 || (task.retry_count > 0 && metadata_without_link(&path)?.is_some()))
    {
        let workspace = retained::resume(path, task, hub_http_url)?;
        log(format!(
            "Reusing preserved session workspace (turn #{turn}, retry #{}): {}",
            task.retry_count,
            workspace.path.display()
        ));
        return Ok(Some(workspace));
    }
    // A retry on a different node may need a fresh reservation.
    retained::reserve_fresh(&path)?;
    let mut workspace = PreparedWorkspace {
        path,
        owned: true,
        worktree_repo: None,
        receipt: None,
    };
    let result: Result<bool> = async {
        match plan {
            Some(SyncPlan::LanGitWorktree {
                source_node_id,
                lan_git_url,
                peer_probe_addr,
                worktree_branch,
            }) => {
                let source = lan_git_url
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .context("no LAN Git source declared")?;
                if let Some(addr) = peer_probe_addr {
                    let reachable = probe_lan_peer(addr, 600).await;
                    log(format!(
                        "LAN peer probe to {addr} ({source_node_id}): reachable={reachable}"
                    ));
                }
                workspace.worktree_repo =
                    prepare_git(&workspace.path, source, worktree_branch).await?;
                log(format!(
                    "Prepared LAN worktree for branch '{worktree_branch}'"
                ));
            }
            Some(SyncPlan::WanSnapshot {
                provider,
                object_key,
                ..
            }) => {
                let account = match provider {
                    SnapshotProvider::CloudflareR2 => AccountProvider::Cloudflare,
                    SnapshotProvider::GoogleDrive => AccountProvider::GoogleDrive,
                };
                let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
                let staged_path = object_key
                    .starts_with(STAGED_SNAPSHOT_PREFIX)
                    .then(|| format!("/{object_key}"));
                let url = task
                    .granted_leases
                    .iter()
                    .filter(|g| {
                        g.credential_kind == IssuedCredentialKind::PresignedDownloadUrl
                            && g.provider == account
                            && u128::from(g.expires_at_ms) > now
                    })
                    .find_map(|g| {
                        let v = &g.credential_value;
                        let url = if v.starts_with('/') && !v.starts_with("//") {
                            format!("{}{v}", hub_http_url.trim_end_matches('/'))
                        } else if v.starts_with("https://") || v.starts_with("http://") {
                            v.clone()
                        } else {
                            return None;
                        };
                        if let Some(path) = &staged_path {
                            if !reqwest::Url::parse(&url).ok()?.path().ends_with(path) {
                                return None;
                            }
                        }
                        Some(url)
                    })
                    .context("no usable download lease for workspace snapshot")?;
                let bundle = tokio::select! {
                    biased;
                    _ = super::cancelled(cancel) => return Ok(false),
                    bundle = download_snapshot(&url, staged_path.is_some()) => bundle?,
                };
                ensure!(
                    task.req.project_id.as_deref() == Some(bundle.project_id.as_str()),
                    "workspace snapshot project mismatch"
                );
                let count = snapshot::unpack_workspace_snapshot(&bundle, &workspace.path)?;
                log(format!(
                    "Unpacked {count} verified snapshot files into {}",
                    workspace.path.display()
                ));
            }
            _ => {}
        }
        Ok(!*cancel.borrow())
    }
    .await;
    match result {
        Ok(true) => Ok(Some(workspace)),
        Ok(false) => {
            workspace
                .cleanup()
                .await
                .context("cleanup after cancelled preparation")?;
            Ok(None)
        }
        Err(err) => {
            if let Err(cleanup) = workspace.cleanup().await {
                bail!("{err:#}; cleanup failed: {cleanup:#}");
            }
            Err(err)
        }
    }
}
