use super::*;
use orch_mcp::McpBackend;
use orch_protocol::*;
use orch_vault::EncryptedAccountRecord;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};

mod chain;
mod scheduling;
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
    fn send_to_node(&self, _node_id: &str, _frame: &HubToNodeFrame) -> bool {
        true
    }
}

#[derive(Default)]
struct IndexedMemInner {
    nodes: BTreeMap<String, (String, NodeProfile)>,
    tasks: BTreeMap<String, TaskRecord>,
    deps_inverted: HashMap<String, Vec<String>>,
    events: HashMap<String, Vec<TaskEvent>>,
    accounts: BTreeMap<String, EncryptedAccountRecord>,
}

#[derive(Default)]
struct IndexedMemStore(RefCell<IndexedMemInner>);

impl HubStorage for IndexedMemStore {
    fn insert_pairing_code(&self, _: &str, _: &str, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn consume_pairing_code(&self, _: &str) -> Result<Option<u64>, String> {
        Ok(Some(u64::MAX))
    }
    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> Result<Option<(String, NodeProfile)>, String> {
        Ok(self.0.borrow().nodes.get(node_id).cloned())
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
        Ok(self
            .0
            .borrow()
            .nodes
            .values()
            .filter(|(_, p)| !online_only || p.online)
            .map(|(_, p)| p.clone())
            .collect())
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
    fn list_tasks_by_state_and_node(
        &self,
        states: &[TaskState],
        node_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<TaskRecord>, String> {
        let mut v: Vec<TaskRecord> = self
            .0
            .borrow()
            .tasks
            .values()
            .filter(|t| states.contains(&t.state) && t.assigned_node_id.as_deref() == node_id)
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
    fn upsert_account(&self, acc: &EncryptedAccountRecord, _: u64) -> Result<(), String> {
        self.0
            .borrow_mut()
            .accounts
            .insert(acc.account_id.clone(), acc.clone());
        Ok(())
    }
    fn delete_account(&self, id: &str) -> Result<bool, String> {
        Ok(self.0.borrow_mut().accounts.remove(id).is_some())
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
    fn record_lease_audit(
        &self,
        _: &ShortLivedLeaseGrant,
        _: Option<&str>,
        _: u64,
    ) -> Result<(), String> {
        Ok(())
    }
    fn prune_expired(&self, _: u64, _: u64) -> Result<(), String> {
        Ok(())
    }
}
