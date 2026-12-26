use anyhow::{Context, Result};
use orch_node::{
    check_application_health, compute_reconnect_delay_ms, optional_env, resolve_node_token,
    run_node_session_with_residents, try_discover_node_profile, NodeAgentConfig,
};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|s| {
            s.into_string()
                .map_err(|_| anyhow::anyhow!("invalid argument encoding"))
        })
        .collect::<Result<_>>()?;
    if matches!(args.get(..2), Some([flag, value]) if flag == "--cloud-network" && value == "-") {
        use std::io::{BufRead, Read};
        let mut data = Vec::new();
        std::io::stdin()
            .lock()
            .take(3073)
            .read_until(b'\n', &mut data)?;
        return orch_node::with_cloud_transport(&data, run(&args[2..])).await;
    }
    run(&args).await
}

async fn run(args: &[String]) -> Result<()> {
    if args.first().is_some_and(|s| s == "--inspect-scratch") {
        let [_, root, hub_flag, hub, id_flag, node] = args else {
            anyhow::bail!("usage: --inspect-scratch <absolute-path> --hub <url> --node-id <id>");
        };
        anyhow::ensure!(
            hub_flag == "--hub" && id_flag == "--node-id",
            "expected --hub and --node-id"
        );
        let report = orch_drivers::inspect_scratch(std::path::Path::new(root), hub, node)?;
        let review = report.needs_review();
        println!(
            "{}",
            serde_json::json!({"event":"orch_scratch_inventory","needs_review":review,"counts":report})
        );
        anyhow::ensure!(
            !review,
            "scratch workspace review required; no changes made"
        );
        return Ok(());
    }
    if args.first().is_some_and(|s| s == "--quarantine-scratch") {
        let [_, root, arch_flag, archive_to, hub_flag, hub, id_flag, node] = args else {
            anyhow::bail!(
                "usage: --quarantine-scratch <absolute-path> --archive-to <new-absolute-path> --hub <url> --node-id <id>"
            );
        };
        anyhow::ensure!(
            arch_flag == "--archive-to" && hub_flag == "--hub" && id_flag == "--node-id",
            "expected --archive-to, --hub and --node-id"
        );
        let receipt = orch_drivers::quarantine_scratch(
            std::path::Path::new(root),
            std::path::Path::new(archive_to),
            hub,
            node,
        )?;
        println!(
            "{}",
            serde_json::json!({"event":"orch_scratch_quarantined","receipt":receipt})
        );
        return Ok(());
    }
    #[cfg(windows)]
    if let [mode, pid, id] = args {
        if mode == "--herdr-host" {
            if orch_drivers::herdr::run_host(pid.parse()?, id)
                .await
                .is_err()
            {
                eprintln!("[Orchestrator] Private control channel closed");
                std::process::exit(1);
            }
            return Ok(());
        }
    }
    let mut hub_url =
        optional_env("ORCH_HUB_URL")?.unwrap_or_else(|| "http://127.0.0.1:4890".to_string());
    let mut node_id_override = optional_env("ORCH_NODE_ID")?;
    let mut node_token = optional_env("ORCH_NODE_TOKEN")?;
    let mut pair_code = None;
    let mut state_file = PathBuf::from(".tmp/orch-node-credentials.json");
    let mut projects_root = None;
    let mut herdr_config: Option<PathBuf> = None;
    let mut scratch_dir = PathBuf::from(".tmp/orch-node-scratch");
    let mut apps_dir: Option<PathBuf> = None;
    let mut lan_sources = Vec::new();

    let mut seen = std::collections::BTreeSet::new();
    let mut i = 0;
    while i < args.len() {
        anyhow::ensure!(
            args[i] == "--lan-git-source" || seen.insert(&args[i]),
            "duplicate option at argument {}",
            i + 1
        );
        anyhow::ensure!(
            args.get(i + 1)
                .is_some_and(|s| !s.trim().is_empty() && !s.starts_with("--")),
            "unknown option or missing value at argument {}",
            i + 1
        );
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
                pair_code = Some(if args[i + 1] == "-" {
                    use std::io::{BufRead, Read};
                    let mut line = String::new();
                    std::io::stdin().lock().take(1026).read_line(&mut line)?;
                    anyhow::ensure!(
                        line.ends_with('\n'),
                        "expected one pairing code line on stdin"
                    );
                    line.trim_end_matches(['\r', '\n']).to_owned()
                } else {
                    args[i + 1].clone()
                });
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
            "--herdr-config" => {
                herdr_config = Some(PathBuf::from(&args[i + 1]));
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
            _ => anyhow::bail!("unknown orch-node option at argument {}", i + 1),
        }
    }

    let (mut profile, generic_apps) = try_discover_node_profile(
        node_id_override,
        projects_root.as_deref(),
        apps_dir.as_deref(),
    )?;
    for (project, source) in lan_sources {
        orch_drivers::validate_lan_git_source(source)?;
        let ws = profile
            .workspaces
            .iter_mut()
            .find(|w| w.project_id == project)
            .with_context(|| format!("unknown LAN Git project '{project}'"))?;
        anyhow::ensure!(ws.lan_git_url.is_none(), "duplicate LAN Git project");
        ws.lan_git_url = Some(source.to_owned());
    }

    #[cfg(windows)]
    let residents = match herdr_config {
        Some(path) => Some(Arc::new(
            orch_drivers::herdr::ResidentPool::enable(&path, &hub_url, &mut profile).await?,
        )),
        None => None,
    };
    #[cfg(not(windows))]
    let residents = {
        anyhow::ensure!(herdr_config.is_none(), "Herdr v1 requires a Windows worker");
        None
    };

    check_application_health(&mut profile, &generic_apps).await?;
    let pairing = pair_code.is_some();
    let resolved_token =
        resolve_node_token(&hub_url, &profile, &state_file, node_token, pair_code).await?;
    if pairing {
        println!(
            "{}",
            serde_json::json!({"event":"node_paired","node_id":profile.node_id,"state_file":state_file})
        );
    }

    let cfg = Arc::new(NodeAgentConfig {
        hub_http_url: hub_url,
        node_id: profile.node_id.clone(),
        node_token: resolved_token,
        profile,
        scratch_dir,
        generic_apps,
    });

    let mut attempt = 0u32;
    let (stop, mut shutdown) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        match tokio::signal::ctrl_c().await {
            Ok(()) => eprintln!("orch-node received Ctrl+C; draining tasks."),
            Err(e) => eprintln!("orch-node signal listener failed: {e}; draining tasks."),
        }
        let _ = stop.send(true);
    });
    loop {
        let connected_at = Instant::now();
        let session_res =
            run_node_session_with_residents(cfg.clone(), shutdown.clone(), residents.clone()).await;
        if *shutdown.borrow() {
            return session_res;
        }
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
            Err(err)
                if err.is::<orch_node::SessionReplaced>()
                    || err.is::<orch_node::AuthenticationRejected>() =>
            {
                return Err(err)
            }
            Err(err) => {
                eprintln!(
                    "orch-node connection error ({err:#}); reconnecting in {delay_ms}ms (attempt #{attempt})..."
                );
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            _ = shutdown.wait_for(|v| *v) => return Ok(()),
        }
    }
}
