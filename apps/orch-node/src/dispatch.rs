use super::*;
use orch_drivers::{
    execute_task_payload, prepare_workspace_cancellable, DelegatedMcpContext, ExecutionOutcome,
    ExecutionOutcomeKind, TaskLogSink,
};
use tokio::task::JoinSet;

struct Controls {
    cancel: watch::Sender<bool>,
    interrupt: watch::Sender<bool>,
    explicit_cancel: bool,
    created_at_ms: u64,
    attempt: TaskAttempt,
    resident_handle: Option<String>,
}

impl Controls {
    fn accepts(&self, attempt: Option<TaskAttempt>, handle: Option<&str>) -> bool {
        if let Some(expected) = &self.resident_handle {
            attempt == Some(self.attempt) && handle == Some(expected.as_str())
        } else {
            // Only the first delivery has no older attempt to confuse it with.
            attempt.map_or(
                self.attempt.turn_count == 0 && self.attempt.retry_count == 0,
                |a| a == self.attempt,
            ) && !handle.is_some_and(valid_resident_handle)
        }
    }
}

#[derive(Default)]
struct ScreenRing {
    lines: VecDeque<String>,
    used_bytes: usize,
}

#[derive(Default)]
struct ScreenCache {
    buffers: HashMap<String, ScreenRing>,
    order: VecDeque<String>,
}

pub(super) struct Jobs {
    cfg: Arc<NodeAgentConfig>,
    frames: outbound::Outbound,
    active: Arc<AtomicU32>,
    controls: Mutex<HashMap<String, Controls>>,
    screens: Mutex<ScreenCache>,
    relay: Option<Arc<otter::Relay>>,
    #[cfg(windows)]
    residents: Option<Arc<ResidentPool>>,
}

impl Jobs {
    pub fn new(
        cfg: Arc<NodeAgentConfig>,
        frames: outbound::Outbound,
        active: Arc<AtomicU32>,
        residents: Option<Arc<ResidentPool>>,
        relay: Option<Arc<otter::Relay>>,
    ) -> Self {
        #[cfg(not(windows))]
        let _ = residents;
        Self {
            #[cfg(windows)]
            residents,
            relay,
            cfg,
            frames,
            active,
            controls: Mutex::default(),
            screens: Mutex::default(),
        }
    }

    /// A stale frame for a registered task is consumed without forwarding
    /// it to the idle-owner or retained-workspace cleanup paths.
    pub fn cancel(
        &self,
        id: &str,
        created_at_ms: Option<u64>,
        attempt: Option<TaskAttempt>,
        handle: Option<&str>,
    ) -> bool {
        if let Some(job) = self.controls.lock().expect("task controls").get_mut(id) {
            if (created_at_ms == Some(job.created_at_ms)
                || (created_at_ms.is_none() && job.resident_handle.is_none()))
                && job.accepts(attempt, handle)
            {
                job.explicit_cancel = true;
                let _ = job.cancel.send(true);
            }
            return true;
        }
        false
    }

    pub fn interrupt(&self, id: &str, attempt: Option<TaskAttempt>, handle: Option<&str>) {
        if let Some(job) = self.controls.lock().expect("task controls").get(id) {
            if job.accepts(attempt, handle) {
                let _ = job.interrupt.send(true);
            }
        }
    }

    pub fn cancel_all(&self) {
        for job in self.controls.lock().expect("task controls").values() {
            let _ = job.cancel.send(true);
        }
    }

    pub fn start(
        self: &Arc<Self>,
        running: &mut JoinSet<()>,
        task: TaskRecord,
        delegated: Option<String>,
    ) {
        let id = task.task_id.clone();
        let (cancel, cancel_rx) = watch::channel(false);
        let (interrupt, interrupt_rx) = watch::channel(false);
        // Register synchronously: the next buffered frame can already cancel us.
        {
            let mut controls = self.controls.lock().expect("task controls");
            if controls.contains_key(&id) {
                return;
            }
            controls.insert(
                id.clone(),
                Controls {
                    cancel,
                    interrupt,
                    explicit_cancel: false,
                    created_at_ms: task.created_at_ms,
                    attempt: task.attempt(),
                    resident_handle: task
                        .session
                        .as_ref()
                        .filter(|s| s.mode == AgentSessionMode::HerdrInteractive)
                        .and_then(|s| s.session_id.clone()),
                },
            );
        }
        {
            let mut screens = self.screens.lock().expect("terminal screens");
            screens.buffers.remove(&id);
            screens.order.retain(|k| k != &id);
        }
        let prior = self.active.fetch_add(1, Ordering::Relaxed);
        let over_limit =
            evaluator_policy(&self.cfg.profile).is_some_and(|(slots, _)| prior >= slots);
        if over_limit {
            self.controls.lock().expect("task controls")[&id]
                .cancel
                .send_replace(true);
        }
        let jobs = self.clone();
        let attempt = task.attempt();
        running.spawn(async move {
            if jobs
                .frames
                .send(NodeToHubFrame::TaskStateUpdate {
                    task_id: id.clone(),
                    attempt: Some(attempt),
                    state: TaskState::Running,
                    exit_code: None,
                    summary: Some(format!("Started on node '{}'", jobs.cfg.node_id)),
                    session_id: None,
                    ts_ms: now_ms(),
                })
                .await
                .is_err()
            {
                jobs.controls.lock().expect("task controls").remove(&id);
                jobs.active.fetch_sub(1, Ordering::Relaxed);
                return;
            }
            let (logs, reader) = outbound::logs();
            let (result, ()) = tokio::join!(
                jobs.execute(&task, delegated.as_deref(), cancel_rx, interrupt_rx, logs),
                reader.forward(&jobs.frames, &id, attempt, |entries| jobs
                    .record(&id, entries)),
            );
            let cancelled = jobs
                .controls
                .lock()
                .expect("task controls")
                .remove(&id)
                .expect("registered task")
                .explicit_cancel;
            jobs.active.fetch_sub(1, Ordering::Relaxed);
            // A cancellation can arrive after the process exits, while its
            // owner is still writing the receipt or flushing the final batch.
            if cancelled && task.req.is_resident() {
                #[cfg(windows)]
                if let Some(pool) = &jobs.residents {
                    pool.close_active(&task);
                }
            } else if cancelled
                && result.is_ok()
                && matches!(task.req.payload, TaskPayload::AgentDispatch { .. })
            {
                if let Err(e) = orch_drivers::cleanup_cancelled_workspace(
                    &jobs.cfg.scratch_dir,
                    &jobs.cfg.hub_http_url,
                    &id,
                    task.created_at_ms,
                    attempt,
                    &jobs.cfg.node_id,
                )
                .await
                {
                    eprintln!("retained workspace cleanup failed for {id}: {e:#}");
                }
            }
            let (state, exit_code, summary, session_id) = match result {
                Ok(outcome) => {
                    let state = match outcome.kind {
                        ExecutionOutcomeKind::Completed if outcome.exit_code == 0 => {
                            TaskState::Succeeded
                        }
                        ExecutionOutcomeKind::AwaitingInput => TaskState::AwaitingInput,
                        ExecutionOutcomeKind::Cancelled => TaskState::Cancelled,
                        ExecutionOutcomeKind::Completed | ExecutionOutcomeKind::TimedOut => {
                            TaskState::Failed
                        }
                    };
                    (
                        state,
                        (state != TaskState::AwaitingInput).then_some(outcome.exit_code),
                        outcome.summary,
                        outcome.session_id,
                    )
                }
                Err(e) => (
                    TaskState::Failed,
                    Some(-1),
                    format!("Execution error: {e:#}"),
                    None,
                ),
            };
            let _ = jobs
                .frames
                .send(NodeToHubFrame::TaskStateUpdate {
                    task_id: id,
                    attempt: Some(attempt),
                    state,
                    exit_code,
                    summary: Some(summary),
                    session_id,
                    ts_ms: now_ms(),
                })
                .await;
        });
    }

    async fn execute(
        &self,
        task: &TaskRecord,
        delegated: Option<&str>,
        mut cancel: watch::Receiver<bool>,
        interrupt: watch::Receiver<bool>,
        logs: outbound::Logs,
    ) -> Result<ExecutionOutcome> {
        anyhow::ensure!(!*cancel.borrow(), "task cancelled or capacity exceeded");
        if self.relay.is_some()
            || self.cfg.node_id.starts_with("orch-loom-")
            || evaluator_policy(&self.cfg.profile).is_some()
        {
            anyhow::ensure!(
                restricted_build_matches(&self.cfg.profile, &task.req)
                    && task.state == TaskState::Dispatched
                    && task.assigned_node_id.as_ref() == Some(&self.cfg.node_id)
                    && task.retry_count == 0
                    && valid_task_id(&task.task_id)
                    && matches!(task.sync_plan, Some(SyncPlan::LocalClosedLoop { .. }))
                    && (task.req.is_resident() && self.relay.is_none()) == delegated.is_some()
                    && task.granted_leases.is_empty(),
                "dispatch outside approved Loom scope"
            );
            if let Some(relay) = &self.relay {
                relay.authorize(&self.cfg, task)?;
            }
        }
        if let Some(SyncPlan::LocalClosedLoop { workspace_path }) = &task.sync_plan {
            discovery::check_workspace_binding(
                &self.cfg.profile.workspaces,
                task.req.project_id.as_deref(),
                workspace_path,
            )?;
        }
        if task.req.is_resident() {
            #[cfg(windows)]
            if let Some(pool) = &self.residents {
                return pool
                    .turn(
                        task,
                        &self.cfg.profile,
                        DelegatedMcpContext {
                            hub_http_url: &self.cfg.hub_http_url,
                            delegated_mcp_token: delegated,
                            interrupt_rx: Some(interrupt),
                        },
                        cancel,
                        logs,
                    )
                    .await;
            }
            anyhow::bail!("Herdr is not enabled on this worker");
        }
        if matches!(task.req.payload, TaskPayload::AgentDispatch { .. }) {
            anyhow::ensure!(
                task.session
                    .as_ref()
                    .is_some_and(|s| s.mode == AgentSessionMode::HeadlessResume
                        && s.node_id == self.cfg.node_id),
                "missing or mismatched headless session owner"
            );
        } else {
            anyhow::ensure!(
                task.session.is_none(),
                "unexpected session for non-agent payload"
            );
        }
        let cancelled = || ExecutionOutcome {
            kind: ExecutionOutcomeKind::Cancelled,
            exit_code: -1,
            summary: "Cancelled before payload execution".into(),
            session_id: None,
        };
        let Some(mut workspace) = prepare_workspace_cancellable(
            task,
            &self.cfg.hub_http_url,
            &self.cfg.scratch_dir,
            &logs,
            &mut cancel,
        )
        .await?
        else {
            return Ok(cancelled());
        };
        let output = orch_drivers::loom_output::Output::prepare(task, workspace.path())?;
        let mut result = if *cancel.borrow() {
            Ok(cancelled())
        } else {
            execute_task_payload(
                task,
                workspace.path(),
                &self.cfg.generic_apps,
                DelegatedMcpContext {
                    hub_http_url: &self.cfg.hub_http_url,
                    delegated_mcp_token: delegated,
                    interrupt_rx: Some(interrupt),
                },
                cancel.clone(),
                logs.clone(),
            )
            .await
        };
        if let (Some(output), Ok(outcome)) = (output, &mut result) {
            if outcome.kind == ExecutionOutcomeKind::Completed && outcome.exit_code == 0 {
                let upload = async {
                    if let Some(relay) = &self.relay {
                        relay.upload(output, task, &self.cfg.node_id).await
                    } else {
                        output
                            .upload(
                                task,
                                &self.cfg.hub_http_url,
                                &self.cfg.node_id,
                                &self.cfg.node_token,
                            )
                            .await
                    }
                };
                result = tokio::select! {
                    _ = cancel.wait_for(|v| *v) => Ok(cancelled()),
                    receipt = tokio::time::timeout(Duration::from_secs(if task.req.wants_loom_bundle() {300} else {90}), upload) => match receipt {
                        Ok(Ok(hash)) => {outcome.summary.push_str(&format!("; SHA-256 {hash}"));result},
                        _ => Err(anyhow::anyhow!("compiler succeeded but artifact return failed; do not replay automatically")),
                    }
                };
            }
        }
        if matches!(task.req.payload, TaskPayload::AgentDispatch { .. }) {
            let completed = result
                .as_ref()
                .is_ok_and(|o| o.kind == ExecutionOutcomeKind::Completed);
            // Even a failed first attempt or a disconnected worker may have
            // saved edits. Only an explicit cancellation authorizes removal.
            let explicit_cancel = result
                .as_ref()
                .is_ok_and(|o| o.kind == ExecutionOutcomeKind::Cancelled)
                && self
                    .controls
                    .lock()
                    .expect("task controls")
                    .get(&task.task_id)
                    .expect("registered task")
                    .explicit_cancel;
            if !explicit_cancel {
                if let Err(e) = workspace.retain(task, &self.cfg.hub_http_url, completed) {
                    // The payload already ran. Do not retry its external effects
                    // just because we could not persist a continuation receipt.
                    let warning =
                        format!("Workspace retained but automatic resume unavailable: {e:#}");
                    eprintln!("{warning}");
                    logs.emit((EventStreamKind::System, warning.clone()));
                    if let Ok(outcome) = &mut result {
                        outcome.summary.push_str(&format!("; {warning}"));
                    }
                }
            }
        }
        if let Err(e) = workspace.cleanup().await {
            let message = format!("Workspace cleanup failed: {e:#}");
            eprintln!("{message}");
            logs.emit((EventStreamKind::System, message));
        }
        result
    }

    pub fn screen(&self, id: &str, lines: usize) -> Option<String> {
        let screens = self.screens.lock().expect("terminal screens");
        let ring = &screens.buffers.get(id)?.lines;
        let skip = ring.len().saturating_sub(lines);
        let count = ring.len() - skip;
        if count == 0 {
            return None;
        }
        let cap = ring.iter().skip(skip).map(String::len).sum::<usize>() + count.saturating_sub(1);
        if cap == 0 {
            return None;
        }
        let mut text = String::with_capacity(cap);
        for (idx, line) in ring.iter().skip(skip).enumerate() {
            if idx > 0 {
                text.push('\n');
            }
            text.push_str(line);
        }
        (!text.is_empty()).then_some(text)
    }

    fn record(&self, id: &str, entries: &[LogBatchEntry]) {
        let needs_eviction = {
            let screens = self.screens.lock().expect("terminal screens");
            !screens.buffers.contains_key(id) && screens.buffers.len() >= 64
        };
        let active_ids = if needs_eviction {
            self.controls
                .lock()
                .expect("task controls")
                .keys()
                .cloned()
                .collect::<std::collections::HashSet<_>>()
        } else {
            std::collections::HashSet::new()
        };
        let mut screens = self.screens.lock().expect("terminal screens");
        if !screens.buffers.contains_key(id) {
            if screens.buffers.len() >= 64 {
                let idx = screens
                    .order
                    .iter()
                    .position(|k| !active_ids.contains(k))
                    .unwrap_or(0);
                if let Some(evict) = screens.order.remove(idx) {
                    screens.buffers.remove(&evict);
                }
            }
            let key = id.to_owned();
            screens.order.push_back(key.clone());
            screens.buffers.insert(key, ScreenRing::default());
        }
        let ring = screens.buffers.get_mut(id).expect("inserted screen ring");
        for entry in entries {
            if ring.lines.len() >= 200 {
                if let Some(old) = ring.lines.pop_front() {
                    ring.used_bytes -= old.len() + 1;
                }
            }
            ring.used_bytes += entry.message.len() + 1;
            ring.lines.push_back(entry.message.clone());
        }
        while ring.used_bytes > 32 * 1024 + 1 {
            let old = ring.lines.pop_front().expect("nonempty screen");
            ring.used_bytes -= old.len() + 1;
        }
    }
}
