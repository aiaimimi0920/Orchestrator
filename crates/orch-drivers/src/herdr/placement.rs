use super::*;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Config {
    hc: String,
    app: String,
    pub codex: String,
    pub codex_home: String,
    #[serde(default)]
    pub writable_projects: std::collections::BTreeSet<String>,
    pub spaces: BTreeMap<String, String>,
}

fn normalized(path: &Path, dir: bool) -> Result<String> {
    ensure!(
        path.is_absolute()
            && path.to_str().is_some_and(|s| s
                .strip_prefix(r"\\?\")
                .unwrap_or(s)
                .get(..3)
                .is_some_and(|p| p.eq_ignore_ascii_case("C:\\") || p.eq_ignore_ascii_case("C:/"))),
        "Herdr requires absolute local C: paths"
    );
    checked_directory(if dir {
        path
    } else {
        path.parent().context("missing Herdr directory")?
    })?;
    let meta = metadata_without_link(path)?.context("missing Herdr path")?;
    ensure!(
        if dir { meta.is_dir() } else { meta.is_file() },
        "invalid Herdr path type"
    );
    let resolved = path.canonicalize()?;
    let plain = resolved
        .to_str()
        .and_then(|s| s.strip_prefix(r"\\?\"))
        .context("invalid local Herdr path")?;
    ensure!(
        plain
            .get(..3)
            .is_some_and(|p| p.eq_ignore_ascii_case("C:\\")),
        "non-local Herdr path"
    );
    Ok(plain.to_owned())
}

pub(super) fn local_dir(path: &Path) -> Result<PathBuf> {
    normalized(path, true).map(PathBuf::from)
}

impl Config {
    pub async fn load(path: &Path, profile: &NodeProfile) -> Result<Self> {
        // A project need not have its own Space to be writable by another task.
        // Check all declared roots before reading configuration or running tools.
        let projects = profile
            .workspaces
            .iter()
            .map(|w| local_dir(Path::new(&w.root_path)))
            .collect::<Result<Vec<_>>>()?;
        let private_file = |file: &Path| -> Result<String> {
            let file = normalized(file, false)?;
            ensure!(
                !projects.iter().any(|p| overlap(p, Path::new(&file))),
                "Herdr config and executables must be separate from projects"
            );
            Ok(file)
        };
        let path = private_file(path)?;
        let mut raw = String::new();
        tokio::fs::File::open(path)
            .await?
            .take(65537)
            .read_to_string(&mut raw)
            .await?;
        ensure!(raw.len() <= 65536, "Herdr config too large");
        let mut cfg: Self =
            toml::from_str(&raw).map_err(|_| anyhow::anyhow!("invalid Herdr config"))?;
        for exe in [&mut cfg.hc, &mut cfg.app, &mut cfg.codex] {
            *exe = private_file(Path::new(exe))?;
            ensure!(
                Path::new(exe)
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("exe")),
                "expected an .exe"
            );
        }
        cfg.codex_home = normalized(Path::new(&cfg.codex_home), true)?;
        let home = Path::new(&cfg.codex_home);
        let mut protected = std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .into_iter()
            .collect::<Vec<_>>();
        for root in ["USERPROFILE", "HOME"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
        {
            protected.extend([root.join(".codex"), root.join(".codex-gd")]);
        }
        for p in protected {
            let p = if p.try_exists()? { local_dir(&p)? } else { p };
            ensure!(
                !overlap(home, &p),
                "provide a separate dedicated Codex home"
            );
        }
        for cwd in &projects {
            ensure!(
                !overlap(home, cwd),
                "Codex home must be separate from projects"
            );
        }
        ensure!(!cfg.spaces.is_empty(), "missing Herdr project bindings");
        ensure!(
            cfg.writable_projects.is_empty()
                || (profile.node_id.starts_with("orch-loom-")
                    && profile.tags.iter().any(|t| t == "loom-managed-v1")
                    && cfg
                        .writable_projects
                        .iter()
                        .all(|p| cfg.spaces.contains_key(p))),
            "writable projects require explicit managed Loom Space bindings"
        );
        let layout = control(&cfg.app, &["ls"]).await?;
        for (project, space) in &cfg.spaces {
            let workspace = profile
                .workspaces
                .iter()
                .find(|w| w.is_primary_worktree && &w.project_id == project)
                .context("unknown Herdr primary project")?;
            let cwd = local_dir(Path::new(&workspace.root_path))?;
            local_space(&layout, space, &cwd)?;
        }
        let status = control(&cfg.hc, &["server", "status", "--json"]).await?;
        core_id(&status)?;
        for writable in [false, true] {
            if writable && cfg.writable_projects.is_empty() {
                continue;
            }
            let help = read_output(
                pipe::codex_command(&cfg.codex, &cfg.codex_home, writable)
                    .current_dir(home)
                    .arg("--help"),
            )
            .await?;
            ensure!(
                help.contains("--stdio"),
                "explicit Codex executable must support local --no-daemon app-server --stdio"
            );
        }
        Ok(cfg)
    }
}

fn overlap(a: &Path, b: &Path) -> bool {
    let lower = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    let (a, b) = (lower(a), lower(b));
    a.starts_with(&b) || b.starts_with(&a)
}

async fn output(exe: &str, args: &[&str]) -> Result<String> {
    read_output(environment::payload_command(exe).args(args)).await
}

async fn read_output(command: &mut tokio::process::Command) -> Result<String> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .unwrap()
            .take(2_097_153)
            .read_to_end(&mut bytes)
            .await?;
        ensure!(bytes.len() <= 2_097_152, "oversized Herdr control response");
        ensure!(
            child.wait().await?.success(),
            "Herdr control command failed; check placement before retrying"
        );
        String::from_utf8(bytes).context("Herdr response was not UTF-8")
    })
    .await
    .context("Herdr control outcome unknown; inspect before retrying")?
}

async fn control(exe: &str, args: &[&str]) -> Result<Value> {
    serde_json::from_str(&output(exe, args).await?).context("invalid Herdr control response")
}

fn core_id(status: &Value) -> Result<&str> {
    status["core"]["id"]
        .as_str()
        .filter(|v| !v.is_empty())
        .context("missing Herdr Core id")
}

fn local_space<'a>(layout: &'a Value, space: &str, cwd: &Path) -> Result<&'a Value> {
    ensure!(
        !space.is_empty()
            && space
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
        "invalid Herdr Space id"
    );
    let mut spaces = layout["spaces"]
        .as_array()
        .context("missing Herdr Spaces")?
        .iter()
        .filter(|s| s["id"] == space && s.get("machine").is_some_and(|m| m.is_null() || m == ""));
    let s = spaces
        .next()
        .context("local Herdr project Space not found")?;
    let folder = s["folder"]
        .as_str()
        .context("Herdr Space must have a project folder")?;
    ensure!(
        spaces.next().is_none() && local_dir(Path::new(folder))? == cwd,
        "wrong or ambiguous Herdr project Space"
    );
    Ok(s)
}

#[derive(Clone)]
pub(super) struct Terminal {
    core: String,
    pub address: String,
    name: String,
    tag: String,
    space: String,
    tab: String,
    pane: String,
    cwd: PathBuf,
    pid: u32,
    host: Arc<pipe::Host>,
    created: u64,
}

impl Terminal {
    pub fn exited(&self) -> bool {
        self.host.exited()
    }

    async fn identity(&self, cfg: &Config) -> Result<()> {
        ensure!(!self.exited(), "Herdr host exited");
        ensure!(
            core_id(&control(&cfg.hc, &["server", "status", "--json"]).await?)? == self.core,
            "Herdr Core replaced"
        );
        let get = control(&cfg.hc, &["get", &self.address, "--json"]).await?;
        let labels = &get["labels"];
        ensure!(
            get["address"] == self.address
                && get["state"] == "live"
                && get["name"] == self.name
                && get["pid"] == self.pid
                && get["created_ms"] == self.created
                && get["keep"] == false
                && labels["herdr.space"] == self.space
                && labels["herdr.tab"] == self.tab
                && labels["orch.owner"] == self.tag
                && local_dir(Path::new(
                    get["cwd"].as_str().context("missing launch directory")?
                ))? == self.cwd,
            "Herdr process identity changed"
        );
        Ok(())
    }

    async fn visible_pane(&self, cfg: &Config) -> Result<Option<String>> {
        let layout = control(&cfg.app, &["ls"]).await?;
        let s = local_space(&layout, &self.space, &self.cwd)?;
        let tabs = s["tabs"].as_array().context("missing Herdr tabs")?;
        let mut found = tabs.iter().filter(|t| t["id"] == self.tab);
        let Some(t) = found.next() else {
            return Ok(None);
        };
        ensure!(found.next().is_none(), "duplicate Herdr tab");
        let panes = t["terminals"].as_array().context("missing Herdr panes")?;
        let mut matches = panes.iter().filter(|p| p["terminal"] == self.address);
        let Some(entry) = matches.next() else {
            return Ok(None);
        };
        ensure!(matches.next().is_none(), "duplicate Herdr terminal in tab");
        let Some(pane) = entry["pane"].as_str().filter(|p| !p.trim().is_empty()) else {
            return Ok(None);
        };
        ensure!(
            panes.iter().filter(|p| p["pane"] == pane).count() == 1,
            "duplicate Herdr pane in tab"
        );
        Ok(Some(pane.to_owned()))
    }

    pub async fn verify(&self, cfg: &Config) -> Result<()> {
        self.identity(cfg).await?;
        ensure!(
            self.visible_pane(cfg).await?.as_deref() == Some(self.pane.as_str()),
            "Herdr pane changed or not visible in approved project"
        );
        Ok(())
    }

    pub async fn screen(&self, cfg: &Config, lines: u32) -> Result<String> {
        self.verify(cfg).await?;
        let screen = output(&cfg.hc, &["read", "--lines", "0", &self.address]).await?;
        // Never forward typed operator input or restored scrollback.
        let mut visible: Vec<_> = screen
            .lines()
            .map(str::trim)
            .filter(|s| pipe::PROGRESS.contains(s))
            .rev()
            .take(lines.clamp(1, 200) as usize)
            .collect();
        ensure!(!visible.is_empty(), "no verified progress on screen");
        visible.reverse();
        Ok(visible.join("\n"))
    }
}

pub(super) async fn launch(
    cfg: &Config,
    hub: &str,
    node: &str,
    task: &str,
    space: &str,
    cwd: &Path,
) -> Result<(Terminal, NamedPipeServer)> {
    let tag = hex::encode(Sha256::digest(serde_json::to_vec(&(hub, node, task))?));
    let name = format!("orch_{}", &tag[..24]);
    let owner = format!("orch.owner={tag}");
    let status = control(&cfg.hc, &["server", "status", "--json"]).await?;
    let core = core_id(&status)?.to_owned();
    let ls = control(&cfg.hc, &["ls", "--json", "--all", "--label", &owner]).await?;
    ensure!(
        ls["terminals"].as_array().is_some_and(Vec::is_empty),
        "existing Herdr dispatch; reconcile without relaunching"
    );
    let layout = control(&cfg.app, &["ls"]).await?;
    local_space(&layout, space, cwd)?;
    let tab = format!("tb{}", nonce()?);
    let id = nonce()?;
    let server = pipe::listen(&id)?;
    let host = std::env::current_exe()?;
    let launched = control(
        &cfg.hc,
        &[
            "run",
            "--bg",
            "--no-parent",
            "--no-notify",
            "--name",
            &name,
            "--cwd",
            cwd.to_str().context("non-UTF8 cwd")?,
            "--label",
            &format!("herdr.space={space}"),
            "--label",
            &format!("herdr.tab={tab}"),
            "--label",
            &owner,
            "--json",
            "--",
            host.to_str().context("non-UTF8 host")?,
            "--herdr-host",
            &std::process::id().to_string(),
            &id,
        ],
    )
    .await?;
    let address = launched["address"]
        .as_str()
        .filter(|a| {
            a.starts_with('t')
                && a.len() > 1
                && a.len() <= 32
                && a.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        .context("missing local Herdr address")?;
    let get = control(&cfg.hc, &["get", address, "--json"]).await?;
    let pid = get["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .filter(|p| *p > 0)
        .context("no Herdr process")?;
    let created = get["created_ms"]
        .as_u64()
        .context("no Herdr creation time")?;
    let mut t = Terminal {
        core,
        address: address.into(),
        name,
        space: space.into(),
        tab,
        pane: String::new(),
        tag,
        cwd: cwd.into(),
        pid,
        host: Arc::new(pipe::Host::open(pid)?),
        created,
    };
    pipe::accept(&server, pid).await?;
    t.identity(cfg).await?;
    for delay in [0, 100, 250, 500, 1000, 1500] {
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        if let Some(pane) = t.visible_pane(cfg).await? {
            t.identity(cfg).await?;
            t.pane = pane;
            return Ok((t, server));
        }
    }
    bail!("Herdr pane adoption unconfirmed; agent not started")
}
