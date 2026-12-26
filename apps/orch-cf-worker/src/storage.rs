use super::*;
use orch_engine::sql_core;
use orch_engine::task_queries::{decode_task, encode_task};

mod accounts_events;
mod builds;
mod looms;
mod mcp_clients;
mod nodes;
mod settings;
mod submissions;

pub(super) struct DoSqlStorage<'a> {
    pub(super) state: &'a State,
}

fn state_key(s: TaskState) -> &'static str {
    s.as_str()
}

impl<'a> HubStorage for DoSqlStorage<'a> {
    fn build_store(&self) -> Option<&dyn orch_engine::builds::Store> {
        Some(self)
    }
    fn diagnostic_failure(&self) {
        worker::console_warn!("orch_task_diagnostic_write_failed");
    }

    fn insert_pairing_code(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> std::result::Result<(), String> {
        self.insert_pairing_code_impl(code, label, expires_at_ms)
    }

    fn consume_pairing_code(&self, code: &str) -> std::result::Result<Option<u64>, String> {
        self.consume_pairing_code_impl(code)
    }

    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        self.get_node_with_token_hash_impl(node_id)
    }

    fn get_node_auth_raw(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        self.get_node_auth_raw_impl(node_id)
    }

    fn upsert_node(
        &self,
        node_id: &str,
        token_sha256_opt: Option<&str>,
        profile: &NodeProfile,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        self.upsert_node_impl(node_id, token_sha256_opt, profile, updated_at_ms)
    }

    fn delete_node(&self, node_id: &str) -> std::result::Result<bool, String> {
        self.delete_node_impl(node_id)
    }

    fn list_nodes(&self, online_only: bool) -> std::result::Result<Vec<NodeProfile>, String> {
        self.list_nodes_impl(online_only)
    }

    fn list_loom_domains(&self) -> std::result::Result<Vec<LoomDomainEntry>, String> {
        looms::list(self.state, EdgeClock.now_ms())
    }

    fn get_workspace_settings(&self) -> std::result::Result<WorkspaceSettings, String> {
        self.get_workspace_settings_impl()
    }

    fn set_workspace_settings(
        &self,
        settings: &WorkspaceSettings,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        self.set_workspace_settings_impl(settings, updated_at_ms)
    }

    fn get_task(&self, task_id: &str) -> std::result::Result<Option<TaskRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                sql_core::GET_TASK,
                vec![SqlStorageValue::String(task_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.first().map(|r| decode_task(&r.json_col)).transpose()
    }

    fn task_assigned_to(
        &self,
        task_id: &str,
        node_id: &str,
        attempt: Option<TaskAttempt>,
    ) -> std::result::Result<bool, String> {
        let counter = |v: u32| SqlStorageValue::Integer(v.into());
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::ASSIGNMENT,
                vec![
                    SqlStorageValue::String(task_id.into()),
                    SqlStorageValue::String(node_id.into()),
                    attempt.map_or(SqlStorageValue::Null, |a| counter(a.turn_count)),
                    attempt.map_or(SqlStorageValue::Null, |a| counter(a.retry_count)),
                ],
            )
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        Ok(!rows.is_empty())
    }

    fn get_task_state(&self, task_id: &str) -> std::result::Result<Option<TaskState>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                sql_core::GET_TASK_STATE,
                vec![SqlStorageValue::String(task_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        Ok(rows
            .first()
            .and_then(|r| TaskState::from_str_opt(&r.json_col)))
    }

    fn upsert_task(&self, record: &TaskRecord) -> std::result::Result<(), String> {
        let json_str = encode_task(record)?;
        let nid_val = match &record.assigned_node_id {
            Some(s) => SqlStorageValue::String(s.clone()),
            None => SqlStorageValue::Null,
        };
        let wf_val = match &record.workflow_id {
            Some(s) => SqlStorageValue::String(s.clone()),
            None => SqlStorageValue::Null,
        };
        self.state
            .storage()
            .sql()
            .exec(
                sql_core::UPSERT_TASK,
                vec![
                    SqlStorageValue::String(record.task_id.clone()),
                    SqlStorageValue::String(state_key(record.state).into()),
                    nid_val,
                    wf_val,
                    SqlStorageValue::String(json_str),
                    SqlStorageValue::Integer(record.created_at_ms as i64),
                    SqlStorageValue::Integer(record.updated_at_ms as i64),
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn insert_task_dependencies(
        &self,
        downstream_task_id: &str,
        upstream_ids: &[String],
    ) -> std::result::Result<(), String> {
        for up in upstream_ids {
            self.state
                .storage()
                .sql()
                .exec(
                    sql_core::INSERT_TASK_DEP,
                    vec![
                        SqlStorageValue::String(up.clone()),
                        SqlStorageValue::String(downstream_task_id.into()),
                    ],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn list_blocked_dependents_of(
        &self,
        upstream_task_id: &str,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                sql_core::BLOCKED_DEPENDENTS,
                vec![SqlStorageValue::String(upstream_task_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter().map(|r| decode_task(&r.json_col)).collect()
    }

    fn list_actionable_dependents_of(
        &self,
        upstream_task_id: &str,
        outcome: TaskState,
    ) -> std::result::Result<Vec<(TaskRecord, Option<String>)>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::ACTIONABLE_DEPENDENTS,
                vec![
                    SqlStorageValue::String(upstream_task_id.into()),
                    SqlStorageValue::String(state_key(outcome).into()),
                ],
            )
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| orch_engine::task_queries::decode_actionable_dependent(&r.json_col))
            .collect()
    }

    fn list_workflow_tasks(
        &self,
        workflow_id: &str,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::WORKFLOW_TASKS,
                vec![SqlStorageValue::String(workflow_id.into())],
            )
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        rows.into_iter().map(|r| decode_task(&r.json_col)).collect()
    }

    fn list_task_page(
        &self,
        state: TaskState,
        assigned_node_id: Option<&str>,
        after: Option<(u64, &str)>,
        limit: usize,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let nid =
            assigned_node_id.map_or(SqlStorageValue::Null, |v| SqlStorageValue::String(v.into()));
        let rows: Vec<SqlJsonRow> = if let Some((time, id)) = after {
            self.state.storage().sql().exec(
                orch_engine::task_queries::FIFO_PAGE,
                vec![
                    SqlStorageValue::String(state_key(state).into()),
                    nid,
                    SqlStorageValue::Integer(time as i64),
                    SqlStorageValue::String(id.into()),
                    SqlStorageValue::Integer(limit as i64),
                ],
            )
        } else {
            self.state.storage().sql().exec(
                orch_engine::task_queries::FIFO_FIRST_PAGE,
                vec![
                    SqlStorageValue::String(state_key(state).into()),
                    nid,
                    SqlStorageValue::Integer(limit as i64),
                ],
            )
        }
        .and_then(|c| c.to_array())
        .map_err(|e| e.to_string())?;
        rows.into_iter().map(|r| decode_task(&r.json_col)).collect()
    }

    fn task_tree_ids(&self, root: &str) -> std::result::Result<Vec<String>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::TASK_TREE,
                vec![SqlStorageValue::String(root.into())],
            )
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        Ok(rows.into_iter().map(|r| r.json_col).collect())
    }

    fn task_tree_cancel_rows(
        &self,
        root: &str,
    ) -> std::result::Result<Vec<orch_engine::task_queries::CancelTreeRow>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::TASK_TREE_CANCEL_ROWS,
                vec![SqlStorageValue::String(root.into())],
            )
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| orch_engine::task_queries::decode_cancel_tree_row(&r.json_col))
            .collect()
    }

    fn commit_cancellation(
        &self,
        root: &str,
        now: u64,
        expected: usize,
    ) -> std::result::Result<(), String> {
        self.state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::CANCEL_APPLY,
                vec![
                    SqlStorageValue::String(root.into()),
                    SqlStorageValue::Integer(now as i64),
                    SqlStorageValue::Integer(expected as i64),
                ],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn list_recent_tasks(&self, limit: usize) -> std::result::Result<Vec<TaskRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                sql_core::RECENT_TASKS,
                vec![SqlStorageValue::Integer(limit as i64)],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter().map(|r| decode_task(&r.json_col)).collect()
    }

    fn list_child_tasks(
        &self,
        parent_task_id: &str,
    ) -> std::result::Result<Vec<ChildTaskSummary>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::CHILDREN,
                vec![SqlStorageValue::String(parent_task_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| serde_json::from_str(&r.json_col).map_err(|e| e.to_string()))
            .collect()
    }

    fn task_review(
        &self,
        id: &str,
        change: Option<bool>,
    ) -> std::result::Result<Option<bool>, String> {
        inbox::review_value(self.state, id, change).map_err(|e| e.to_string())
    }

    fn clear_task_failure_review(&self, task_id: &str) -> std::result::Result<(), String> {
        self.state
            .storage()
            .sql()
            .exec(
                orch_engine::inbox::REOPEN,
                vec![SqlStorageValue::String(task_id.into())],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn append_events_batch(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> std::result::Result<(), String> {
        self.append_events_batch_impl(task_id, entries, max_events_per_task)
    }

    fn get_events(
        &self,
        task_id: &str,
        after_seq: u64,
    ) -> std::result::Result<Vec<TaskEvent>, String> {
        self.get_event_rows_impl(task_id, after_seq, orch_engine::MAX_EVENTS_PER_TASK, false)
    }

    fn get_event_rows(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: usize,
        tail: bool,
    ) -> std::result::Result<Vec<TaskEvent>, String> {
        self.get_event_rows_impl(task_id, after_seq, limit, tail)
    }

    fn get_account(
        &self,
        account_id: &str,
    ) -> std::result::Result<Option<EncryptedAccountRecord>, String> {
        self.get_account_impl(account_id)
    }

    fn write_account(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
        create_only: bool,
    ) -> std::result::Result<bool, String> {
        self.write_account_impl(record, updated_at_ms, create_only)
    }

    fn delete_account(
        &self,
        account_id: &str,
        expected_wrapped_key: Option<&str>,
    ) -> std::result::Result<bool, String> {
        self.delete_account_impl(account_id, expected_wrapped_key)
    }

    fn list_accounts(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> std::result::Result<Vec<EncryptedAccountRecord>, String> {
        self.list_accounts_impl(provider_filter)
    }

    fn compare_account_change(
        &self,
        change: orch_engine::account_change::AccountChange<'_>,
    ) -> std::result::Result<bool, String> {
        self.compare_account_change_impl(change)
    }
}
