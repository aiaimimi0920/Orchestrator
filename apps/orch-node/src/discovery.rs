use super::*;
use anyhow::ensure;
use orch_drivers::{
    app_endpoint, builtin_base, checked_directory, detect_installed_agents, detect_toolchain_tags,
    metadata_without_link, try_load_generic_app_manifests,
};
use serde::Deserialize;
use std::io::Read;

#[derive(Default, Deserialize)]
struct ProjectOriginFile {
    origin: Option<String>,
    device: Option<String>,
}

fn read_small(path: &Path, limit: u64) -> Result<Option<String>> {
    let Some(meta) = metadata_without_link(path)? else {
        return Ok(None);
    };
    ensure!(
        meta.is_file() && meta.len() <= limit,
        "invalid or oversized project metadata"
    );
    let mut raw = String::with_capacity(meta.len() as usize);
    std::fs::File::open(path)?
        .take(limit + 1)
        .read_to_string(&mut raw)?;
    ensure!(raw.len() as u64 <= limit, "oversized project metadata");
    Ok(Some(raw))
}

/// A malformed or unavailable optional Git hint never changes the workspace
/// identity. Do not follow gitdir files or linked metadata outside a project.
pub fn read_git_head_branch(workspace_dir: &Path) -> Option<String> {
    let git = checked_directory(&workspace_dir.join(".git")).ok()?;
    let raw = read_small(&git.join("HEAD"), 4096).ok()??;
    let head = raw.trim_end_matches(['\n', '\r']);
    if let Some(branch) = head.strip_prefix("ref: refs/heads/") {
        return (!branch.is_empty()
            && !branch.chars().any(|c| c.is_whitespace() || c.is_control()))
        .then(|| branch.to_owned());
    }
    (matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| head[..7].to_owned())
}

fn discover_projects(root: Option<&Path>) -> Result<(ProjectOriginFile, Vec<WorkspaceDescriptor>)> {
    let Some(root) = root else {
        return Ok(Default::default());
    };
    let root = checked_directory(root).context("invalid --projects-root")?;
    let origin = match read_small(&root.join(".project-origin.json"), 65536)? {
        None => ProjectOriginFile::default(),
        Some(raw) => {
            let parsed: ProjectOriginFile = serde_json::from_str(&raw)
                .map_err(|_| anyhow::anyhow!("invalid .project-origin.json"))?;
            ensure!(
                (parsed.origin.is_some() || parsed.device.is_some())
                    && [&parsed.origin, &parsed.device]
                        .into_iter()
                        .flatten()
                        .all(|s| !s.is_empty()
                            && s.len() <= 512
                            && s.trim() == s
                            && !s.chars().any(char::is_control)),
                "invalid origin or device in .project-origin.json"
            );
            parsed
        }
    };
    let mut workspaces = Vec::new();
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if !ft.is_dir() || ft.is_symlink() {
            continue;
        }
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("non-UTF8 project name"))?;
        if name.starts_with(['.', '_']) || name == "Release" {
            continue;
        }
        ensure!(
            name.trim() == name && !name.chars().any(char::is_control),
            "unsafe project name"
        );
        let path = entry.path();
        ensure!(
            metadata_without_link(&path)?.is_some_and(|m| m.is_dir()),
            "project directory changed during discovery"
        );
        workspaces.push(WorkspaceDescriptor {
            project_id: name,
            root_path: path.to_str().context("non-UTF8 project path")?.to_owned(),
            is_primary_worktree: true,
            git_branch: read_git_head_branch(&path),
            lan_git_url: None,
        });
    }
    workspaces.sort_by(|a, b| a.project_id.cmp(&b.project_id));
    Ok((origin, workspaces))
}

pub(super) fn check_workspace_binding(
    workspaces: &[WorkspaceDescriptor],
    project: Option<&str>,
    path: &str,
) -> Result<()> {
    ensure!(
        workspaces
            .iter()
            .any(|w| Some(w.project_id.as_str()) == project && w.root_path == path),
        "local workspace is not declared for this project"
    );
    checked_directory(Path::new(path))?;
    Ok(())
}

pub fn optional_env(name: &str) -> Result<Option<String>> {
    match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(_) => anyhow::bail!("invalid environment encoding: {name}"),
    }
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

fn probe_local_tcp(default: &str, var: &str) -> Result<bool> {
    let url = app_endpoint(&builtin_base(var, default)?, "status")?;
    if std::env::var("ORCH_ASSUME_APPS_HEALTHY").as_deref() == Ok("1") {
        return Ok(true);
    }
    let port = url
        .port_or_known_default()
        .context("missing application port")?;
    let host = url.host_str().context("missing application host")?;
    let ping = |ip| {
        std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::new(ip, port),
            Duration::from_millis(80),
        )
        .is_ok()
    };
    // Discovery is local and bounded. Do not resolve arbitrary DNS names
    // synchronously in the worker's startup path.
    if host == "localhost" {
        return Ok(ping(std::net::Ipv4Addr::LOCALHOST.into())
            || ping(std::net::Ipv6Addr::LOCALHOST.into()));
    }
    Ok(host.trim_matches(['[', ']']).parse().is_ok_and(ping))
}

pub async fn check_application_health(
    profile: &mut NodeProfile,
    manifests: &[GenericAppManifest],
) -> Result<()> {
    let mut checks = futures_util::stream::iter(manifests)
        .map(|manifest| async move { (&manifest.app_id, manifest.startup_health().await) })
        .buffer_unordered(8);
    while let Some((id, status)) = checks.next().await {
        let app = profile
            .apps
            .iter_mut()
            .find(|app| &app.app_id == id)
            .context("missing registered application")?;
        app.healthy = status?;
        if !app.healthy {
            eprintln!("startup health check failed for application {id}");
        }
    }
    Ok(())
}

fn base_profile(
    explicit_node_id: Option<String>,
    projects_root: Option<&Path>,
) -> Result<NodeProfile> {
    let (origin, workspaces) = discover_projects(projects_root)?;
    let node_id = explicit_node_id
        .or(origin.device)
        .or(optional_env("COMPUTERNAME")?)
        .or(optional_env("HOSTNAME")?)
        .context("missing node identity; use --node-id")?;
    let os = if cfg!(windows) {
        OsFamily::Windows
    } else if cfg!(target_os = "linux") {
        OsFamily::Linux
    } else if cfg!(target_os = "macos") {
        OsFamily::Macos
    } else {
        OsFamily::Other
    };
    let max_concurrency = std::thread::available_parallelism()
        .map(|n| (n.get() as u32).clamp(2, 16))
        .unwrap_or(4);
    Ok(NodeProfile {
        node_id: node_id.clone(),
        display_name: node_id,
        os,
        tags: detect_toolchain_tags(),
        agents: vec![],
        apps: vec![],
        workspaces,
        lan: LanFingerprint {
            lan_segment_id: String::new(),
            local_ips: vec![],
            peer_probe_port: None,
            project_origin_id: origin.origin,
        },
        metrics: sample_live_node_metrics(
            &NodeMetrics {
                max_concurrency,
                ..NodeMetrics::default()
            },
            0,
            projects_root.unwrap_or_else(|| Path::new(".")),
        ),
        online: true,
        last_heartbeat_ms: now_ms(),
    })
}

pub fn restrict_managed_profile(profile: &mut NodeProfile) -> Result<()> {
    ensure!(
        profile.node_id.starts_with("orch-loom-") && !profile.workspaces.is_empty(),
        "invalid managed Loom profile"
    );
    profile.apps.clear();
    profile.agents.clear();
    if restrict_evaluator(profile)? {
        profile.tags.push("loom-managed-v1".into());
        return Ok(());
    }
    profile.tags.extend([
        "loom-managed-v1".into(),
        "loom-output-v1".into(),
        "loom-bundle-v1".into(),
    ]);
    profile.metrics.max_concurrency = 1;
    Ok(())
}

pub fn restrict_evaluator(profile: &mut NodeProfile) -> Result<bool> {
    if let [ws] = &profile.workspaces[..] {
        let root = Path::new(&ws.root_path);
        if let Some(raw) = read_small(&root.join("compute.slots"), 1024)? {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Policy {
                slots: u32,
                binary: String,
            }
            let Policy { slots, binary } = serde_json::from_str(&raw)?;
            ensure!(
                (1..=16).contains(&slots)
                    && matches!(ws.project_id.as_str(), "build" | "Judge")
                    && Path::new(&binary).is_absolute()
                    && !binary.chars().any(char::is_control)
                    && matches!(
                        Path::new(&binary).file_name().and_then(|s| s.to_str()),
                        Some("node" | "node.exe")
                    )
                    && read_small(&root.join("compute.path"), 4096)?.is_some()
                    && metadata_without_link(&root.join("task.mjs"))?.is_some_and(|m| m.is_file()),
                "invalid evaluator policy"
            );
            profile.metrics.max_concurrency = slots.min(profile.metrics.max_concurrency);
            profile.agents.clear();
            profile.apps.clear();
            profile.tags.push(format!(
                "loom-eval-v1:{}:{binary}",
                profile.metrics.max_concurrency
            ));
            return Ok(true);
        }
    }
    Ok(false)
}

/// The pipe owner is our only peer. Do not open even a discovery socket or
/// probe endpoints inherited from the launching desktop's environment.
pub(super) fn otter_profile(node_id: &str, root: &Path) -> Result<NodeProfile> {
    let mut profile = base_profile(Some(node_id.to_owned()), Some(root))?;
    restrict_managed_profile(&mut profile)?;
    profile.tags.push("loom-otter-v1".into());
    Ok(profile)
}

pub fn try_discover_node_profile(
    explicit_node_id: Option<String>,
    projects_root: Option<&Path>,
    apps_manifest_dir: Option<&Path>,
) -> Result<(NodeProfile, Vec<GenericAppManifest>)> {
    let mut profile = base_profile(explicit_node_id, projects_root)?;
    let generic_apps = apps_manifest_dir
        .map(try_load_generic_app_manifests)
        .transpose()?
        .unwrap_or_default();
    let (loom_healthy, beaver_healthy) = std::thread::scope(|s| {
        let loom = s.spawn(|| probe_local_tcp("http://127.0.0.1:8765", "LOOM_DAEMON_URL"));
        let beaver = s.spawn(|| probe_local_tcp("http://127.0.0.1:4780", "BEAVER_API_URL"));
        Result::<_, anyhow::Error>::Ok((
            loom.join().expect("loom probe")?,
            beaver.join().expect("beaver probe")?,
        ))
    })?;
    let mut apps = vec![
        LocalAppDescriptor {
            app_id: "loom".into(),
            display_name: "Loom Control Hub".into(),
            protocol: AppTriggerProtocol::LoomHttp,
            healthy: loom_healthy,
        },
        LocalAppDescriptor {
            app_id: "beaver".into(),
            display_name: "Beaver Game Studio".into(),
            protocol: AppTriggerProtocol::BeaverHttp,
            healthy: beaver_healthy,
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
            healthy: !matches!(
                &ga.trigger,
                orch_drivers::GenericTriggerSpec::HttpWebhook {
                    health_path: Some(_),
                    ..
                }
            ),
        });
    }

    profile.agents = detect_installed_agents();
    profile.apps = apps;
    (profile.lan.lan_segment_id, profile.lan.local_ips) = discover_lan_ipv4();
    Ok((profile, generic_apps))
}

/// Compatibility wrapper for embedders; the CLI always propagates discovery errors.
pub fn auto_discover_node_profile(
    id: Option<String>,
    projects: Option<&Path>,
    apps: Option<&Path>,
) -> (NodeProfile, Vec<GenericAppManifest>) {
    try_discover_node_profile(id, projects, apps).unwrap_or_else(|e| {
        eprintln!("node registration disabled: {e:#}");
        (
            NodeProfile {
                node_id: String::new(),
                display_name: String::new(),
                os: OsFamily::Other,
                tags: vec![],
                agents: vec![],
                apps: vec![],
                workspaces: vec![],
                lan: LanFingerprint {
                    lan_segment_id: String::new(),
                    local_ips: vec![],
                    peer_probe_port: None,
                    project_origin_id: None,
                },
                metrics: NodeMetrics::default(),
                online: false,
                last_heartbeat_ms: 0,
            },
            vec![],
        )
    })
}

#[cfg(test)]
mod tests;
