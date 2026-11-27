//! Execution Drivers, Live Subprocess Cancellation, LAN Peer Probing,
//! and Workspace Snapshot Sync for `orch-node`.

mod paths;
pub mod snapshot;
mod workspace;
pub use workspace::{prepare_workspace_sync, PreparedWorkspace};

use anyhow::{Context, Result};
use orch_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};

pub(crate) fn shared_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenericAppManifest {
    pub app_id: String,
    pub display_name: String,
    pub trigger: GenericTriggerSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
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
    Cancelled,
    TimedOut,
}

#[derive(Debug, Clone)]
pub struct ExecutionOutcome {
    pub kind: ExecutionOutcomeKind,
    pub exit_code: i32,
    pub summary: String,
}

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
    let mut tags = Vec::new();
    for (bin, tag) in [
        ("cargo", "rust"),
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
    }
    tags
}

fn command_exists(bin: &str) -> bool {
    let checker = if cfg!(target_os = "windows") {
        std::process::Command::new("where").arg(bin).output()
    } else {
        std::process::Command::new("which").arg(bin).output()
    };
    checker.map(|o| o.status.success()).unwrap_or(false)
}

pub fn load_generic_app_manifests(dir: &Path) -> Vec<GenericAppManifest> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) == Some("toml") {
            if let Ok(raw) = std::fs::read_to_string(&p) {
                if let Ok(m) = toml::from_str::<GenericAppManifest>(&raw) {
                    out.push(m);
                }
            }
        }
    }
    out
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

pub async fn execute_task_payload(
    task: &TaskRecord,
    working_dir: &Path,
    generic_apps: &[GenericAppManifest],
    cancel_rx: watch::Receiver<bool>,
    log_tx: mpsc::UnboundedSender<(EventStreamKind, String)>,
) -> Result<ExecutionOutcome> {
    let mut lease_env = BTreeMap::new();
    for (idx, grant) in task.granted_leases.iter().enumerate() {
        lease_env.insert(
            format!("ORCH_LEASE_{idx}_TOKEN"),
            grant.credential_value.clone(),
        );
        match grant.provider {
            AccountProvider::Google | AccountProvider::GoogleDrive => {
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
            AccountProvider::GenericOAuth => {}
        }
    }

    let timeout_opt = task
        .req
        .timeout_secs
        .map(|s| Duration::from_secs(s.clamp(1, 7200)));

    match &task.req.payload {
        TaskPayload::BuildTest { command, args, env } => {
            let mut merged_env = lease_env;
            for (k, v) in env {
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
        } => {
            let mut env_map = lease_env;
            if let Some(mcp_url) = inject_mcp_url {
                env_map.insert("ORCH_MCP_URL".into(), mcp_url.clone());
            }
            let (bin, cli_args) = build_agent_command(agent, prompt, extra_args);
            let _ = log_tx.send((
                EventStreamKind::AgentEvent,
                format!("Invoking coding agent {:?} (`{}`)", agent, bin),
            ));
            if !command_exists(&bin) {
                anyhow::bail!("coding agent CLI '{}' is not installed on this node", bin);
            }
            run_streaming_subprocess(
                &bin,
                &cli_args,
                working_dir,
                &env_map,
                EventStreamKind::AgentEvent,
                timeout_opt,
                cancel_rx,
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

pub fn build_agent_command(
    agent: &AgentKind,
    prompt: &str,
    extra_args: &[String],
) -> (String, Vec<String>) {
    match agent {
        AgentKind::Codex => {
            let mut args = vec!["exec".to_string(), prompt.to_string()];
            args.extend_from_slice(extra_args);
            ("codex".to_string(), args)
        }
        AgentKind::ClaudeCode => {
            let mut args = vec![
                "-p".to_string(),
                prompt.to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--verbose".to_string(),
            ];
            args.extend_from_slice(extra_args);
            ("claude".to_string(), args)
        }
        AgentKind::GeminiCli => {
            let mut args = vec!["-p".to_string(), prompt.to_string()];
            args.extend_from_slice(extra_args);
            ("gemini".to_string(), args)
        }
        AgentKind::CustomCli => {
            let bin = extra_args
                .first()
                .cloned()
                .unwrap_or_else(|| "echo".to_string());
            let mut args: Vec<String> = extra_args.iter().skip(1).cloned().collect();
            args.push(prompt.to_string());
            (bin, args)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn invoke_local_application(
    app_id: &str,
    action: &str,
    params: &Value,
    generic_apps: &[GenericAppManifest],
    lease_env: &BTreeMap<String, String>,
    timeout_opt: Option<Duration>,
    cancel_rx: watch::Receiver<bool>,
    log_tx: mpsc::UnboundedSender<(EventStreamKind, String)>,
) -> Result<ExecutionOutcome> {
    let client = shared_http_client();

    if app_id.eq_ignore_ascii_case("loom") {
        let base_url = std::env::var("LOOM_DAEMON_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:8765".to_string());
        let token = std::env::var("LOOM_DAEMON_TOKEN").ok();
        let endpoint = match action {
            "status" => format!("{base_url}/status"),
            "invoke" => format!("{base_url}/v1/invoke"),
            custom => format!("{base_url}/{}", custom.trim_start_matches('/')),
        };
        let mut req = if action == "status" {
            client.get(&endpoint)
        } else {
            client.post(&endpoint).json(params)
        };
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        let resp = req
            .send()
            .await
            .context("failed to reach local Loom daemon")?;
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let _ = log_tx.send((
            EventStreamKind::Stdout,
            format!("Loom [{}] -> HTTP {}: {}", action, code, text),
        ));
        return Ok(ExecutionOutcome {
            kind: ExecutionOutcomeKind::Completed,
            exit_code: if (200..300).contains(&code) { 0 } else { 1 },
            summary: format!("Loom action '{action}' HTTP {code}"),
        });
    }

    if app_id.eq_ignore_ascii_case("beaver") {
        let base_url =
            std::env::var("BEAVER_API_URL").unwrap_or_else(|_| "http://127.0.0.1:4780".to_string());
        let endpoint = format!("{base_url}/{}", action.trim_start_matches('/'));
        let resp = client
            .post(&endpoint)
            .json(params)
            .send()
            .await
            .context("failed to reach local Beaver API")?;
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let _ = log_tx.send((
            EventStreamKind::Stdout,
            format!("Beaver [{}] -> HTTP {}: {}", action, code, text),
        ));
        return Ok(ExecutionOutcome {
            kind: ExecutionOutcomeKind::Completed,
            exit_code: if (200..300).contains(&code) { 0 } else { 1 },
            summary: format!("Beaver action '{action}' HTTP {code}"),
        });
    }

    let Some(manifest) = generic_apps
        .iter()
        .find(|m| m.app_id.eq_ignore_ascii_case(app_id))
    else {
        anyhow::bail!("local app '{app_id}' is not registered on this node");
    };

    match &manifest.trigger {
        GenericTriggerSpec::HttpWebhook {
            base_url,
            bearer_env,
            ..
        } => {
            let url = format!(
                "{}/{}",
                base_url.trim_end_matches('/'),
                action.trim_start_matches('/')
            );
            let mut req = client.post(&url).json(params);
            if let Some(env_name) = bearer_env {
                if let Ok(tok) = std::env::var(env_name) {
                    req = req.bearer_auth(tok);
                }
            }
            let resp = req.send().await?;
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            let _ = log_tx.send((EventStreamKind::Stdout, body));
            Ok(ExecutionOutcome {
                kind: ExecutionOutcomeKind::Completed,
                exit_code: if (200..300).contains(&status) { 0 } else { 1 },
                summary: format!("Generic webhook '{}' HTTP {status}", manifest.display_name),
            })
        }
        GenericTriggerSpec::LocalIpc {
            pipe_or_socket_path,
        } => {
            let envelope = json!({ "action": action, "params": params }).to_string();
            std::fs::write(pipe_or_socket_path, format!("{envelope}\n"))
                .context("failed writing to local IPC endpoint")?;
            let _ = log_tx.send((
                EventStreamKind::Stdout,
                format!("Delivered IPC payload to {pipe_or_socket_path}"),
            ));
            Ok(ExecutionOutcome {
                kind: ExecutionOutcomeKind::Completed,
                exit_code: 0,
                summary: format!("IPC delivered to '{}'", manifest.display_name),
            })
        }
        GenericTriggerSpec::ManagedCli {
            executable,
            default_args,
            working_dir,
        } => {
            let mut args = default_args.clone();
            args.push(action.to_string());
            if !params.is_null() {
                args.push(params.to_string());
            }
            let cwd = working_dir
                .as_ref()
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir);
            run_streaming_subprocess(
                executable,
                &args,
                &cwd,
                lease_env,
                EventStreamKind::Stdout,
                timeout_opt,
                cancel_rx,
                log_tx,
            )
            .await
        }
    }
}

async fn terminate_child_process_tree(child: &mut tokio::process::Child) {
    #[cfg(target_os = "windows")]
    if let Some(pid) = child.id() {
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    let _ = child.kill().await;
}

#[allow(clippy::too_many_arguments)]
async fn run_streaming_subprocess(
    program: &str,
    args: &[String],
    cwd: &Path,
    env_vars: &BTreeMap<String, String>,
    stdout_kind: EventStreamKind,
    timeout_opt: Option<Duration>,
    mut cancel_rx: watch::Receiver<bool>,
    log_tx: mpsc::UnboundedSender<(EventStreamKind, String)>,
) -> Result<ExecutionOutcome> {
    if *cancel_rx.borrow() {
        return Ok(ExecutionOutcome {
            kind: ExecutionOutcomeKind::Cancelled,
            exit_code: -1,
            summary: "Cancelled before subprocess spawn".into(),
        });
    }

    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .envs(env_vars)
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .with_context(|| format!("failed to spawn '{}'", program))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let tx_out = log_tx.clone();
    let out_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx_out.send((stdout_kind, line));
            }
        }
    });

    let tx_err = log_tx.clone();
    let err_task = tokio::spawn(async move {
        if let Some(err) = stderr {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = tx_err.send((EventStreamKind::Stderr, line));
            }
        }
    });

    let timeout_sleep = async {
        match timeout_opt {
            Some(dur) => tokio::time::sleep(dur).await,
            None => std::future::pending::<()>().await,
        }
    };

    let outcome = tokio::select! {
        wait_res = child.wait() => {
            let status = wait_res?;
            let code = status.code().unwrap_or(-1);
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::Completed,
                exit_code: code,
                summary: format!("Process '{}' exited with code {code}", program),
            }
        }
        _ = async {
            while cancel_rx.changed().await.is_ok() {
                if *cancel_rx.borrow() {
                    break;
                }
            }
        } => {
            terminate_child_process_tree(&mut child).await;
            let _ = log_tx.send((
                EventStreamKind::System,
                format!("Killed running subprocess '{}' upon CancelTask signal", program),
            ));
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::Cancelled,
                exit_code: -1,
                summary: format!("Process '{}' killed by CancelTask", program),
            }
        }
        _ = timeout_sleep => {
            terminate_child_process_tree(&mut child).await;
            let _ = log_tx.send((
                EventStreamKind::System,
                format!("Killed subprocess '{}' after exceeding timeout", program),
            ));
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::TimedOut,
                exit_code: -1,
                summary: format!("Process '{}' timed out and was terminated", program),
            }
        }
    };

    let _ = out_task.await;
    let _ = err_task.await;
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_expected_agent_cli_invocations() {
        let (bin, args) = build_agent_command(&AgentKind::Codex, "Fix unit tests", &[]);
        assert_eq!(bin, "codex");
        assert_eq!(args, vec!["exec", "Fix unit tests"]);

        let (bin2, args2) = build_agent_command(&AgentKind::ClaudeCode, "Refactor module", &[]);
        assert_eq!(bin2, "claude");
        assert!(args2.contains(&"stream-json".to_string()));

        let (bin3, args3) = build_agent_command(&AgentKind::GeminiCli, "Audit docs", &[]);
        assert_eq!(bin3, "gemini");
        assert_eq!(args3, vec!["-p", "Audit docs"]);
    }
}
