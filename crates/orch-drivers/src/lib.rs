//! Execution Drivers, Live Subprocess Cancellation, LAN Peer Probing,
//! and Workspace Snapshot Sync for `orch-node`.

mod agents;
mod applications;
mod endpoint;
mod environment;
#[cfg(test)]
mod execution_tests;
#[cfg(windows)]
pub mod herdr;
mod ipc;
pub mod loom_output;
mod manifests;
mod output;
mod paths;
pub mod snapshot;
mod subprocess;
mod workspace;
pub use agents::{
    build_agent_command, build_agent_session_command, extract_agent_session_id,
    extract_awaiting_input_question,
};
pub use applications::builtin_base;
use applications::invoke_local_application;
pub use endpoint::control_endpoint;
pub use manifests::{app_endpoint, load_generic_app_manifests, try_load_generic_app_manifests};
pub use output::{log_preview, TaskLogSink, LOG_LINE_BYTES};
pub use paths::{checked_directory, metadata_without_link, validate_lan_git_source};
use subprocess::{run_streaming_subprocess, run_streaming_subprocess_with_interrupt};
pub use workspace::{
    cleanup_cancelled_workspace, cleanup_retained_workspace, inspect_scratch,
    prepare_workspace_cancellable, prepare_workspace_sync, quarantine_scratch, PreparedWorkspace,
    ScratchInventory, ScratchQuarantineReceipt,
};

use anyhow::{Context, Result};
use orch_protocol::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
#[cfg(test)]
use tokio::sync::mpsc;
use tokio::sync::watch;

/// Compatibility only. A local process exit cannot close a Hub conversation.
#[deprecated(note = "age cannot authorize session removal; this no longer deletes files")]
pub fn prune_aged_session_workspaces(_: &Path, _: Duration) -> usize {
    0
}

#[deprecated(note = "age cannot authorize session removal; this no longer deletes files")]
pub fn prune_hub_sessions(_: &Path, _: Duration, _: &str) -> usize {
    0
}

pub(crate) fn shared_http_client() -> Result<&'static reqwest::Client> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
        .build()
        .context("initialize bounded HTTP client")?;
    Ok(CLIENT.get_or_init(|| client))
}

async fn task_deadline(timeout: Option<Duration>) {
    match timeout {
        Some(duration) => tokio::time::sleep(duration).await,
        None => std::future::pending().await,
    }
}

// Losing the job owner cancels its work. A dropped optional interrupt
// channel, by contrast, must never manufacture a request for operator input.
async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    let _ = cancel.wait_for(|requested| *requested).await;
}

async fn interrupted(interrupt: &mut Option<watch::Receiver<bool>>) {
    if let Some(rx) = interrupt {
        if rx.wait_for(|requested| *requested).await.is_ok() {
            return;
        }
    }
    std::future::pending().await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GenericAppManifest {
    pub app_id: String,
    pub display_name: String,
    pub trigger: GenericTriggerSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum GenericTriggerSpec {
    HttpWebhook {
        base_url: String,
        health_path: Option<String>,
        bearer_env: Option<String>,
    },
    LocalIpc {
        pipe_or_socket_path: String,
    },
    ManagedCli {
        executable: String,
        default_args: Vec<String>,
        working_dir: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionOutcomeKind {
    Completed,
    AwaitingInput,
    Cancelled,
    TimedOut,
}

#[derive(Debug, Clone)]
pub struct ExecutionOutcome {
    pub kind: ExecutionOutcomeKind,
    pub exit_code: i32,
    pub summary: String,
    pub session_id: Option<String>,
}

#[derive(Clone, Default)]
pub struct DelegatedMcpContext<'a> {
    pub hub_http_url: &'a str,
    pub delegated_mcp_token: Option<&'a str>,
    pub interrupt_rx: Option<watch::Receiver<bool>>,
}

impl std::fmt::Debug for DelegatedMcpContext<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DelegatedMcpContext")
            .finish_non_exhaustive()
    }
}

// A task name, even paired with a wire handle, is not proof of local ownership.
#[deprecated(note = "use the owning resident pool")]
pub async fn read_herdr_terminal_screen(
    _: &str,
    _: Option<&str>,
    _: u32,
) -> Option<(String, Option<String>)> {
    None
}
#[deprecated(note = "interrupt via the active turn owner")]
pub async fn interrupt_herdr_terminal(_: &str, _: Option<&str>) -> bool {
    false
}
#[deprecated(note = "close via the owning resident pool")]
pub async fn cleanup_herdr_terminal(_: &str, _: Option<&str>) {}

pub fn detect_installed_agents() -> Vec<AgentKind> {
    let mut found = Vec::new();
    if command_exists("codex") {
        found.push(AgentKind::Codex);
    }
    if command_exists("claude") {
        found.push(AgentKind::ClaudeCode);
    }
    if command_exists("gemini") {
        found.push(AgentKind::GeminiCli);
    }
    found
}

pub fn detect_toolchain_tags() -> Vec<String> {
    let mut tags = vec!["cpu".into(), format!("arch:{}", std::env::consts::ARCH)];
    for (bin, tag) in [
        ("cargo", "rust"),
        ("rustc", "rustc"),
        ("cc", "cc"),
        ("gcc", "gcc"),
        ("clang", "clang"),
        ("clang++", "clang++"),
        ("g++", "cxx"),
        ("node", "node"),
        ("git", "git"),
        ("docker", "docker"),
        ("godot", "godot"),
        ("python", "python"),
    ] {
        if command_exists(bin) {
            tags.push(tag.to_string());
        }
    }
    if cfg!(target_os = "windows") {
        tags.push("windows".into());
    } else if cfg!(target_os = "linux") {
        tags.push("linux".into());
        // Report a visible compute device, not just an installed SDK.
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::FileTypeExt;
            if ["/dev/nvidia0", "/dev/kfd"].iter().any(|path| {
                std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_char_device())
            }) {
                tags.push("gpu".into());
            }
        }
    }
    tags
}

pub(crate) fn command_exists(bin: &str) -> bool {
    let trimmed = bin.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return false;
    }
    let candidate = Path::new(trimmed);
    let is_exec = |p: &Path| -> bool {
        let Ok(meta) = std::fs::metadata(p) else {
            return false;
        };
        if !meta.is_file() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            return (meta.permissions().mode() & 0o111) != 0;
        }
        #[cfg(not(unix))]
        {
            true
        }
    };
    #[cfg(windows)]
    let matches_win = |base: &Path, exts: &[String]| -> bool {
        if base.extension().is_some() && is_exec(base) {
            return true;
        }
        let Some(os) = base.as_os_str().to_str() else {
            return is_exec(base);
        };
        exts.iter()
            .any(|ext| is_exec(Path::new(&format!("{os}{ext}"))))
            || (base.extension().is_none() && is_exec(base))
    };
    #[cfg(windows)]
    let exts: Vec<String> = std::env::var_os("PATHEXT")
        .and_then(|v| v.into_string().ok())
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".into())
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.starts_with('.') {
                s.to_owned()
            } else {
                format!(".{s}")
            }
        })
        .collect();

    if trimmed.contains(['/', '\\']) || candidate.components().count() > 1 {
        #[cfg(windows)]
        return matches_win(candidate, &exts);
        #[cfg(not(windows))]
        return is_exec(candidate);
    }
    let Some(path_os) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_os).any(|dir| {
        let joined = dir.join(candidate);
        #[cfg(windows)]
        return matches_win(&joined, &exts);
        #[cfg(not(windows))]
        return is_exec(&joined);
    })
}

/// Performs a bounded TCP reachability probe to verify co-located LAN peer connectivity.
pub async fn probe_lan_peer(addr: &str, timeout_ms: u64) -> bool {
    tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        tokio::net::TcpStream::connect(addr),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

fn lease_environment(grants: &[ShortLivedLeaseGrant]) -> BTreeMap<String, String> {
    let mut lease_env = BTreeMap::new();
    for (idx, grant) in grants.iter().enumerate() {
        lease_env.insert(
            format!("ORCH_LEASE_{idx}_TOKEN"),
            grant.credential_value.clone(),
        );
        match grant.provider {
            AccountProvider::Google | AccountProvider::GoogleDrive
                if grant.credential_kind == IssuedCredentialKind::OAuthAccessToken =>
            {
                lease_env.insert(
                    "ORCH_GOOGLE_ACCESS_TOKEN".into(),
                    grant.credential_value.clone(),
                );
            }
            AccountProvider::Cloudflare => {
                lease_env.insert(
                    "ORCH_CLOUDFLARE_SCOPED_CREDENTIAL".into(),
                    grant.credential_value.clone(),
                );
            }
            AccountProvider::GenericOAuth
            | AccountProvider::Google
            | AccountProvider::GoogleDrive => {}
        }
    }

    lease_env
}

pub async fn execute_task_payload(
    task: &TaskRecord,
    working_dir: &Path,
    generic_apps: &[GenericAppManifest],
    mcp_ctx: DelegatedMcpContext<'_>,
    cancel_rx: watch::Receiver<bool>,
    log_tx: impl TaskLogSink,
) -> Result<ExecutionOutcome> {
    anyhow::ensure!(
        !task.req.is_resident()
            && !task
                .session
                .as_ref()
                .is_some_and(|s| s.mode == AgentSessionMode::HerdrInteractive),
        "Herdr dispatch requires a configured resident pool"
    );
    // Auto grants after the explicit request list belong to workspace setup,
    // not to the child process (in particular, not to an arbitrary build).
    let explicit = task
        .granted_leases
        .get(..task.req.resource_leases.len())
        .context("missing task leases")?;
    anyhow::ensure!(
        explicit
            .iter()
            .zip(&task.req.resource_leases)
            .all(|(g, r)| !g.credential_value.is_empty()
                && g.provider == r.provider
                && g.scopes == r.scopes),
        "invalid task lease delivery"
    );
    let mut lease_env = lease_environment(explicit);
    let attempt = task.attempt();
    lease_env.insert("ORCH_TASK_ID".into(), task.task_id.clone());
    lease_env.insert("ORCH_TURN_COUNT".into(), attempt.turn_count.to_string());
    lease_env.insert("ORCH_RETRY_COUNT".into(), attempt.retry_count.to_string());
    let timeout_opt = task
        .req
        .timeout_secs
        .map(|s| Duration::from_secs(s.clamp(1, 7200)));

    match &task.req.payload {
        TaskPayload::BuildTest { command, args, env } => {
            let mut merged_env = lease_env;
            for (k, v) in env {
                anyhow::ensure!(
                    !matches!(
                        k.to_ascii_uppercase().as_str(),
                        "ORCH_TASK_ID" | "ORCH_TURN_COUNT" | "ORCH_RETRY_COUNT"
                    ),
                    "reserved task identity variable: {k}"
                );
                merged_env.insert(k.clone(), v.clone());
            }
            run_streaming_subprocess(
                command,
                args,
                working_dir,
                &merged_env,
                EventStreamKind::Stdout,
                timeout_opt,
                cancel_rx,
                log_tx,
            )
            .await
        }
        TaskPayload::AgentDispatch {
            agent,
            prompt,
            extra_args,
            inject_mcp_url,
            role_template,
            ..
        } => {
            let mut env_map = lease_env;
            env_map.insert("ORCH_PARENT_TASK_ID".into(), task.task_id.clone());
            environment::inject_mcp(&mut env_map, &mcp_ctx, inject_mcp_url.as_deref())?;
            env_map.insert(
                "ORCH_AGENT_INSTRUCTIONS".into(),
                "Sub-agent & Inbox helpers available via `orch-cli`: `orch-cli ask \"<question>\"`, `orch-cli spawn --title \"<title>\" -- <cmd...>`, `orch-cli wait <task_id>`, `orch-cli children`.".into(),
            );
            if let Some(exe_dir) = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(PathBuf::from))
            {
                let sep = if cfg!(windows) { ";" } else { ":" };
                let cur_path = std::env::var("PATH").unwrap_or_default();
                env_map.insert(
                    "PATH".into(),
                    format!("{}{sep}{cur_path}", exe_dir.display()),
                );
            }

            let turn_count = attempt.turn_count;
            let existing_sid = task
                .session
                .as_ref()
                .and_then(|s| s.session_id.as_deref())
                .filter(|s| !s.trim().is_empty());
            let initial_prompt = match role_template {
                Some(role) => format!("{}\n\nTask:\n{}", role.instructions(), prompt),
                None => prompt.clone(),
            };
            let effective_prompt = if turn_count > 0 {
                task.session
                    .as_ref()
                    .and_then(|s| s.follow_up_prompt.as_deref())
                    .unwrap_or(prompt.as_str())
            } else {
                initial_prompt.as_str()
            };

            let (bin, cli_args) = build_agent_session_command(
                agent,
                prompt,
                effective_prompt,
                extra_args,
                existing_sid,
                turn_count > 0,
                &mut env_map,
            );
            log_tx.emit((
                EventStreamKind::AgentEvent,
                format!(
                    "Invoking coding agent {:?} (`{}`, turn #{})",
                    agent, bin, turn_count
                ),
            ));
            if !command_exists(&bin) {
                anyhow::bail!("coding agent CLI '{}' is not installed on this node", bin);
            }
            run_streaming_subprocess_with_interrupt(
                &bin,
                &cli_args,
                working_dir,
                &env_map,
                EventStreamKind::AgentEvent,
                timeout_opt,
                cancel_rx,
                mcp_ctx.interrupt_rx,
                log_tx,
            )
            .await
        }
        TaskPayload::AppAction {
            app_id,
            action,
            params,
        } => {
            invoke_local_application(
                app_id,
                action,
                params,
                generic_apps,
                &lease_env,
                timeout_opt,
                cancel_rx,
                log_tx,
            )
            .await
        }
    }
}
