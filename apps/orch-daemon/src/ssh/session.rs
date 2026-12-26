use super::*;
use orch_engine::NodeSignalSink;
use std::sync::Weak;
use tokio::sync::oneshot;

const INTERVAL: Duration = Duration::from_secs(30);

struct Worker {
    engine: Weak<NativeHubEngine>,
    registry: WsHubRegistry,
    target: Arc<Target>,
    marker: String,
    profile: NodeProfile,
}

pub(super) fn start(
    engine: &Arc<NativeHubEngine>,
    registry: &WsHubRegistry,
    target: Arc<Target>,
    marker: String,
    profile: NodeProfile,
    fresh: bool,
) {
    let worker = Worker {
        engine: Arc::downgrade(engine),
        registry: registry.clone(),
        target,
        marker,
        profile,
    };
    tokio::spawn(worker.monitor(fresh));
}

struct Session {
    tx: mpsc::Sender<HubToNodeFrame>,
    rx: mpsc::Receiver<HubToNodeFrame>,
    revoked: oneshot::Receiver<bool>,
}

impl Worker {
    fn paired(&self, engine: &NativeHubEngine) -> Result<bool, String> {
        Ok(engine
            .storage
            .get_node_auth_raw(&self.profile.node_id)?
            .is_some_and(|(token, _)| token == self.marker))
    }

    async fn monitor(mut self, mut fresh: bool) {
        loop {
            let Some(engine) = self.engine.upgrade() else {
                return;
            };
            match self.paired(&engine) {
                Ok(false) => return,
                Err(_) => {
                    eprintln!("SSH pairing lookup unavailable");
                    drop(engine);
                    tokio::time::sleep(INTERVAL).await;
                    continue;
                }
                Ok(true) => {}
            }
            drop(engine);
            if !fresh {
                match transport::probe(&self.target).await {
                    Ok(metrics) => self.profile.metrics = metrics,
                    Err(_) => {
                        tokio::time::sleep(INTERVAL).await;
                        continue;
                    }
                }
            }
            fresh = false;
            if let Err(e) = self.connect().await {
                eprintln!("SSH session: {e}");
            }
            tokio::time::sleep(INTERVAL).await;
        }
    }

    async fn connect(&self) -> Result<(), String> {
        let id = &self.profile.node_id;
        let (tx, rx) = mpsc::channel(32);
        let (revoke, revoked) = oneshot::channel();
        {
            let _lock = self.registry.mutation();
            let Some(engine) = self.engine.upgrade() else {
                return Ok(());
            };
            if !self.paired(&engine)? || self.registry.is_node_connected(id) {
                return Ok(());
            }
            engine.mark_node_connected(self.profile.clone())?;
            self.registry.insert(id.clone(), tx.clone(), revoke);
            if let Err(e) = engine.flush_queued_tasks_for_node(id) {
                self.registry.remove(id);
                engine.handle_node_disconnect(id)?;
                return Err(e);
            }
        }
        let mut session = Session { tx, rx, revoked };
        let result = self.listen(&mut session).await;
        let _lock = self.registry.mutation();
        if self.registry.owns(id, &session.tx) {
            self.registry.remove(id);
            if let Some(engine) = self.engine.upgrade() {
                engine.handle_node_disconnect(id)?;
            }
        }
        result
    }

    fn mutate(
        &self,
        s: &Session,
        f: impl FnOnce(&NativeHubEngine) -> Result<(), String>,
    ) -> Result<(), String> {
        let _lock = self.registry.mutation();
        if !self.registry.owns(&self.profile.node_id, &s.tx) {
            return Err("revoked".into());
        }
        let engine = self.engine.upgrade().ok_or("Hub closed")?;
        f(&engine)
    }

    async fn listen(&self, s: &mut Session) -> Result<(), String> {
        let id = &self.profile.node_id;
        let mut metrics = self.profile.metrics.clone();
        loop {
            tokio::select! {
                biased;
                _=&mut s.revoked=>return Ok(()),
                frame=s.rx.recv()=>match frame {
                    None=>return Ok(()),
                    Some(HubToNodeFrame::DispatchTask{task,..})=>self.execute(s,&task,&metrics).await?,
                    _=>continue,
                },
                result=async {tokio::time::sleep(INTERVAL).await;transport::probe(&self.target).await}=>{
                    metrics=result.map_err(|_|"SSH heartbeat failed")?;
                    self.mutate(s,|engine|{
                        engine.update_heartbeat(id,metrics.clone(),vec![],now_ms())?;
                        engine.flush_queued_tasks_for_node(id)
                    })?;
                }
            }
        }
    }

    async fn execute(
        &self,
        s: &mut Session,
        task: &TaskRecord,
        metrics: &NodeMetrics,
    ) -> Result<(), String> {
        let id = &self.profile.node_id;
        if !orch_router::ssh_request_matches(&self.profile, &task.req)
            || !task.granted_leases.is_empty()
            || !matches!(&task.sync_plan,Some(SyncPlan::LocalClosedLoop{workspace_path}) if workspace_path==&self.target.directory)
        {
            return Err("unexpected SSH dispatch".into());
        }
        let mut active = false;
        self.mutate(s, |engine| {
            let Some(current) = engine.storage.get_task(&task.task_id)? else {
                return Ok(());
            };
            if current.state != TaskState::Dispatched
                || current.assigned_node_id.as_ref() != Some(id)
                || current.created_at_ms != task.created_at_ms
                || current.attempt() != task.attempt()
            {
                return Ok(());
            }
            active = true;
            engine.update_heartbeat(id, metrics.clone(), vec![], now_ms())?;
            update(
                engine,
                id,
                task,
                TaskState::Running,
                None,
                "SSH command started",
            )
        })?;
        if !active {
            return Ok(());
        }
        let run = transport::run(&self.target, task);
        tokio::pin!(run);
        let mut ticker = tokio::time::interval(INTERVAL);
        ticker.tick().await;
        let outcome = loop {
            tokio::select! {
                biased;
                _=&mut s.revoked=>return Err("revoked during SSH command".into()),
                frame=s.rx.recv()=>match frame {
                    Some(HubToNodeFrame::CancelTask{task_id,attempt,created_at_ms,..})
                        if task_id==task.task_id && attempt==Some(task.attempt()) && created_at_ms==Some(task.created_at_ms)=>return Ok(()),
                    Some(HubToNodeFrame::DispatchTask{..})|None=>return Err("SSH session out of sync".into()),
                    _=>continue,
                },
                _=ticker.tick()=>self.mutate(s,|e|e.update_heartbeat(id,metrics.clone(),vec![],now_ms()))?,
                result=&mut run=>break result.map_err(|_|"SSH execution outcome unknown")?,
            }
        };
        self.mutate(s, |engine| {
            let mut entries = Vec::new();
            let mut text = outcome.output.as_str();
            while !text.is_empty() {
                let mut end = text.len().min(2048);
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                entries.push(LogBatchEntry {
                    stream: EventStreamKind::Stdout,
                    message: text[..end].into(),
                    ts_ms: now_ms(),
                });
                text = &text[end..];
            }
            if outcome.truncated {
                entries.push(LogBatchEntry {
                    stream: EventStreamKind::System,
                    message: "SSH output truncated".into(),
                    ts_ms: now_ms(),
                });
            }
            if !entries.is_empty() {
                engine.handle_node_frame(
                    id,
                    NodeToHubFrame::TaskLogBatch {
                        task_id: task.task_id.clone(),
                        attempt: Some(task.attempt()),
                        entries,
                    },
                )?;
            }
            let (state, msg) = match outcome.code {
                Some(0) => (TaskState::Succeeded, "SSH command completed"),
                Some(_) => (TaskState::Failed, "SSH command failed"),
                None => (TaskState::Failed, "SSH command timed out"),
            };
            update(engine, id, task, state, outcome.code, msg)
        })
    }
}

fn update(
    engine: &NativeHubEngine,
    id: &str,
    task: &TaskRecord,
    state: TaskState,
    exit_code: Option<i32>,
    msg: &str,
) -> Result<(), String> {
    engine.handle_node_frame(
        id,
        NodeToHubFrame::TaskStateUpdate {
            task_id: task.task_id.clone(),
            attempt: Some(task.attempt()),
            state,
            exit_code,
            summary: Some(msg.into()),
            session_id: None,
            ts_ms: now_ms(),
        },
    )
}
