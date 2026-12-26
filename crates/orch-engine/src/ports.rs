use orch_protocol::*;
use orch_vault::EncryptedAccountRecord;

pub trait EntropyClock {
    fn now_ms(&self) -> u64;
    fn fill_entropy(&self, dest: &mut [u8]);

    fn random_hex(&self, bytes: usize) -> String {
        if bytes <= 32 {
            let mut raw = [0u8; 32];
            let mut out = [0u8; 64];
            let slice = &mut raw[..bytes];
            self.fill_entropy(slice);
            hex::encode_to_slice(&*slice, &mut out[..bytes * 2]).expect("exact hex length");
            slice.fill(0);
            std::hint::black_box(&raw);
            return std::str::from_utf8(&out[..bytes * 2])
                .expect("ascii hex")
                .to_owned();
        }
        let mut buf = vec![0u8; bytes];
        self.fill_entropy(&mut buf);
        let encoded = hex::encode(&buf);
        buf.fill(0);
        std::hint::black_box(&buf);
        encoded
    }
}

pub trait NodeSignalSink {
    fn is_node_connected(&self, node_id: &str) -> bool;
    fn send_to_node(&self, node_id: &str, frame: HubToNodeFrame) -> bool;
}

pub trait HubStorage:
    crate::mcp_clients::Registry + crate::submission::Store + crate::workflow_submission::Store
{
    fn build_store(&self) -> Option<&dyn crate::builds::Store> {
        None
    }
    /// Diagnostics are not audit records or permission checks. Hosts must
    /// report failed diagnostics without exposing task details or secrets.
    fn diagnostic_failure(&self) {
        eprintln!("orch_task_diagnostic_write_failed");
    }
    fn insert_pairing_code(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> Result<(), String>;
    fn consume_pairing_code(&self, code: &str) -> Result<Option<u64>, String>;

    /// Both node reads must project active_tasks from the current Dispatched
    /// and Running task assignments, not a separately stored heartbeat count.
    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> Result<Option<(String, NodeProfile)>, String>;
    /// Raw node lookup without querying `tasks` when `active_tasks` is not needed
    /// (credential checks, heartbeats, and static capability validation).
    fn get_node_auth_raw(&self, node_id: &str) -> Result<Option<(String, NodeProfile)>, String> {
        self.get_node_with_token_hash(node_id)
    }
    fn upsert_node(
        &self,
        node_id: &str,
        token_sha256_if_new_or_rotated: Option<&str>,
        profile: &NodeProfile,
        updated_at_ms: u64,
    ) -> Result<(), String>;
    fn delete_node(&self, node_id: &str) -> Result<bool, String>;
    fn list_nodes(&self, online_only: bool) -> Result<Vec<NodeProfile>, String>;
    fn list_loom_domains(&self) -> Result<Vec<LoomDomainEntry>, String> {
        Ok(Vec::new())
    }
    fn get_workspace_settings(&self) -> Result<WorkspaceSettings, String> {
        Ok(WorkspaceSettings::default())
    }
    fn set_workspace_settings(
        &self,
        _settings: &WorkspaceSettings,
        _updated_at_ms: u64,
    ) -> Result<(), String> {
        Ok(())
    }

    fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String>;
    fn task_assigned_to(
        &self,
        task_id: &str,
        node_id: &str,
        attempt: Option<TaskAttempt>,
    ) -> Result<bool, String> {
        Ok(self.get_task(task_id)?.is_some_and(|r| {
            r.assigned_node_id.as_deref() == Some(node_id)
                && (attempt.is_some() || !r.req.is_resident())
                && attempt.is_none_or(|a| a == r.attempt())
        }))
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
    fn list_actionable_dependents_of(
        &self,
        upstream_task_id: &str,
        outcome: TaskState,
    ) -> Result<Vec<(TaskRecord, Option<String>)>, String> {
        let mut out = Vec::new();
        for cand in self.list_blocked_dependents_of(upstream_task_id)? {
            if matches!(outcome, TaskState::Failed | TaskState::Cancelled) {
                out.push((cand, Some(upstream_task_id.to_owned())));
                continue;
            }
            let mut failed = None;
            let mut waiting = false;
            for dep in &cand.req.depends_on {
                match self.get_task_state(dep)? {
                    Some(TaskState::Succeeded) => {}
                    Some(TaskState::Failed | TaskState::Cancelled) => {
                        if failed.is_none() {
                            failed = Some(dep.clone());
                        }
                    }
                    _ => waiting = true,
                }
            }
            if failed.is_some() || !waiting {
                out.push((cand, failed));
            }
        }
        Ok(out)
    }
    fn list_workflow_tasks(&self, workflow_id: &str) -> Result<Vec<TaskRecord>, String> {
        Ok(self
            .list_recent_tasks(usize::MAX)?
            .into_iter()
            .filter(|t| t.workflow_id.as_deref() == Some(workflow_id))
            .collect())
    }
    /// `None` selects only unassigned tasks. The exclusive cursor identifies
    /// the previous page's last task by creation time and immutable ID.
    fn list_task_page(
        &self,
        state: TaskState,
        assigned_node_id: Option<&str>,
        after: Option<(u64, &str)>,
        limit: usize,
    ) -> Result<Vec<TaskRecord>, String>;
    fn list_tasks_by_state_and_node(
        &self,
        states: &[TaskState],
        assigned_node_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<TaskRecord>, String> {
        let mut tasks = Vec::new();
        for &state in states {
            tasks.extend(self.list_task_page(state, assigned_node_id, None, limit)?);
        }
        Ok(tasks)
    }
    /// Include the root and all descendants, without display pagination.
    fn task_tree_ids(&self, root: &str) -> Result<Vec<String>, String>;
    /// Scalar projection for tree cancellation, avoiding full `record_json` loads in SQLite/WASM.
    fn task_tree_cancel_rows(
        &self,
        root: &str,
    ) -> Result<Vec<crate::task_queries::CancelTreeRow>, String> {
        let mut rows = Vec::new();
        for tid in self.task_tree_ids(root)? {
            let rec = self
                .get_task(&tid)?
                .filter(|t| t.task_id == tid)
                .ok_or("inconsistent cancellation record")?;
            let attempt = rec.attempt();
            rows.push(crate::task_queries::CancelTreeRow {
                task_id: rec.task_id,
                state: rec.state,
                assigned_node_id: rec.assigned_node_id,
                created_at_ms: rec.created_at_ms,
                turn_count: attempt.turn_count,
                retry_count: attempt.retry_count,
                session_id: rec.session.and_then(|s| s.session_id),
                parent_task_id: rec.req.parent_task_id,
                title: rec.req.title,
                summary: rec.summary,
            });
        }
        Ok(rows)
    }
    /// Cancel exactly the planned nonterminal rows as one durable change.
    /// The caller holds the scheduling guard until all signals are enqueued.
    fn commit_cancellation(&self, root: &str, now: u64, expected: usize) -> Result<(), String>;
    fn list_recent_tasks(&self, limit: usize) -> Result<Vec<TaskRecord>, String>;
    fn list_child_tasks(&self, parent_task_id: &str) -> Result<Vec<ChildTaskSummary>, String> {
        Ok(self
            .list_recent_tasks(200)?
            .into_iter()
            .filter(|t| t.req.parent_task_id.as_deref() == Some(parent_task_id))
            .rev()
            .map(|t| ChildTaskSummary {
                task_id: t.task_id,
                title: t.req.title,
                state: t.state,
                assigned_node_id: t.assigned_node_id,
                updated_at_ms: t.updated_at_ms,
            })
            .collect())
    }
    fn clear_task_failure_review(&self, _task_id: &str) -> Result<(), String> {
        Ok(())
    }
    fn task_review(&self, _id: &str, _change: Option<bool>) -> Result<Option<bool>, String> {
        Err("failure reviews not supported by this storage".into())
    }

    fn append_events_batch(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> Result<(), String>;
    fn get_events(&self, task_id: &str, after_seq: u64) -> Result<Vec<TaskEvent>, String>;
    /// Adapters backed by SQL push this limit into the indexed read.
    fn get_event_rows(
        &self,
        task_id: &str,
        after_seq: u64,
        rows: usize,
        tail: bool,
    ) -> Result<Vec<TaskEvent>, String> {
        let mut events = self.get_events(task_id, after_seq)?;
        if tail && events.len() > rows {
            events.drain(..events.len() - rows);
        } else {
            events.truncate(rows);
        }
        Ok(events)
    }

    fn get_account(&self, account_id: &str) -> Result<Option<EncryptedAccountRecord>, String>;
    /// A create-only collision must not replace a concurrent registration.
    fn write_account(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
        create_only: bool,
    ) -> Result<bool, String>;
    fn delete_account(
        &self,
        account_id: &str,
        expected_wrapped_key: Option<&str>,
    ) -> Result<bool, String>;
    fn list_accounts(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> Result<Vec<EncryptedAccountRecord>, String>;
    /// Compare with the selected record, mutate quota/cooldown and append any
    /// lease audit in one write. A stale selection must not resurrect an account.
    fn apply_account_change(
        &self,
        change: crate::account_change::AccountChange<'_>,
    ) -> Result<(), String> {
        if !self.compare_account_change(change)? {
            return Err("account changed; retry selection".into());
        }
        Ok(())
    }
    fn compare_account_change(
        &self,
        change: crate::account_change::AccountChange<'_>,
    ) -> Result<bool, String>;
}
