//! Native Hub only. The browser chooses a configured destination; it never specifies
//! ssh options, authentication material, an arbitrary address, or a local file.
use super::*;
use anyhow::{ensure, Context};
use orch_engine::HubStorage;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path as FsPath;
mod session;
mod transport;

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Target {
    host: String,
    user: String,
    port: u16,
    identity_file: String,
    known_hosts: String,
    project: String,
    directory: String,
}

impl Target {
    fn validate(&self) -> Result<()> {
        let identifier = |s: &str, max| {
            !s.is_empty()
                && s.len() <= max
                && !s.starts_with('-')
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        };
        ensure!(
            identifier(&self.user, 64)
                && self.port != 0
                && (identifier(&self.host, 253) || self.host.parse::<std::net::Ipv6Addr>().is_ok()),
            "invalid SSH destination"
        );
        ensure!(
            identifier(&self.project, 128)
                && !matches!(self.project.as_str(), "." | "..")
                && self.directory.starts_with('/')
                && self.directory.len() <= 1024
                && !self.directory.chars().any(char::is_control)
                && self.directory[1..]
                    .split('/')
                    .all(|c| !matches!(c, "" | "." | "..")),
            "invalid SSH project or directory"
        );
        for path in [&self.identity_file, &self.known_hosts] {
            ensure!(
                FsPath::new(path).is_absolute()
                    && !path.contains(['"', '%', '$'])
                    && !path.chars().any(char::is_control),
                "invalid SSH trust file path"
            );
            #[cfg(windows)]
            ensure!(
                path.starts_with("C:") || path.starts_with("c:"),
                "local C: SSH files required"
            );
        }
        Ok(())
    }
    fn id(&self) -> String {
        let digest = Sha256::digest(serde_json::to_vec(self).expect("SSH configuration"));
        format!("orch-ssh-{}", hex::encode(&digest[..16]))
    }
    fn profile(&self, id: &str, name: &str, metrics: NodeMetrics) -> NodeProfile {
        NodeProfile {
            node_id: id.into(),
            display_name: if name.is_empty() {
                self.host.clone()
            } else {
                name.into()
            },
            os: OsFamily::Linux,
            tags: vec!["ssh".into()],
            agents: vec![],
            apps: vec![],
            workspaces: vec![WorkspaceDescriptor {
                project_id: self.project.clone(),
                root_path: self.directory.clone(),
                is_primary_worktree: false,
                git_branch: None,
                lan_git_url: None,
            }],
            lan: LanFingerprint {
                lan_segment_id: String::new(),
                local_ips: vec![],
                peer_probe_port: None,
                project_origin_id: None,
            },
            metrics,
            online: true,
            last_heartbeat_ms: now_ms(),
        }
    }
}

#[derive(Default)]
pub(super) struct Targets {
    entries: BTreeMap<String, Arc<Target>>,
    pairing: tokio::sync::Mutex<()>,
}
impl Targets {
    pub(super) fn load() -> Result<Self> {
        let Some(path) = std::env::var_os("ORCH_SSH_TARGETS") else {
            return Ok(Self::default());
        };
        let path = PathBuf::from(path);
        ensure!(
            path.is_absolute(),
            "ORCH_SSH_TARGETS must be an absolute path"
        );
        #[cfg(windows)]
        ensure!(
            path.starts_with("C:") || path.starts_with("c:"),
            "local C: SSH configuration required"
        );
        let file = std::fs::File::open(path).context("open ORCH_SSH_TARGETS")?;
        ensure!(
            file.metadata()?.len() <= 128 * 1024,
            "oversized ORCH_SSH_TARGETS"
        );
        let entries: Vec<Target> = serde_json::from_reader(file)
            .map_err(|_| anyhow::anyhow!("invalid ORCH_SSH_TARGETS JSON"))?;
        ensure!(entries.len() <= 32, "at most 32 SSH targets");
        let mut config = Self::default();
        for t in entries {
            t.validate()?;
            ensure!(
                config.entries.insert(t.id(), Arc::new(t)).is_none(),
                "duplicate SSH target"
            );
        }
        Ok(config)
    }
    pub(super) fn catalog(&self) -> serde_json::Value {
        let targets: Vec<_> = self
            .entries
            .iter()
            .map(|(id, t)| {
                json!({"id":id,"endpoint":format!("{}@{}:{}",t.user,t.host,t.port),
            "project":t.project,"directory":t.directory})
            })
            .collect();
        json!(targets)
    }
    pub(super) fn restore(
        &self,
        engine: &Arc<NativeHubEngine>,
        registry: &WsHubRegistry,
    ) -> Result<()> {
        for (id, target) in &self.entries {
            if let Some((marker, profile)) = engine
                .storage
                .get_node_auth_raw(id)
                .map_err(anyhow::Error::msg)?
            {
                if marker.starts_with("ssh:") {
                    ensure!(
                        tokio::runtime::Handle::try_current().is_ok(),
                        "SSH workers require a Tokio runtime"
                    );
                    session::start(engine, registry, target.clone(), marker, profile, false);
                }
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pair {
    id: String,
    name: String,
}

pub(super) async fn pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<Pair>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let error = |status, reason: &str| (status, Json(json!({"error":reason}))).into_response();
    let Some(target) = state.ssh.entries.get(&req.id) else {
        return error(StatusCode::BAD_REQUEST, "SSH 主机未授权，请刷新");
    };
    if req.name.chars().count() > 64 || req.name.chars().any(char::is_control) {
        return error(StatusCode::BAD_REQUEST, "单元名称无效");
    }
    let Ok(_permit) = state.ssh.pairing.try_lock() else {
        return error(StatusCode::CONFLICT, "已有 SSH 配对正在验证");
    };
    let storage_error = || error(StatusCode::INTERNAL_SERVER_ERROR, "SSH 节点存储失败");
    let check = || match state.engine.storage.get_node_auth_raw(&req.id) {
        Ok(None) => None,
        Ok(Some(_)) => Some(error(StatusCode::CONFLICT, "SSH 主机已配对")),
        Err(_) => Some(storage_error()),
    };
    if let Some(resp) = check() {
        return resp;
    }
    let Ok(metrics) = transport::probe(target).await else {
        return error(
            StatusCode::BAD_REQUEST,
            "SSH 验证失败，请核对主机密钥、登录权限、Linux Python 3 和项目目录",
        );
    };
    let _mutation = state.ws_registry.mutation();
    if let Some(resp) = check() {
        return resp;
    }
    let marker = format!("ssh:{}", state.engine.clock.random_hex(16));
    let profile = target.profile(&req.id, req.name.trim(), metrics);
    if state
        .engine
        .storage
        .upsert_node(&req.id, Some(&marker), &profile, now_ms())
        .is_err()
    {
        return storage_error();
    }
    session::start(
        &state.engine,
        &state.ws_registry,
        target.clone(),
        marker,
        profile,
        true,
    );
    Json(json!({"node_id":req.id})).into_response()
}
