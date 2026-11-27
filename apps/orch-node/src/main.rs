use anyhow::{Context, Result};
use orch_node::{
    auto_discover_node_profile, compute_reconnect_delay_ms, load_persisted_credentials,
    pair_node_with_hub, run_node_session_once, save_persisted_credentials, NodeAgentConfig,
    PersistedNodeCredentials,
};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> Result<()> {
    let mut hub_url =
        std::env::var("ORCH_HUB_URL").unwrap_or_else(|_| "http://127.0.0.1:4890".to_string());
    let mut node_id_override = std::env::var("ORCH_NODE_ID").ok();
    let mut node_token = std::env::var("ORCH_NODE_TOKEN").ok();
    let mut pair_code = None;
    let mut state_file = PathBuf::from(".tmp/orch-node-credentials.json");
    let mut projects_root = std::env::current_dir()
        .ok()
        .and_then(|d| d.parent().map(PathBuf::from));
    let mut scratch_dir = PathBuf::from(".tmp/orch-node-scratch");
    let mut apps_dir: Option<PathBuf> = None;
    let mut lan_sources = Vec::new();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--hub" if i + 1 < args.len() => {
                hub_url = args[i + 1].clone();
                i += 2;
            }
            "--node-id" if i + 1 < args.len() => {
                node_id_override = Some(args[i + 1].clone());
                i += 2;
            }
            "--token" if i + 1 < args.len() => {
                node_token = Some(args[i + 1].clone());
                i += 2;
            }
            "--pair-code" if i + 1 < args.len() => {
                pair_code = Some(args[i + 1].clone());
                i += 2;
            }
            "--state-file" if i + 1 < args.len() => {
                state_file = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--projects-root" if i + 1 < args.len() => {
                projects_root = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--scratch-dir" if i + 1 < args.len() => {
                scratch_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--apps-dir" if i + 1 < args.len() => {
                apps_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--lan-git-source" => {
                let (project, source) = args
                    .get(i + 1)
                    .and_then(|s| s.split_once('='))
                    .filter(|(p, s)| !p.is_empty() && !s.trim().is_empty())
                    .context("usage: --lan-git-source <project>=<peer-accessible-repository>")?;
                lan_sources.push((project, source));
                i += 2;
            }
            _ => i += 1,
        }
    }

    let (mut profile, generic_apps) = auto_discover_node_profile(
        node_id_override,
        projects_root.as_deref(),
        apps_dir.as_deref(),
    );
    for (project, source) in lan_sources {
        let ws = profile
            .workspaces
            .iter_mut()
            .find(|w| w.project_id == project)
            .with_context(|| format!("unknown LAN Git project '{project}'"))?;
        ws.lan_git_url = Some(source.to_owned());
    }

    let resolved_token = if let Some(tok) = node_token {
        tok
    } else if let Some(saved) = load_persisted_credentials(&state_file)
        .filter(|c| c.hub_url == hub_url && c.node_id == profile.node_id)
    {
        saved.node_token
    } else if let Some(code) = pair_code {
        let paired = pair_node_with_hub(&hub_url, &code, profile.clone()).await?;
        profile.node_id = paired.node_id.clone();
        let _ = save_persisted_credentials(
            &state_file,
            &PersistedNodeCredentials {
                hub_url: hub_url.clone(),
                node_id: paired.node_id.clone(),
                node_token: paired.node_token.clone(),
            },
        );
        println!(
            "{{\"event\":\"node_paired\",\"node_id\":\"{}\",\"state_file\":\"{}\"}}",
            paired.node_id,
            state_file.display()
        );
        paired.node_token
    } else {
        anyhow::bail!(
            "provide --pair-code <code_from_hub>, --token / ORCH_NODE_TOKEN, or an existing --state-file"
        );
    };

    let cfg = Arc::new(NodeAgentConfig {
        hub_http_url: hub_url,
        node_id: profile.node_id.clone(),
        node_token: resolved_token,
        profile,
        scratch_dir,
        generic_apps,
    });

    let mut attempt = 0u32;
    loop {
        let connected_at = Instant::now();
        let session_res = tokio::select! {
            res = run_node_session_once(cfg.clone()) => res,
            _ = tokio::signal::ctrl_c() => {
                eprintln!("orch-node received Ctrl+C; shutting down cleanly.");
                return Ok(());
            }
        };
        if connected_at.elapsed() >= Duration::from_secs(10) {
            attempt = 0;
        } else {
            attempt = attempt.saturating_add(1);
        }
        let delay_ms = compute_reconnect_delay_ms(attempt, &cfg.node_id);
        match session_res {
            Ok(()) => {
                eprintln!(
                    "orch-node session closed by peer; reconnecting in {delay_ms}ms (attempt #{attempt})..."
                );
            }
            Err(err) if err.is::<orch_node::SessionReplaced>() => return Err(err),
            Err(err) => {
                eprintln!(
                    "orch-node connection error ({err:#}); reconnecting in {delay_ms}ms (attempt #{attempt})..."
                );
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            _ = tokio::signal::ctrl_c() => {
                eprintln!("orch-node received Ctrl+C; shutting down cleanly.");
                return Ok(());
            }
        }
    }
}
