use super::*;
use orch_mcp::McpBackend;
use orch_protocol::*;
use orch_vault::EncryptedAccountRecord;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};

mod chain;
mod loom_builds;
mod looms;
mod scheduling;
mod sessions;
mod settings;
mod staging;
mod workflows;

struct DeterministicClock(Cell<u64>);
impl EntropyClock for DeterministicClock {
    fn now_ms(&self) -> u64 {
        let v = self.0.get() + 1;
        self.0.set(v);
        v
    }
    fn fill_entropy(&self, dest: &mut [u8]) {
        let n = self.now_ms();
        for (i, b) in dest.iter_mut().enumerate() {
            *b = ((n as usize).wrapping_mul(31).wrapping_add(i * 17) & 0xFF) as u8;
        }
    }
}

struct NoopSignals;
impl NodeSignalSink for NoopSignals {
    fn is_node_connected(&self, _node_id: &str) -> bool {
        true
    }
    fn send_to_node(&self, _node_id: &str, _frame: HubToNodeFrame) -> bool {
        true
    }
}

#[derive(Default)]
struct IndexedMemInner {
    nodes: BTreeMap<String, (String, NodeProfile)>,
    pairing_codes: HashMap<String, u64>,
    looms: Vec<LoomDomainEntry>,
    builds: Option<rusqlite::Connection>,
    tasks: BTreeMap<String, TaskRecord>,
    deps_inverted: HashMap<String, Vec<String>>,
    events: HashMap<String, Vec<TaskEvent>>,
    accounts: BTreeMap<String, EncryptedAccountRecord>,
    clients: BTreeMap<String, McpClient>,
    submissions: BTreeMap<String, submission::Binding>,
    workflows: BTreeMap<String, workflow_submission::Binding>,
    settings: WorkspaceSettings,
}

#[derive(Default)]
struct IndexedMemStore(RefCell<IndexedMemInner>);

impl IndexedMemInner {
    fn reservations(&self, mut p: NodeProfile) -> NodeProfile {
        p.metrics.active_tasks = self
            .tasks
            .values()
            .filter(|task| {
                task.assigned_node_id.as_ref() == Some(&p.node_id)
                    && matches!(task.state, TaskState::Dispatched | TaskState::Running)
            })
            .count() as u32;
        p
    }
}

impl mcp_clients::Registry for IndexedMemStore {
    fn register_client(&self, client: &McpClient, now: u64) -> Result<bool, String> {
        let mut st = self.0.borrow_mut();
        st.clients.retain(|_, c| c.expires_at_ms > now);
        if st.clients.len() >= 128 {
            return Ok(false);
        }
        if st.clients.contains_key(&client.token_id) {
            return Err("duplicate client".into());
        }
        st.clients.insert(client.token_id.clone(), client.clone());
        Ok(true)
    }
    fn client_active(&self, client: &McpClient) -> Result<bool, String> {
        Ok(self.0.borrow().clients.get(&client.token_id) == Some(client))
    }
    fn clients(&self, now: u64) -> Result<Vec<McpClient>, String> {
        Ok(self
            .0
            .borrow()
            .clients
            .values()
            .filter(|c| c.expires_at_ms > now)
            .cloned()
            .collect())
    }
    fn revoke_client(&self, id: &str) -> Result<bool, String> {
        Ok(self.0.borrow_mut().clients.remove(id).is_some())
    }
}

impl submission::Store for IndexedMemStore {
    fn submission(&self, key: &str) -> Result<Option<submission::Binding>, String> {
        Ok(self.0.borrow().submissions.get(key).cloned())
    }
    fn accept(&self, key: &str, digest: &str, task: &TaskRecord) -> Result<(), String> {
        let mut st = self.0.borrow_mut();
        if st.submissions.contains_key(key) || st.tasks.contains_key(&task.task_id) {
            return Err("duplicate admission".into());
        }
        st.submissions.insert(
            key.into(),
            submission::Binding {
                request_digest: digest.into(),
                task_id: task.task_id.clone(),
            },
        );
        st.tasks.insert(task.task_id.clone(), task.clone());
        for id in &task.req.depends_on {
            let children = st.deps_inverted.entry(id.clone()).or_default();
            if !children.contains(&task.task_id) {
                children.push(task.task_id.clone());
            }
        }
        Ok(())
    }
}

impl workflow_submission::Store for IndexedMemStore {
    fn workflow_binding(&self, key: &str) -> Result<Option<workflow_submission::Binding>, String> {
        Ok(self.0.borrow().workflows.get(key).cloned())
    }
    fn accept_workflow(&self, batch: workflow_submission::Batch) -> Result<(), String> {
        let tasks: Vec<TaskRecord> = serde_json::from_str(&batch.records).unwrap();
        let edges: Vec<(String, String)> = serde_json::from_str(&batch.edges).unwrap();
        let mut st = self.0.borrow_mut();
        if st.workflows.contains_key(&batch.key)
            || tasks.iter().any(|t| st.tasks.contains_key(&t.task_id))
        {
            return Err("duplicate admission".into());
        }
        if !batch.key.is_empty() {
            st.workflows.insert(batch.key, batch.binding);
        }
        for task in tasks {
            st.tasks.insert(task.task_id.clone(), task);
        }
        for (up, down) in edges {
            st.deps_inverted.entry(up).or_default().push(down);
        }
        Ok(())
    }
}

impl HubStorage for IndexedMemStore {
    fn build_store(&self) -> Option<&dyn builds::Store> {
        self.0
            .borrow()
            .builds
            .as_ref()
            .map(|_| self as &dyn builds::Store)
    }
    fn insert_pairing_code(&self, code: &str, _: &str, expires: u64) -> Result<(), String> {
        self.0
            .borrow_mut()
            .pairing_codes
            .insert(code.into(), expires);
        Ok(())
    }
    fn consume_pairing_code(&self, code: &str) -> Result<Option<u64>, String> {
        Ok(self.0.borrow_mut().pairing_codes.remove(code))
    }
    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> Result<Option<(String, NodeProfile)>, String> {
        let st = self.0.borrow();
        Ok(st
            .nodes
            .get(node_id)
            .cloned()
            .map(|(h, p)| (h, st.reservations(p))))
    }
    fn upsert_node(
        &self,
        node_id: &str,
        tok: Option<&str>,
        profile: &NodeProfile,
        _: u64,
    ) -> Result<(), String> {
        let mut st = self.0.borrow_mut();
        let h = tok
            .map(str::to_string)
            .or_else(|| st.nodes.get(node_id).map(|x| x.0.clone()))
            .unwrap_or_default();
        st.nodes.insert(node_id.to_string(), (h, profile.clone()));
        Ok(())
    }
    fn delete_node(&self, node_id: &str) -> Result<bool, String> {
        Ok(self.0.borrow_mut().nodes.remove(node_id).is_some())
    }
    fn list_nodes(&self, online_only: bool) -> Result<Vec<NodeProfile>, String> {
        let st = self.0.borrow();
        Ok(st
            .nodes
            .values()
            .filter(|(_, p)| !online_only || p.online)
            .map(|(_, p)| st.reservations(p.clone()))
            .collect())
    }
    fn list_loom_domains(&self) -> Result<Vec<LoomDomainEntry>, String> {
        Ok(self.0.borrow().looms.clone())
    }
    fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String> {
        Ok(self.0.borrow().tasks.get(task_id).cloned())
    }
    fn get_task_state(&self, task_id: &str) -> Result<Option<TaskState>, String> {
        Ok(self.0.borrow().tasks.get(task_id).map(|t| t.state))
    }
    fn upsert_task(&self, record: &TaskRecord) -> Result<(), String> {
        self.0
            .borrow_mut()
            .tasks
            .insert(record.task_id.clone(), record.clone());
        Ok(())
    }
    fn insert_task_dependencies(
        &self,
        downstream_task_id: &str,
        upstream_ids: &[String],
    ) -> Result<(), String> {
        let mut st = self.0.borrow_mut();
        for up in upstream_ids {
            st.deps_inverted
                .entry(up.clone())
                .or_default()
                .push(downstream_task_id.to_string());
        }
        Ok(())
    }
    fn list_blocked_dependents_of(
        &self,
        upstream_task_id: &str,
    ) -> Result<Vec<TaskRecord>, String> {
        let st = self.0.borrow();
        let Some(ids) = st.deps_inverted.get(upstream_task_id) else {
            return Ok(vec![]);
        };
        Ok(ids
            .iter()
            .filter_map(|id| st.tasks.get(id))
            .filter(|t| t.state == TaskState::BlockedByDependencies)
            .cloned()
            .collect())
    }
    fn task_tree_ids(&self, root: &str) -> Result<Vec<String>, String> {
        let st = self.0.borrow();
        let mut ids = vec![root.to_string()];
        let mut idx = 0;
        while idx < ids.len() {
            for task in st.tasks.values() {
                if task.req.parent_task_id.as_deref() == Some(&ids[idx])
                    && !ids.contains(&task.task_id)
                {
                    ids.push(task.task_id.clone());
                }
            }
            idx += 1;
        }
        Ok(ids)
    }
    fn commit_cancellation(&self, root: &str, now: u64, expected: usize) -> Result<(), String> {
        let ids = self.task_tree_ids(root)?;
        let mut st = self.0.borrow_mut();
        let pending: Vec<_> = ids
            .into_iter()
            .filter(|id| !st.tasks[id].state.is_terminal())
            .collect();
        if pending.len() != expected {
            return Err("incomplete cancellation".into());
        }
        for id in pending {
            let task = st.tasks.get_mut(&id).unwrap();
            if let Some(session) = &mut task.session {
                session.pending_question = None;
            }
            if id != root {
                task.summary = Some(format!("Cancelled: parent task '{root}' was cancelled"));
            } else if task.state == TaskState::AwaitingInput {
                task.summary = Some("Cancelled while awaiting operator input".into());
            }
            task.state = TaskState::Cancelled;
            task.updated_at_ms = now;
        }
        Ok(())
    }
    fn list_task_page(
        &self,
        state: TaskState,
        node_id: Option<&str>,
        after: Option<(u64, &str)>,
        limit: usize,
    ) -> Result<Vec<TaskRecord>, String> {
        let mut v: Vec<TaskRecord> = self
            .0
            .borrow()
            .tasks
            .values()
            .filter(|t| t.state == state && t.assigned_node_id.as_deref() == node_id)
            .filter(|t| after.is_none_or(|key| (t.created_at_ms, t.task_id.as_str()) > key))
            .cloned()
            .collect();
        v.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
        v.truncate(limit);
        Ok(v)
    }
    fn list_recent_tasks(&self, limit: usize) -> Result<Vec<TaskRecord>, String> {
        Ok(self
            .0
            .borrow()
            .tasks
            .values()
            .rev()
            .take(limit)
            .cloned()
            .collect())
    }
    fn append_events_batch(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        _: usize,
    ) -> Result<(), String> {
        let mut st = self.0.borrow_mut();
        let list = st.events.entry(task_id.to_string()).or_default();
        for e in entries {
            let seq = (list.len() + 1) as u64;
            list.push(TaskEvent {
                seq,
                task_id: task_id.to_string(),
                timestamp_ms: e.ts_ms,
                stream: e.stream,
                message: e.message.clone(),
            });
        }
        Ok(())
    }
    fn get_events(&self, task_id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, String> {
        Ok(self
            .0
            .borrow()
            .events
            .get(task_id)
            .map(|v| v.iter().filter(|e| e.seq > after_seq).cloned().collect())
            .unwrap_or_default())
    }
    fn get_account(&self, id: &str) -> Result<Option<EncryptedAccountRecord>, String> {
        Ok(self.0.borrow().accounts.get(id).cloned())
    }
    fn write_account(
        &self,
        acc: &EncryptedAccountRecord,
        _: u64,
        create_only: bool,
    ) -> Result<bool, String> {
        let mut db = self.0.borrow_mut();
        if create_only && db.accounts.contains_key(&acc.account_id) {
            return Ok(false);
        }
        db.accounts.insert(acc.account_id.clone(), acc.clone());
        Ok(true)
    }
    fn delete_account(&self, id: &str, key: Option<&str>) -> Result<bool, String> {
        let mut db = self.0.borrow_mut();
        if key.is_some_and(|k| db.accounts.get(id).is_none_or(|r| r.wrapped_dek_b64 != k)) {
            return Ok(false);
        }
        Ok(db.accounts.remove(id).is_some())
    }
    fn list_accounts(
        &self,
        provider: Option<&AccountProvider>,
    ) -> Result<Vec<EncryptedAccountRecord>, String> {
        Ok(self
            .0
            .borrow()
            .accounts
            .values()
            .filter(|a| provider.is_none_or(|p| p == &a.provider))
            .cloned()
            .collect())
    }
    fn compare_account_change(
        &self,
        change: account_change::AccountChange<'_>,
    ) -> Result<bool, String> {
        let Some(current) = self.get_account(&change.original.account_id)? else {
            return Ok(false);
        };
        if change
            .checked_replacement(&serde_json::to_string(&current).unwrap())?
            .is_none()
        {
            return Ok(false);
        }
        self.write_account(&change.replacement, change.now, false)
    }
    fn get_workspace_settings(&self) -> Result<WorkspaceSettings, String> {
        Ok(self.0.borrow().settings.clone())
    }
    fn set_workspace_settings(&self, settings: &WorkspaceSettings, _: u64) -> Result<(), String> {
        self.0.borrow_mut().settings = settings.clone();
        Ok(())
    }
}
