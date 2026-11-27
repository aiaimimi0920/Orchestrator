use orch_protocol::*;
use orch_vault::EncryptedAccountRecord;

pub trait EntropyClock {
    fn now_ms(&self) -> u64;
    fn fill_entropy(&self, dest: &mut [u8]);

    fn random_hex(&self, bytes: usize) -> String {
        let mut buf = vec![0u8; bytes];
        self.fill_entropy(&mut buf);
        hex::encode(buf)
    }
}

pub trait NodeSignalSink {
    fn is_node_connected(&self, node_id: &str) -> bool;
    fn send_to_node(&self, node_id: &str, frame: &HubToNodeFrame) -> bool;
}

pub trait HubStorage {
    fn insert_pairing_code(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> Result<(), String>;
    fn consume_pairing_code(&self, code: &str) -> Result<Option<u64>, String>;

    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> Result<Option<(String, NodeProfile)>, String>;
    fn upsert_node(
        &self,
        node_id: &str,
        token_sha256_if_new_or_rotated: Option<&str>,
        profile: &NodeProfile,
        updated_at_ms: u64,
    ) -> Result<(), String>;
    fn delete_node(&self, node_id: &str) -> Result<bool, String>;
    fn list_nodes(&self, online_only: bool) -> Result<Vec<NodeProfile>, String>;

    fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String>;
    fn task_assigned_to(&self, task_id: &str, node_id: &str) -> Result<bool, String> {
        Ok(self
            .get_task(task_id)?
            .is_some_and(|r| r.assigned_node_id.as_deref() == Some(node_id)))
    }
    /// Fast covering-index state lookup avoiding `record_json` deserialization during DAG fan-in checks.
    fn get_task_state(&self, task_id: &str) -> Result<Option<TaskState>, String> {
        Ok(self.get_task(task_id)?.map(|t| t.state))
    }
    fn upsert_task(&self, record: &TaskRecord) -> Result<(), String>;
    fn insert_task_dependencies(
        &self,
        downstream_task_id: &str,
        upstream_ids: &[String],
    ) -> Result<(), String>;
    fn list_blocked_dependents_of(&self, upstream_task_id: &str)
        -> Result<Vec<TaskRecord>, String>;
    /// `None` selects only unassigned tasks, before applying the FIFO limit.
    fn list_tasks_by_state_and_node(
        &self,
        states: &[TaskState],
        assigned_node_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<TaskRecord>, String>;
    fn list_recent_tasks(&self, limit: usize) -> Result<Vec<TaskRecord>, String>;

    fn append_events_batch(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> Result<(), String>;
    fn get_events(&self, task_id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, String>;

    fn get_account(&self, account_id: &str) -> Result<Option<EncryptedAccountRecord>, String>;
    fn upsert_account(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
    ) -> Result<(), String>;
    fn delete_account(&self, account_id: &str) -> Result<bool, String>;
    fn list_accounts(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> Result<Vec<EncryptedAccountRecord>, String>;
    fn record_lease_audit(
        &self,
        grant: &ShortLivedLeaseGrant,
        task_id: Option<&str>,
        created_at_ms: u64,
    ) -> Result<(), String>;

    /// Opportunistic garbage collection of expired one-time pairing codes and aged lease audit rows.
    fn prune_expired(&self, now_ms: u64, audit_cutoff_ms: u64) -> Result<(), String>;
}
