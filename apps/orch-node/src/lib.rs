//! Cross-Platform Worker Node Agent (`orch-node`).
//!
//! Features:
//! - One-time pairing & outbound WebSocket (`/v1/nodes/ws`) with automatic reconnect
//! - Live active task concurrency tracking (`AtomicU32`) in periodic heartbeats
//! - Real-time subprocess cancellation registry (`watch::Sender<bool>`) killing child processes on `CancelTask`
//! - Optional local LAN peer probe listener so co-located machines can verify direct LAN reachability.

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use orch_drivers::{
    detect_installed_agents, detect_toolchain_tags, execute_task_payload,
    load_generic_app_manifests, prepare_workspace_sync, ExecutionOutcomeKind, GenericAppManifest,
};
use orch_protocol::*;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn truncate_utf8(mut s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s;
    }
    let mut cut = max_bytes;
    while !s.is_char_boundary(cut) && cut > 0 {
        cut -= 1;
    }
    s.truncate(cut);
    s.push_str("...[truncated]");
    s
}

/// Computes bounded exponential backoff (`1s -> 2s -> 4s -> ... -> 30s`) with per-node deterministic jitter.
pub fn compute_reconnect_delay_ms(attempt: u32, node_id: &str) -> u64 {
    let shift = attempt.min(5);
    let base_ms = (1000u64 << shift).min(30_000);
    let hash_byte = node_id.bytes().fold(0u64, |acc, b| {
        acc.wrapping_mul(31).wrapping_add(u64::from(b))
    }) % 500;
    base_ms + hash_byte
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PersistedNodeCredentials {
    pub hub_url: String,
    pub node_id: String,
    pub node_token: String,
}

pub fn save_persisted_credentials(path: &Path, creds: &PersistedNodeCredentials) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let json = serde_json::to_string_pretty(creds)?;
    std::fs::write(&tmp, json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

pub fn load_persisted_credentials(path: &Path) -> Option<PersistedNodeCredentials> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

#[derive(Debug, Clone)]
pub struct NodeAgentConfig {
    pub hub_http_url: String,
    pub node_id: String,
    pub node_token: String,
    pub profile: NodeProfile,
    pub scratch_dir: PathBuf,
    pub generic_apps: Vec<GenericAppManifest>,
}

#[derive(Deserialize)]
struct ProjectOriginFile {
    origin: Option<String>,
    device: Option<String>,
}

fn probe_local_tcp(default_addr: &str, env_url_var: &str) -> bool {
    if std::env::var("ORCH_ASSUME_APPS_HEALTHY").as_deref() == Ok("1") {
        return true;
    }
    let host_port = std::env::var(env_url_var)
        .ok()
        .and_then(|u| {
            u.strip_prefix("http://")
                .or_else(|| u.strip_prefix("https://"))
                .map(|rest| rest.split('/').next().unwrap_or(default_addr).to_string())
        })
        .unwrap_or_else(|| default_addr.to_string());
    let Ok(sock_addr) = host_port.parse::<std::net::SocketAddr>() else {
        return false;
    };
    std::net::TcpStream::connect_timeout(&sock_addr, Duration::from_millis(80)).is_ok()
}

/// Discovers primary outbound private LAN IPv4 via pure kernel routing lookup (zero packets transmitted).
pub fn discover_lan_ipv4() -> (String, Vec<String>) {
    if let Ok(explicit_seg) = std::env::var("ORCH_LAN_SEGMENT_ID") {
        let ip = std::net::UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| {
                s.connect("1.1.1.1:80")?;
                s.local_addr()
            })
            .map(|a| a.ip().to_string())
            .unwrap_or_else(|_| "127.0.0.1".to_string());
        return (explicit_seg, vec![ip]);
    }
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("1.1.1.1:80").is_ok() {
            if let Ok(std::net::SocketAddr::V4(v4_addr)) = sock.local_addr() {
                let ip = *v4_addr.ip();
                if ip.is_private() {
                    let oct = ip.octets();
                    return (
                        format!("lan-{}.{}.{}.0/24", oct[0], oct[1], oct[2]),
                        vec![ip.to_string()],
                    );
                }
                return (String::new(), vec![ip.to_string()]);
            }
        }
    }
    (String::new(), vec!["127.0.0.1".to_string()])
}

/// Zero-subprocess Git `.git/HEAD` branch reader (~10µs, never spawns `git.exe`).
pub fn read_git_head_branch(workspace_dir: &Path) -> Option<String> {
    let head_path = workspace_dir.join(".git").join("HEAD");
    let raw = std::fs::read_to_string(head_path).ok()?;
    let trimmed = raw.trim();
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        Some(branch.to_string())
    } else if trimmed.len() >= 7 {
        Some(trimmed[..7].to_string())
    } else {
        None
    }
}

/// Zero-subprocess host telemetry sampler (`/proc/meminfo` & `/proc/loadavg` on Linux; safe defaults elsewhere).
fn sample_live_node_metrics(base: &NodeMetrics, active_tasks: u32) -> NodeMetrics {
    let mut m = base.clone();
    m.active_tasks = active_tasks;
    #[cfg(target_os = "linux")]
    {
        if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
            for line in meminfo.lines() {
                if let Some(rest) = line.strip_prefix("MemAvailable:") {
                    if let Some(kib_str) = rest.split_whitespace().next() {
                        if let Ok(kib) = kib_str.parse::<u64>() {
                            m.free_mem_mib = kib / 1024;
                        }
                    }
                    break;
                }
            }
        }
        if let Ok(loadavg) = std::fs::read_to_string("/proc/loadavg") {
            if let Some(load1_str) = loadavg.split_whitespace().next() {
                if let Ok(load1) = load1_str.parse::<f32>() {
                    let cores = std::thread::available_parallelism()
                        .map(|n| n.get() as f32)
                        .unwrap_or(4.0)
                        .max(1.0);
                    m.cpu_usage_pct = ((load1 / cores) * 100.0).clamp(0.0, 100.0);
                }
            }
        }
    }
    m
}

pub fn auto_discover_node_profile(
    explicit_node_id: Option<String>,
    projects_root: Option<&Path>,
    apps_manifest_dir: Option<&Path>,
) -> (NodeProfile, Vec<GenericAppManifest>) {
    let mut origin_uuid = None;
    let mut origin_device = None;

    if let Some(root) = projects_root {
        let origin_file = root.join(".project-origin.json");
        if let Ok(raw) = std::fs::read_to_string(origin_file) {
            if let Ok(parsed) = serde_json::from_str::<ProjectOriginFile>(&raw) {
                origin_uuid = parsed.origin;
                origin_device = parsed.device;
            }
        }
    }

    let node_id = explicit_node_id
        .or_else(|| origin_device.clone())
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "worker-node-1".to_string());

    let os = if cfg!(target_os = "windows") {
        OsFamily::Windows
    } else if cfg!(target_os = "linux") {
        OsFamily::Linux
    } else if cfg!(target_os = "macos") {
        OsFamily::Macos
    } else {
        OsFamily::Other
    };

    let mut workspaces = Vec::new();
    if let Some(root) = projects_root {
        if let Ok(entries) = std::fs::read_dir(root) {
            for e in entries.flatten() {
                let path = e.path();
                let Ok(ft) = e.file_type() else { continue };
                if !ft.is_dir() || ft.is_symlink() {
                    continue;
                }
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.') || name.starts_with('_') || name == "Release" {
                    continue;
                }
                workspaces.push(WorkspaceDescriptor {
                    project_id: name,
                    root_path: path.to_string_lossy().to_string(),
                    is_primary_worktree: true,
                    git_branch: read_git_head_branch(&path),
                    // A local path on this machine is not a Git source on a peer.
                    lan_git_url: None,
                });
            }
        }
    }

    let generic_apps = apps_manifest_dir
        .map(load_generic_app_manifests)
        .unwrap_or_default();

    let mut apps = vec![
        LocalAppDescriptor {
            app_id: "loom".into(),
            display_name: "Loom Control Hub".into(),
            protocol: AppTriggerProtocol::LoomHttp,
            healthy: probe_local_tcp("127.0.0.1:8765", "LOOM_DAEMON_URL"),
        },
        LocalAppDescriptor {
            app_id: "beaver".into(),
            display_name: "Beaver Game Studio".into(),
            protocol: AppTriggerProtocol::BeaverHttp,
            healthy: probe_local_tcp("127.0.0.1:4780", "BEAVER_API_URL"),
        },
    ];
    for ga in &generic_apps {
        apps.push(LocalAppDescriptor {
            app_id: ga.app_id.clone(),
            display_name: ga.display_name.clone(),
            protocol: match ga.trigger {
                orch_drivers::GenericTriggerSpec::HttpWebhook { .. } => {
                    AppTriggerProtocol::HttpWebhook
                }
                orch_drivers::GenericTriggerSpec::LocalIpc { .. } => AppTriggerProtocol::LocalIpc,
                orch_drivers::GenericTriggerSpec::ManagedCli { .. } => {
                    AppTriggerProtocol::ManagedCli
                }
            },
            healthy: true,
        });
    }

    let max_concurrency = std::thread::available_parallelism()
        .map(|n| (n.get() as u32).clamp(2, 16))
        .unwrap_or(4);

    let (lan_segment_id, local_ips) = discover_lan_ipv4();

    let profile = NodeProfile {
        node_id: node_id.clone(),
        display_name: node_id,
        os,
        tags: detect_toolchain_tags(),
        agents: detect_installed_agents(),
        apps,
        workspaces,
        lan: LanFingerprint {
            lan_segment_id,
            local_ips,
            peer_probe_port: None,
            project_origin_id: origin_uuid,
        },
        metrics: NodeMetrics {
            max_concurrency,
            ..NodeMetrics::default()
        },
        online: true,
        last_heartbeat_ms: now_ms(),
    };

    (profile, generic_apps)
}

pub async fn pair_node_with_hub(
    hub_http_url: &str,
    pairing_code: &str,
    profile: NodeProfile,
) -> Result<CompletePairingResponse> {
    let url = format!("{}/v1/pairing/complete", hub_http_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let resp = client
        .post(&url)
        .json(&CompletePairingRequest {
            pairing_code: pairing_code.to_string(),
            profile,
        })
        .send()
        .await
        .context("failed sending pairing request")?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        anyhow::bail!("pairing failed ({status}): {txt}");
    }
    Ok(resp.json().await?)
}

#[derive(Debug)]
pub struct SessionReplaced;
impl std::fmt::Display for SessionReplaced {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("another connection took ownership of this node ID")
    }
}
impl std::error::Error for SessionReplaced {}

mod staging;

pub async fn run_node_session_once(cfg: Arc<NodeAgentConfig>) -> Result<()> {
    let ws_base = if let Some(rest) = cfg.hub_http_url.strip_prefix("https://") {
        format!("wss://{}", rest.trim_end_matches('/'))
    } else if let Some(rest) = cfg.hub_http_url.strip_prefix("http://") {
        format!("ws://{}", rest.trim_end_matches('/'))
    } else {
        cfg.hub_http_url.trim_end_matches('/').to_string()
    };
    let ws_url = format!("{ws_base}/v1/nodes/ws");

    let (ws_stream, _) = connect_async(&ws_url)
        .await
        .with_context(|| format!("failed connecting WebSocket to {ws_url}"))?;
    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<NodeToHubFrame>();
    let active_tasks = Arc::new(AtomicU32::new(0));
    let cancel_map: Arc<Mutex<HashMap<String, watch::Sender<bool>>>> =
        Arc::new(Mutex::new(HashMap::new()));

    out_tx.send(NodeToHubFrame::Authenticate {
        node_id: cfg.node_id.clone(),
        node_token: cfg.node_token.clone(),
        profile: Box::new(cfg.profile.clone()),
    })?;

    let writer = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let Ok(txt) = serde_json::to_string(&frame) {
                if ws_tx.send(Message::Text(txt)).await.is_err() {
                    break;
                }
            }
        }
    });

    let hb_tx = out_tx.clone();
    let hb_cfg = cfg.clone();
    let hb_active = active_tasks.clone();
    let hb_handle = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        loop {
            ticker.tick().await;
            let m = sample_live_node_metrics(
                &hb_cfg.profile.metrics,
                hb_active.load(Ordering::Relaxed),
            );
            if hb_tx
                .send(NodeToHubFrame::Heartbeat {
                    node_id: hb_cfg.node_id.clone(),
                    metrics: m,
                    workspaces: hb_cfg.profile.workspaces.clone(),
                    ts_ms: now_ms(),
                })
                .is_err()
            {
                break;
            }
        }
    });

    let mut close_error: Option<anyhow::Error> = None;
    let mut staging = tokio::task::JoinSet::new();
    while let Some(Ok(msg)) = ws_rx.next().await {
        let text = match msg {
            Message::Text(t) => t,
            Message::Close(Some(cf)) => {
                let code_u16: u16 = cf.code.into();
                if code_u16 == NODE_SESSION_REPLACED {
                    close_error = Some(SessionReplaced.into());
                } else if code_u16 == 4001 {
                    close_error = Some(anyhow::anyhow!(
                        "hub rejected node authentication (code 4001: {})",
                        cf.reason
                    ));
                }
                break;
            }
            Message::Close(None) => break,
            _ => continue,
        };
        let Ok(frame) = serde_json::from_str::<HubToNodeFrame>(&text) else {
            continue;
        };

        match frame {
            HubToNodeFrame::Welcome { .. } => {}
            HubToNodeFrame::Ping { ts_ms } => {
                let _ = out_tx.send(NodeToHubFrame::Pong { ts_ms });
            }
            HubToNodeFrame::StageWorkspaceSnapshot {
                project_id,
                object_key,
                upload_url,
                latest_upload_url,
            } => {
                while let Some(done) = staging.try_join_next() {
                    if let Err(e) = done {
                        eprintln!("snapshot staging task ended: {e}");
                    }
                }
                staging.spawn(staging::upload(
                    cfg.clone(),
                    project_id,
                    object_key,
                    upload_url,
                    latest_upload_url,
                ));
            }
            HubToNodeFrame::CancelTask { task_id } => {
                let signalled = {
                    let map = cancel_map.lock().expect("cancel lock");
                    if let Some(tx) = map.get(&task_id) {
                        let _ = tx.send(true);
                        true
                    } else {
                        false
                    }
                };
                if !signalled {
                    let _ = out_tx.send(NodeToHubFrame::TaskStateUpdate {
                        task_id,
                        state: TaskState::Cancelled,
                        exit_code: None,
                        summary: Some("Cancelled before active execution".into()),
                        ts_ms: now_ms(),
                    });
                }
            }
            HubToNodeFrame::DispatchTask { task } => {
                let task_cfg = cfg.clone();
                let frame_tx = out_tx.clone();
                let active_counter = active_tasks.clone();
                let cancel_registry = cancel_map.clone();
                // Register before reading another frame: Cancel/Close may already be buffered.
                let tid = task.task_id.clone();
                let (cancel_tx, cancel_rx) = watch::channel(false);
                {
                    let mut active = cancel_registry.lock().expect("cancel lock");
                    if active.contains_key(&tid) {
                        continue;
                    }
                    active.insert(tid.clone(), cancel_tx);
                }
                tokio::spawn(async move {
                    active_counter.fetch_add(1, Ordering::Relaxed);

                    let _ = frame_tx.send(NodeToHubFrame::TaskStateUpdate {
                        task_id: tid.clone(),
                        state: TaskState::Running,
                        exit_code: None,
                        summary: Some(format!("Started on node '{}'", task_cfg.node_id)),
                        ts_ms: now_ms(),
                    });

                    let (log_tx, mut log_rx) =
                        mpsc::unbounded_channel::<(EventStreamKind, String)>();
                    let log_forwarder_tx = frame_tx.clone();
                    let tid_for_logs = tid.clone();
                    let log_forwarder = tokio::spawn(async move {
                        const MAX_BATCH_LINES: usize = 64;
                        const MAX_LINE_BYTES: usize = 16 * 1024;
                        const FLUSH_WINDOW: Duration = Duration::from_millis(25);

                        while let Some((first_stream, first_line)) = log_rx.recv().await {
                            let mut entries = Vec::with_capacity(MAX_BATCH_LINES);
                            entries.push(LogBatchEntry {
                                stream: first_stream,
                                message: truncate_utf8(first_line, MAX_LINE_BYTES),
                                ts_ms: now_ms(),
                            });

                            let deadline = tokio::time::Instant::now() + FLUSH_WINDOW;
                            while entries.len() < MAX_BATCH_LINES {
                                match tokio::time::timeout_at(deadline, log_rx.recv()).await {
                                    Ok(Some((stream, line))) => {
                                        entries.push(LogBatchEntry {
                                            stream,
                                            message: truncate_utf8(line, MAX_LINE_BYTES),
                                            ts_ms: now_ms(),
                                        });
                                    }
                                    Ok(None) | Err(_) => break,
                                }
                            }

                            let _ = log_forwarder_tx.send(NodeToHubFrame::TaskLogBatch {
                                task_id: tid_for_logs.clone(),
                                entries,
                            });
                        }
                    });

                    let exec_res = async {
                        let cancelled = || orch_drivers::ExecutionOutcome {
                            kind: ExecutionOutcomeKind::Cancelled,
                            exit_code: -1,
                            summary: "Cancelled before payload execution".into(),
                        };
                        if *cancel_rx.borrow() {
                            return Ok(cancelled());
                        }
                        let workspace = prepare_workspace_sync(
                            &task,
                            &task_cfg.hub_http_url,
                            &task_cfg.scratch_dir,
                            &log_tx,
                        )
                        .await?;
                        let result = if *cancel_rx.borrow() {
                            Ok(cancelled())
                        } else {
                            execute_task_payload(
                                &task,
                                workspace.path(),
                                &task_cfg.generic_apps,
                                cancel_rx,
                                log_tx.clone(),
                            )
                            .await
                        };
                        if let Err(e) = workspace.cleanup().await {
                            let _ = log_tx.send((
                                EventStreamKind::System,
                                format!("Workspace cleanup failed: {e:#}"),
                            ));
                        }
                        result
                    }
                    .await;

                    drop(log_tx);
                    let _ = log_forwarder.await;
                    cancel_registry.lock().expect("cancel lock").remove(&tid);
                    active_counter.fetch_sub(1, Ordering::Relaxed);

                    match exec_res {
                        Ok(outcome) => {
                            let final_state = match outcome.kind {
                                ExecutionOutcomeKind::Completed if outcome.exit_code == 0 => {
                                    TaskState::Succeeded
                                }
                                ExecutionOutcomeKind::Cancelled => TaskState::Cancelled,
                                ExecutionOutcomeKind::Completed
                                | ExecutionOutcomeKind::TimedOut => TaskState::Failed,
                            };
                            let _ = frame_tx.send(NodeToHubFrame::TaskStateUpdate {
                                task_id: tid,
                                state: final_state,
                                exit_code: Some(outcome.exit_code),
                                summary: Some(outcome.summary),
                                ts_ms: now_ms(),
                            });
                        }
                        Err(err) => {
                            let _ = frame_tx.send(NodeToHubFrame::TaskStateUpdate {
                                task_id: tid,
                                state: TaskState::Failed,
                                exit_code: Some(-1),
                                summary: Some(format!("Execution error: {err:#}")),
                                ts_ms: now_ms(),
                            });
                        }
                    }
                });
            }
        }
    }

    // Abort any running child tasks if WebSocket connection drops
    staging.abort_all();
    for (_, tx) in cancel_map.lock().expect("cancel lock").drain() {
        let _ = tx.send(true);
    }
    hb_handle.abort();
    writer.abort();
    if let Some(err) = close_error {
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_credentials_atomically_and_computes_bounded_jittered_backoff() {
        let tmp_dir = std::env::temp_dir().join(format!("orch_node_creds_{}", std::process::id()));
        let cred_file = tmp_dir.join("creds.json");

        let creds = PersistedNodeCredentials {
            hub_url: "https://orchestrator-hub.example.workers.dev".into(),
            node_id: "windows-desktop".into(),
            node_token: "node_secret_token_abc123".into(),
        };
        save_persisted_credentials(&cred_file, &creds).unwrap();
        let loaded = load_persisted_credentials(&cred_file).expect("load persisted creds");
        assert_eq!(loaded.node_id, "windows-desktop");
        assert_eq!(loaded.node_token, "node_secret_token_abc123");

        let d0 = compute_reconnect_delay_ms(0, "windows-desktop");
        let d2 = compute_reconnect_delay_ms(2, "windows-desktop");
        let d99 = compute_reconnect_delay_ms(99, "windows-desktop");
        assert!((1000..1500).contains(&d0));
        assert!((4000..4500).contains(&d2));
        assert!((30_000..30_500).contains(&d99));

        // Zero-subprocess `.git/HEAD` branch discovery verification
        let git_dir = tmp_dir.join("repo").join(".git");
        std::fs::create_dir_all(&git_dir).unwrap();
        std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/feat/edge-router\n").unwrap();
        assert_eq!(
            read_git_head_branch(&tmp_dir.join("repo")).as_deref(),
            Some("feat/edge-router")
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
