//! One locally supervised execution session. Only Loom owns the remote node
//! credential and network connection; the URL here is an ownership namespace.
use super::*;
use anyhow::ensure;
use orch_drivers::loom_output::OTTER_SCOPE as SCOPE;
mod output;
mod pipe;
pub(super) use output::{Ack, Relay};
pub(super) use pipe::Writer;

struct Options<'a> {
    node: &'a str,
    projects: &'a Path,
    scratch: &'a Path,
    herdr: Option<&'a Path>,
}

fn local_path(value: &str) -> Result<&Path> {
    use std::path::Component;
    let path = Path::new(value);
    ensure!(
        path.is_absolute()
            && path.parent().is_some()
            && !path.components().any(|c| matches!(c, Component::ParentDir))
            && !value.chars().any(char::is_control),
        "Otter requires absolute local paths"
    );
    #[cfg(windows)]
    ensure!(
        matches!(path.components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(b'C') | std::path::Prefix::VerbatimDisk(b'C'))),
        "Otter requires local C: paths"
    );
    Ok(path)
}

fn parse(args: &[String]) -> Result<Options<'_>> {
    let Some((mode, args)) = args.split_first() else {
        anyhow::bail!("missing Otter mode");
    };
    ensure!(mode == "--otter-managed", "invalid Otter mode");
    let (mut node, mut projects, mut scratch, mut herdr) = (None, None, None, None);
    for pair in args.chunks(2) {
        let [key, value] = pair else {
            anyhow::bail!("missing Otter option value")
        };
        match key.as_str() {
            "--node-id" if node.is_none() => {
                ensure!(
                    value.strip_prefix("orch-").is_some_and(is_valid_loom_id),
                    "invalid Otter node ID"
                );
                node = Some(value.as_str());
            }
            "--projects-root" if projects.is_none() => projects = Some(local_path(value)?),
            "--scratch-dir" if scratch.is_none() => scratch = Some(local_path(value)?),
            "--herdr-config" if herdr.is_none() => herdr = Some(local_path(value)?),
            _ => anyhow::bail!("unknown or duplicate Otter option"),
        }
    }
    Ok(Options {
        node: node.context("missing --node-id")?,
        projects: projects.context("missing --projects-root")?,
        scratch: scratch.context("missing --scratch-dir")?,
        herdr,
    })
}

async fn enable_herdr(path: &Path, profile: &mut NodeProfile) -> Result<Arc<ResidentPool>> {
    #[cfg(windows)]
    {
        ResidentPool::enable_otter(path, profile)
            .await
            .map(Arc::new)
    }
    #[cfg(not(windows))]
    {
        let _ = (path, profile);
        anyhow::bail!("Herdr v1 requires a Windows worker");
    }
}

pub async fn run_otter(args: &[String]) -> Result<()> {
    if matches!(args, [arg] if arg == "--otter-probe") {
        println!(
            "orch.otter-node.v1 {}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        );
        return Ok(());
    }
    let options = parse(args)?;
    let mut profile = discovery::otter_profile(options.node, options.projects)?;
    ensure!(
        options.herdr.is_none() || orch_protocol::evaluator_policy(&profile).is_none(),
        "evaluators cannot host Herdr"
    );
    // Do not follow a linked parent even when the scratch leaf is not yet present.
    for dir in options
        .scratch
        .ancestors()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let Some(meta) = orch_drivers::metadata_without_link(dir)? else {
            break;
        };
        ensure!(meta.is_dir(), "invalid Otter scratch directory");
    }
    let (stop, mut shutdown) = watch::channel(false);
    let output = Writer::start(shutdown.clone())?;
    let mut input = pipe::read_owner(stop.clone())?;
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_err() {
            eprintln!("orch-node signal listener failed; stopping Otter session.");
        }
        let _ = stop.send(true);
    });
    let residents = if let Some(path) = options.herdr {
        let result = tokio::select! {
            _ = shutdown.wait_for(|v| *v) => return Ok(()),
            result = enable_herdr(path, &mut profile) => result,
        };
        if result.is_err() {
            output.send(&serde_json::json!({"event":"node_start_failed","stage":"herdr","node_id":options.node})).await?;
        }
        Some(result?)
    } else {
        None
    };
    let cfg = Arc::new(NodeAgentConfig {
        hub_http_url: SCOPE.into(),
        node_id: options.node.into(),
        node_token: String::new(),
        profile,
        scratch_dir: options.scratch.into(),
        generic_apps: vec![],
    });
    output.send(&handshake::first_frame(&cfg)).await?;
    let first = tokio::select! {
        _ = shutdown.wait_for(|v| *v) => return Ok(()),
        result = tokio::time::timeout(Duration::from_secs(30), input.recv()) =>
            result.context("Otter Welcome timed out")?.transpose()?,
    };
    ensure!(
        matches!(first, Some(Incoming::Frame(HubToNodeFrame::Welcome { node_id, .. })) if node_id == cfg.node_id),
        "expected matching Welcome before any Otter command"
    );
    output.send(&handshake::connected_event(&cfg)).await?;
    run_connected(
        cfg,
        shutdown,
        residents,
        &mut mpsc::channel(1).1,
        Connection::otter(input, output),
    )
    .await
}
