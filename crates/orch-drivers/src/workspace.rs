use super::{paths::*, probe_lan_peer, shared_http_client, snapshot};
use anyhow::{bail, ensure, Context, Result};
use orch_protocol::*;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::{process::Command, sync::mpsc};

#[cfg(test)]
mod tests;

/// Cleanup is only possible through a handle returned for this particular preparation.
pub struct PreparedWorkspace {
    path: PathBuf,
    owned: bool,
    worktree_repo: Option<PathBuf>,
}

impl PreparedWorkspace {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub async fn cleanup(self) -> Result<()> {
        if !self.owned {
            return Ok(());
        }
        if let Some(repo) = self.worktree_repo {
            let mut cmd = git();
            cmd.current_dir(repo)
                .args(["worktree", "remove", "--force", "--"])
                .arg(self.path);
            checked_git(cmd, "worktree removal").await
        } else {
            std::fs::remove_dir_all(self.path).context("remove owned task scratch directory")
        }
    }
}

fn git() -> Command {
    let mut cmd = Command::new("git");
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
    let mut validate = git();
    validate.args(["check-ref-format", "--branch", branch]);
    checked_git(validate, "branch validation").await?;
    let mut cmd = git();
    if Path::new(source).join(".git").exists() {
        // If this task is retried, reuse its branch without resetting existing commits.
        let repo = std::path::absolute(source)?;
        let exists = git()
            .current_dir(&repo)
            .args(["show-ref", "--verify", "--quiet"])
            .arg(format!("refs/heads/{branch}"))
            .status()
            .await?;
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
        ensure!(
            ["http://", "https://", "ssh://"]
                .iter()
                .any(|p| source.starts_with(p)),
            "LAN Git source is not an accessible repository or supported remote URL"
        );
        cmd.args(["clone", "--depth", "1", "--", source]).arg(dir);
        checked_git(cmd, "clone").await?;
        let mut cmd = git();
        cmd.current_dir(dir).args(["checkout", "-b", branch]);
        checked_git(cmd, "checkout").await?;
        Ok(None)
    }
}

async fn download_snapshot(url: &str, staging: bool) -> Result<snapshot::WorkspaceSnapshotBundle> {
    const MAX_BYTES: usize = 32 * 1024 * 1024;
    let attempts = if staging { 20 } else { 10 };
    for attempt in 1..=attempts {
        let mut resp = shared_http_client()
            .get(url)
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
        return serde_json::from_slice(&body).context("invalid workspace snapshot JSON");
    }
    unreachable!("the final attempt returns its HTTP result")
}

pub async fn prepare_workspace_sync(
    task: &TaskRecord,
    hub_http_url: &str,
    scratch_root: &Path,
    log_tx: &mpsc::UnboundedSender<(EventStreamKind, String)>,
) -> Result<PreparedWorkspace> {
    let log = |msg| {
        let _ = log_tx.send((EventStreamKind::System, msg));
    };
    let plan = task.sync_plan.as_ref();
    let kind = match plan {
        Some(SyncPlan::LocalClosedLoop { workspace_path }) => {
            let path = PathBuf::from(workspace_path);
            ensure!(
                path.is_dir(),
                "local workspace not found: {}",
                path.display()
            );
            log(format!(
                "Using primary local workspace directly: {}",
                path.display()
            ));
            return Ok(PreparedWorkspace {
                path,
                owned: false,
                worktree_repo: None,
            });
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
    let root = std::path::absolute(scratch_root)?;
    metadata_without_link(&root)?;
    let parent = root.join(kind);
    metadata_without_link(&parent)?;
    std::fs::create_dir_all(&parent)?;
    let path = parent.join(&task.task_id);
    // Never adopt or remove a pre-existing directory, even on reconnect or prepare failure.
    std::fs::create_dir(&path).context("reserve fresh task scratch directory")?;
    let mut workspace = PreparedWorkspace {
        path,
        owned: true,
        worktree_repo: None,
    };
    let result: Result<()> = async {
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
                let bundle = download_snapshot(&url, staged_path.is_some()).await?;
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
        Ok(())
    }
    .await;
    if let Err(err) = result {
        if let Err(cleanup) = workspace.cleanup().await {
            bail!("{err:#}; cleanup failed: {cleanup:#}");
        }
        return Err(err);
    }
    Ok(workspace)
}
