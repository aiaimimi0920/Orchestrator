//! Cross-Platform Worker Node Agent (`orch-node`).
//!
//! Features:
//! - One-time pairing & outbound WebSocket (`/v1/nodes/ws`) with automatic reconnect
//! - Live active task concurrency tracking (`AtomicU32`) in periodic heartbeats
//! - Real-time subprocess cancellation registry (`watch::Sender<bool>`) killing child processes on `CancelTask`
//! - Optional local LAN peer probe listener so co-located machines can verify direct LAN reachability.

use anyhow::{Context, Result};
#[cfg(test)]
use futures_util::SinkExt;
use futures_util::StreamExt;
#[cfg(windows)]
pub use orch_drivers::herdr::ResidentPool;
use orch_drivers::GenericAppManifest;
mod discovery;
mod managed;
pub use discovery::{
    auto_discover_node_profile, check_application_health, discover_lan_ipv4, optional_env,
    read_git_head_branch, restrict_evaluator, restrict_managed_profile, try_discover_node_profile,
};
#[cfg(not(windows))]
pub enum ResidentPool {}
use orch_protocol::*;
use std::collections::{HashMap, VecDeque};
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

mod credentials;
pub use credentials::{
    load_persisted_credentials, read_persisted_credentials, resolve_node_token,
    save_persisted_credentials, PersistedNodeCredentials,
};

#[derive(Clone)]
pub struct NodeAgentConfig {
    pub hub_http_url: String,
    pub node_id: String,
    pub node_token: String,
    pub profile: NodeProfile,
    pub scratch_dir: PathBuf,
    pub generic_apps: Vec<GenericAppManifest>,
}

impl std::fmt::Debug for NodeAgentConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeAgentConfig")
            .field("node_id", &self.node_id)
            .finish_non_exhaustive()
    }
}

mod telemetry;
use telemetry::sample_live_node_metrics;

mod cloud_transport;
mod handshake;
pub use cloud_transport::with_cloud_transport;
pub use handshake::{pair_node_with_hub, AuthenticationRejected, SessionReplaced};
#[allow(deprecated)]
pub use orch_drivers::prune_aged_session_workspaces;

mod dispatch;
#[cfg(test)]
mod identity_tests;
mod otter;
pub use otter::run_otter;
mod outbound;
#[cfg(windows)]
mod resident_control;
#[cfg(test)]
mod session_tests;
mod staging;
#[cfg(test)]
mod traffic_tests;
mod transport;
use transport::{Connection, Incoming};

pub async fn run_node_session_once(cfg: Arc<NodeAgentConfig>) -> Result<()> {
    let (_owner, shutdown) = watch::channel(false);
    run_node_session_until(cfg, shutdown).await
}

/// Shutdown must reach the task owners before the caller drops the session.
pub async fn run_node_session_until(
    cfg: Arc<NodeAgentConfig>,
    shutdown: watch::Receiver<bool>,
) -> Result<()> {
    run_node_session_with_residents(cfg, shutdown, None).await
}

pub async fn run_node_session_with_residents(
    cfg: Arc<NodeAgentConfig>,
    shutdown: watch::Receiver<bool>,
    residents: Option<Arc<ResidentPool>>,
) -> Result<()> {
    run_supervised_session(cfg, shutdown, residents, &mut mpsc::channel(1).1).await
}

pub async fn run_supervised_session(
    cfg: Arc<NodeAgentConfig>,
    mut shutdown: watch::Receiver<bool>,
    residents: Option<Arc<ResidentPool>>,
    updates: &mut mpsc::Receiver<()>,
) -> Result<()> {
    if *shutdown.borrow() {
        return Ok(());
    }
    let Some(ws_stream) = handshake::connect(&cfg, &mut shutdown).await? else {
        return Ok(());
    };
    run_connected(
        cfg,
        shutdown,
        residents,
        updates,
        Connection::socket(ws_stream),
    )
    .await
}

async fn run_connected(
    cfg: Arc<NodeAgentConfig>,
    mut shutdown: watch::Receiver<bool>,
    residents: Option<Arc<ResidentPool>>,
    updates: &mut mpsc::Receiver<()>,
    connection: Connection,
) -> Result<()> {
    let Connection {
        mut reader,
        relay,
        out_tx,
        mut writer,
        mut drain,
    } = connection;
    let active_tasks = Arc::new(AtomicU32::new(0));
    let jobs = Arc::new(dispatch::Jobs::new(
        cfg.clone(),
        out_tx.clone(),
        active_tasks.clone(),
        residents.clone(),
        relay.clone(),
    ));
    let mut running = tokio::task::JoinSet::new();

    let captures = Arc::new(tokio::sync::Semaphore::new(4));

    let hb_tx = out_tx.clone();
    let hb_cfg = cfg.clone();
    let hb_active = active_tasks.clone();
    #[cfg(windows)]
    let hb_residents = residents.clone();
    let hb_handle = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        #[cfg(windows)]
        let mut inventory_due = tokio::time::Instant::now();
        loop {
            ticker.tick().await;
            let m = sample_live_node_metrics(
                &hb_cfg.profile.metrics,
                hb_active.load(Ordering::Relaxed),
                &hb_cfg.scratch_dir,
            );
            if hb_tx
                .send(NodeToHubFrame::Heartbeat {
                    node_id: hb_cfg.node_id.clone(),
                    metrics: m,
                    workspaces: hb_cfg.profile.workspaces.clone(),
                    ts_ms: now_ms(),
                })
                .await
                .is_err()
            {
                break;
            }
            #[cfg(windows)]
            if let Some(pool) = hb_residents
                .as_ref()
                .filter(|_| tokio::time::Instant::now() >= inventory_due)
            {
                inventory_due = tokio::time::Instant::now() + Duration::from_secs(60);
                if resident_control::inventory(pool, &hb_tx).await.is_err() {
                    break;
                }
            }
        }
    });

    let mut close_error: Option<anyhow::Error> = None;
    let mut staging = staging::Publisher::new();
    let mut writer_joined = false;
    loop {
        let msg = tokio::select! {
            biased;
            _ = async { let _ = shutdown.wait_for(|v| *v).await; } => break,
            Some(()) = updates.recv(), if !drain.pending() => Incoming::Drain,
            _ = drain.expired() => break,
            done = running.join_next(), if !running.is_empty() => {
                if let Some(Err(e)) = done {
                    close_error = Some(e.into());
                    break;
                }
                continue;
            }
            done = &mut writer => {
                writer_joined = true;
                close_error = done.map_err(anyhow::Error::from).and_then(|r| r).err();
                break;
            }
            msg = reader.next() => match msg {
                Ok(Some(msg)) => msg,
                Err(e) => {
                    close_error = Some(e);
                    break;
                }
                Ok(None) => break,
            },
        };
        if let Incoming::OutputAck(ack) = msg {
            if let Some(relay) = &relay {
                relay.ack(ack);
            }
            continue;
        }
        let Incoming::Frame(frame) = msg else {
            if !drain.pending() {
                if let Err(e) = drain.request(&running, &residents, &out_tx).await {
                    close_error = Some(e);
                    break;
                }
            }
            continue;
        };

        match frame {
            HubToNodeFrame::Welcome { .. } => {}
            HubToNodeFrame::LoomDrainAck { idle } => {
                let ready = match drain.ack(idle, &running, &residents).await {
                    Ok(ready) => ready,
                    Err(e) => {
                        close_error = Some(e);
                        break;
                    }
                };
                if ready {
                    // If the owner discarded an in-flight update on reconnect,
                    // recover the slot by re-registering instead of hanging.
                    let _ =
                        tokio::time::timeout(Duration::from_secs(10), shutdown.wait_for(|v| *v))
                            .await;
                    break;
                }
                if idle && out_tx.send(NodeToHubFrame::LoomResume).await.is_err() {
                    break;
                }
            }
            HubToNodeFrame::Ping { ts_ms } => {
                if let Err(e) = out_tx.pong(ts_ms) {
                    close_error = Some(e);
                    break;
                }
            }
            HubToNodeFrame::StageWorkspaceSnapshot {
                project_id,
                object_key,
                upload_url,
                latest_upload_url,
            } => {
                if cfg.node_id.starts_with("orch-loom-") {
                    continue;
                }
                staging.start(
                    cfg.clone(),
                    project_id,
                    object_key,
                    upload_url,
                    latest_upload_url,
                );
            }
            HubToNodeFrame::ReleaseResident { owner: _owner } => {
                #[cfg(windows)]
                resident_control::release(&residents, _owner, &out_tx, &mut running);
            }
            HubToNodeFrame::ResidentExitRecorded { owner: _owner } => {
                #[cfg(windows)]
                if let Some(pool) = &residents {
                    pool.forget_exit(&_owner);
                }
            }
            HubToNodeFrame::CancelTask {
                task_id,
                created_at_ms,
                attempt,
                session_id,
            } => {
                if !jobs.cancel(&task_id, created_at_ms, attempt, session_id.as_deref()) {
                    if let Some(_handle) =
                        session_id.as_deref().filter(|s| valid_resident_handle(s))
                    {
                        #[cfg(windows)]
                        if let (Some(pool), Some(created), Some(attempt)) =
                            (&residents, created_at_ms, attempt)
                        {
                            pool.close(&task_id, created, _handle, attempt);
                        }
                        continue;
                    }
                    let (Some(created), Some(attempt)) = (created_at_ms, attempt) else {
                        // An old, unscoped cancellation cannot authorize deleting idle files.
                        continue;
                    };
                    let owner = cfg.clone();
                    let tid_clean = task_id;
                    running.spawn(async move {
                        if let Err(e) = orch_drivers::cleanup_cancelled_workspace(
                            &owner.scratch_dir,
                            &owner.hub_http_url,
                            &tid_clean,
                            created,
                            attempt,
                            &owner.node_id,
                        )
                        .await
                        {
                            eprintln!("retained workspace cleanup failed for {tid_clean}: {e:#}");
                        }
                    });
                }
            }
            HubToNodeFrame::ReadTerminal {
                task_id,
                attempt,
                session_id,
                lines,
            } => {
                let Ok(permit) = captures.clone().try_acquire_owned() else {
                    eprintln!("terminal capture busy; skipping request for {task_id}");
                    continue;
                };
                let frame_tx = out_tx.clone();
                let buffers = jobs.clone();
                let pool = residents.clone();
                running.spawn(async move {
                    let _permit = permit;
                    let max_lines = lines.clamp(10, 200) as usize;
                    #[cfg(windows)]
                    let resident = if let Some(pool) = pool {
                        match pool.screen(&task_id, session_id.as_deref(), lines).await {
                            Ok(screen) => screen,
                            Err(_) => return,
                        }
                    } else {
                        None
                    };
                    #[cfg(not(windows))]
                    let resident: Option<String> = {
                        let _ = pool;
                        None
                    };
                    let (screen, osc_status) = if let Some(screen) = resident {
                        (screen, Some("verified_progress".to_string()))
                    } else if session_id.as_deref().is_some_and(valid_resident_handle) {
                        return;
                    } else {
                        let fallback = buffers
                            .screen(&task_id, max_lines)
                            .unwrap_or_else(|| "(本地暂无缓冲屏幕输出)".to_string());
                        (fallback, Some("buffered".to_string()))
                    };
                    let _ = frame_tx
                        .send(NodeToHubFrame::TerminalSnapshot {
                            task_id,
                            attempt,
                            screen: truncate_utf8(screen, 32 * 1024),
                            osc_status,
                            ts_ms: now_ms(),
                        })
                        .await;
                });
            }
            // The driver owns the terminal; an extra detached hc interrupt can
            // otherwise hit a subsequent turn after this one already stopped.
            HubToNodeFrame::InterruptTask {
                task_id,
                attempt,
                session_id,
            } => jobs.interrupt(&task_id, attempt, session_id.as_deref()),
            HubToNodeFrame::DispatchTask {
                task,
                delegated_mcp_token,
            } => {
                jobs.start(&mut running, *task, delegated_mcp_token);
            }
        }
    }

    // Drop the transport before draining. Never abort a dispatch holding a
    // workspace: its driver must stop the payload and clean up before reconnect.
    hb_handle.abort();
    if !writer_joined {
        writer.abort();
        let _ = writer.await;
    }
    drop(reader);
    jobs.cancel_all();
    staging.close().await;
    while let Some(done) = running.join_next().await {
        if let Err(e) = done {
            eprintln!("node task failed during shutdown: {e}");
            close_error.get_or_insert_with(|| e.into());
        }
    }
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
