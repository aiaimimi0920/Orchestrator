use super::*;
use anyhow::{bail, ensure};
use rand_core::{OsRng, RngCore};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::io::BufReader;
use tokio::net::windows::named_pipe::NamedPipeServer;

mod inbox;
mod job;
mod pipe;
mod placement;
mod release;
mod rpc;
pub use pipe::run_host;

fn nonce() -> Result<String> {
    let mut bytes = [0u8; 16];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|e| anyhow::anyhow!("Herdr entropy unavailable: {e}"))?;
    Ok(hex::encode(bytes))
}

struct Session {
    terminal: placement::Terminal,
    stream: BufReader<NamedPipeServer>,
    _tree: job::Guard,
    thread: String,
    writable: bool,
    cwd: PathBuf,
    next: u32,
    turns: std::collections::BTreeSet<String>,
}

struct Owner {
    created: u64,
    project: String,
    handle: String,
    session: tokio::sync::Mutex<Option<Session>>,
    terminal: OnceLock<placement::Terminal>,
    releasing: OnceLock<ResidentIdentity>,
}

pub struct ResidentPool {
    hub: String,
    otter: bool,
    node: String,
    config: placement::Config,
    owners: Mutex<BTreeMap<String, Arc<Owner>>>,
}

impl ResidentPool {
    pub fn has_owners(&self) -> bool {
        !self.owners.lock().expect("resident owners").is_empty()
    }

    pub async fn enable(path: &Path, hub: &str, profile: &mut NodeProfile) -> Result<Self> {
        let config = placement::Config::load(path, profile).await?;
        for project in config.spaces.keys() {
            profile.tags.push(resident_tag(&AgentKind::Codex, project));
            if config.writable_projects.contains(project) {
                profile.tags.push(resident_write_tag(project));
            }
        }
        Ok(Self {
            config,
            hub: hub.into(),
            otter: false,
            node: profile.node_id.clone(),
            owners: Mutex::default(),
        })
    }

    /// Only the locally supervised Otter pipe opts into a credential-free
    /// session. A missing grant on an ordinary connection remains an error.
    pub async fn enable_otter(path: &Path, profile: &mut NodeProfile) -> Result<Self> {
        ensure!(
            profile.node_id.starts_with("orch-loom-")
                && profile.tags.iter().any(|s| s == "loom-otter-v1")
                && profile.tags.iter().any(|s| s == "loom-managed-v1"),
            "invalid Otter resident profile"
        );
        let mut pool = Self::enable(path, loom_output::OTTER_SCOPE, profile).await?;
        pool.otter = true;
        Ok(pool)
    }

    fn claim(
        &self,
        task: &TaskRecord,
        project: &str,
        session: &AgentSessionHandle,
    ) -> Result<Arc<Owner>> {
        let mut owners = self.owners.lock().expect("resident owners");
        if session.turn_count == 0 {
            // Only a positively signaled original process can be reaped.
            // Never infer that a pane was closed from a transient App error.
            owners.retain(|_, o| {
                o.releasing.get().is_some()
                    || !o.terminal.get().is_some_and(placement::Terminal::exited)
                    || o.session.try_lock().is_err()
            });
            ensure!(
                !owners.contains_key(&task.task_id),
                "resident already exists; no automatic replay"
            );
            ensure!(
                owners.len() < RESIDENT_CAPACITY,
                "resident limit reached; close unused sessions first"
            );
            let owner = Arc::new(Owner {
                created: task.created_at_ms,
                project: project.into(),
                handle: session
                    .session_id
                    .clone()
                    .filter(|h| valid_resident_handle(h))
                    .context("missing Herdr dispatch handle")?,
                session: Default::default(),
                terminal: OnceLock::new(),
                releasing: OnceLock::new(),
            });
            owners.insert(task.task_id.clone(), owner.clone());
            Ok(owner)
        } else {
            let owner = owners
                .get(&task.task_id)
                .context("no local Herdr owner; inspect original terminal")?;
            ensure!(
                owner.created == task.created_at_ms
                    && owner.releasing.get().is_none()
                    && owner.project == project
                    && session.session_id.as_ref() == Some(&owner.handle),
                "Herdr owner mismatch"
            );
            Ok(owner.clone())
        }
    }

    pub fn idle_inventory(&self) -> Vec<IdleResident> {
        let owners = self.owners.lock().expect("resident owners");
        owners
            .iter()
            .filter_map(|(task_id, owner)| {
                let slot = owner.session.try_lock().ok()?;
                let completed_turn = slot.as_ref()?.next.checked_sub(1)?;
                Some(IdleResident {
                    task_id: task_id.clone(),
                    session_id: owner.handle.clone(),
                    completed_turn,
                })
            })
            .collect()
    }

    pub fn close_active(&self, task: &TaskRecord) {
        let mut owners = self.owners.lock().expect("resident owners");
        if owners.get(&task.task_id).is_some_and(|o| {
            o.created == task.created_at_ms
                && Some(&o.project) == task.req.project_id.as_ref()
                && task.session.as_ref().is_some_and(|s| {
                    s.mode == AgentSessionMode::HerdrInteractive
                        && s.session_id.as_ref() == Some(&o.handle)
                })
        }) {
            owners.remove(&task.task_id);
        }
    }

    pub fn close(&self, task_id: &str, created: u64, handle: &str, attempt: TaskAttempt) -> bool {
        let mut owners = self.owners.lock().expect("resident owners");
        if !owners.get(task_id).is_some_and(|o| {
            // Either the last receipt is in transit / awaiting a reply, or
            // its follow-up is queued but not delivered yet.
            o.handle == handle
                && o.created == created
                && o.releasing.get().is_none()
                && attempt.retry_count == 0
                && o.session.try_lock().is_ok_and(|slot| {
                    slot.as_ref().is_some_and(|s| {
                        s.next == attempt.turn_count
                            || Some(s.next) == attempt.turn_count.checked_add(1)
                    })
                })
        }) {
            return false;
        }
        // Drop only this session's private pipe and job. Never kill by name.
        owners.remove(task_id);
        true
    }

    pub async fn screen(
        &self,
        id: &str,
        handle: Option<&str>,
        lines: u32,
    ) -> Result<Option<String>> {
        let owner = self
            .owners
            .lock()
            .expect("resident owners")
            .get(id)
            .cloned();
        let Some(owner) = owner else { return Ok(None) };
        ensure!(
            handle == Some(owner.handle.as_str()) && owner.releasing.get().is_none(),
            "wrong resident handle"
        );
        let terminal = owner.terminal.get().context("resident starting")?;
        terminal.screen(&self.config, lines).await.map(Some)
    }

    pub async fn turn(
        &self,
        task: &TaskRecord,
        node: &NodeProfile,
        mut ctx: DelegatedMcpContext<'_>,
        mut cancel: watch::Receiver<bool>,
        logs: impl TaskLogSink,
    ) -> Result<ExecutionOutcome> {
        task.validate_resident_target(node)
            .map_err(anyhow::Error::msg)?;
        ensure!(
            ctx.hub_http_url == self.hub
                && node.node_id == self.node
                && task.granted_leases.is_empty(),
            "Herdr identity or lease mismatch"
        );
        let TaskPayload::AgentDispatch {
            agent: AgentKind::Codex,
            prompt,
            role_template,
            inject_mcp_url,
            ..
        } = &task.req.payload
        else {
            bail!("unsupported resident adapter")
        };
        let mut env = BTreeMap::new();
        let grant = if self.otter {
            ensure!(
                ctx.delegated_mcp_token.is_none() && inject_mcp_url.is_none(),
                "Otter must not receive MCP authority"
            );
            None
        } else {
            environment::inject_mcp(&mut env, &ctx, inject_mcp_url.as_deref())?;
            Some(inbox::Grant::new(&env, task)?)
        };
        let session = task
            .session
            .as_ref()
            .context("missing Herdr dispatch session")?;
        let project = task
            .req
            .project_id
            .as_deref()
            .context("missing Herdr project")?;
        let space = self
            .config
            .spaces
            .get(project)
            .context("project not enabled for Herdr")?;
        let Some(SyncPlan::LocalClosedLoop { workspace_path }) = &task.sync_plan else {
            bail!("Herdr needs a local workspace")
        };
        let cwd = placement::local_dir(Path::new(workspace_path))?;
        let writable = task.req.resident_writes();
        ensure!(
            !writable || self.config.writable_projects.contains(project),
            "Herdr write not enabled"
        );
        let message = if session.turn_count == 0 {
            match role_template {
                Some(AgentRoleTemplate::Implementer) => format!("[Role: Implementer] Make minimal changes only in this project. Do not delegate.\n\nTask:\n{prompt}"),
                // The generic investigator template suggests an authenticated CLI.
                Some(AgentRoleTemplate::Investigator) if self.otter => format!("[Role: Investigator] Diagnose root causes with concrete file/line and runtime evidence. Rank hypotheses by evidence.\n\nTask:\n{prompt}"),
                Some(role) => format!("{}\n\nTask:\n{}", role.instructions(), prompt),
                None => prompt.clone(),
            }
        } else {
            session
                .follow_up_prompt
                .clone()
                .context("missing Herdr follow-up")?
        };
        let owner = self.claim(task, project, session)?;
        let mut slot = owner.session.try_lock().context("Herdr terminal busy")?;
        let n = session.turn_count;
        let handle = &owner.handle;
        if n > 0 {
            ensure!(
                slot.as_ref()
                    .is_some_and(|s| s.next == n && s.writable == writable && s.cwd == cwd),
                "stale Herdr turn or changed project policy"
            );
        }
        let work = async {
            if n == 0 {
                let (terminal, stream) = placement::launch(
                    &self.config,
                    &self.hub,
                    &self.node,
                    &task.task_id,
                    space,
                    &cwd,
                )
                .await?;
                owner
                    .terminal
                    .set(terminal.clone())
                    .map_err(|_| anyhow::anyhow!("duplicate Herdr launch"))?;
                logs.emit((
                    EventStreamKind::System,
                    "Herdr terminal and project pane verified".into(),
                ));
                let mut stream = BufReader::new(stream);
                let tree = job::Guard::new(terminal.clone())?;
                let thread = rpc::initialize(
                    &mut stream,
                    &self.config,
                    &cwd,
                    &terminal.address,
                    &tree.id,
                    writable,
                    grant.is_some(),
                )
                .await?;
                *slot = Some(Session {
                    terminal,
                    stream,
                    _tree: tree,
                    thread,
                    writable,
                    cwd,
                    next: 0,
                    turns: Default::default(),
                });
            }
            let active = slot
                .as_mut()
                .context("Herdr session unavailable; manual reconciliation required")?;
            active.terminal.verify(&self.config).await?;
            // No replay even when the acknowledgement is lost. Advance the
            // cursor only on a correlated terminal result.
            active.next = u32::MAX;
            let outcome =
                rpc::turn(active, n, &message, handle, grant, &mut ctx.interrupt_rx).await?;
            active.next = n.checked_add(1).context("Herdr turn limit")?;
            Ok(outcome)
        };
        let duration = Duration::from_secs(task.req.timeout_secs.unwrap_or(1800).clamp(1, 7200));
        let result = tokio::select! {
            biased;
            _=cancelled(&mut cancel)=>Ok(ExecutionOutcome{
                kind:ExecutionOutcomeKind::Cancelled,exit_code:-1,session_id:Some(handle.clone()),
                summary:"Herdr channel closed; verify original terminal".into()
            }),
            _=tokio::time::sleep(duration)=>Err(anyhow::anyhow!("Herdr deadline exceeded; verify original terminal")),
            result=work=>result,
        };
        // A failed task can never resume. Dropping this exact owner's job
        // releases our own host, not a same-name or replacement terminal.
        // In-flight disconnects are not resumable. Do not leave a running
        // child with no reader. Completed, idle owners are not affected.
        if !result.as_ref().is_ok_and(|o| o.exit_code == 0) {
            *slot = None;
            let mut owners = self.owners.lock().expect("resident owners");
            if owners
                .get(&task.task_id)
                .is_some_and(|o| Arc::ptr_eq(o, &owner))
            {
                owners.remove(&task.task_id);
            }
        }
        result
    }
}
