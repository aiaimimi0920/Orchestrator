use super::*;
use orch_engine::sql_core;
use orch_engine::task_queries::{decode_task, encode_task};

fn state_key(s: TaskState) -> &'static str {
    s.as_str()
}

fn col_str<'a>(row: &'a rusqlite::Row<'_>, idx: usize) -> std::result::Result<&'a str, String> {
    row.get_ref(idx)
        .map_err(|e| e.to_string())?
        .as_str()
        .map_err(|e| e.to_string())
}

pub(super) fn decode_text_rows<T>(
    stmt: &mut rusqlite::Statement<'_>,
    params: impl rusqlite::Params,
    mut decode: impl FnMut(&str) -> std::result::Result<T, String>,
) -> std::result::Result<Vec<T>, String> {
    let mut rows = stmt.query(params).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        out.push(decode(col_str(row, 0)?)?);
    }
    Ok(out)
}

pub(super) fn decode_optional_text_row<T>(
    stmt: &mut rusqlite::Statement<'_>,
    params: impl rusqlite::Params,
    decode: impl FnOnce(&str) -> std::result::Result<T, String>,
) -> std::result::Result<Option<T>, String> {
    let mut rows = stmt.query(params).map_err(|e| e.to_string())?;
    let Some(row) = rows.next().map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    Ok(Some(decode(col_str(row, 0)?)?))
}

impl HubStorage for SqliteHubStorage {
    fn build_store(&self) -> Option<&dyn orch_engine::builds::Store> {
        Some(self)
    }
    fn insert_pairing_code(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(sql_core::INSERT_PAIRING_CODE)
            .map_err(|e| e.to_string())?;
        stmt.execute(params![code, label, expires_at_ms])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn consume_pairing_code(&self, code: &str) -> std::result::Result<Option<u64>, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        returning_one(&conn, sql_core::CONSUME_PAIRING_CODE, [code])
            .map_err(|_| "pairing code unavailable".to_owned())
    }

    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::NODE_AUTH)
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![node_id]).map_err(|e| e.to_string())?;
        let Some(row) = rows.next().map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let hash: String = row.get(0).map_err(|e| e.to_string())?;
        let active_cnt: i64 = row.get(2).map_err(|e| e.to_string())?;
        let p = orch_engine::task_queries::decode_node_profile(col_str(row, 1)?, active_cnt)?;
        Ok(Some((hash, p)))
    }

    fn get_node_auth_raw(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::NODE_AUTH_RAW)
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![node_id]).map_err(|e| e.to_string())?;
        let Some(row) = rows.next().map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let hash: String = row.get(0).map_err(|e| e.to_string())?;
        let p: NodeProfile = serde_json::from_str(col_str(row, 1)?).map_err(|e| e.to_string())?;
        Ok(Some((hash, p)))
    }

    fn upsert_node(
        &self,
        node_id: &str,
        token_sha256_opt: Option<&str>,
        profile: &NodeProfile,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let json = serde_json::to_string(profile).map_err(|e| e.to_string())?;
        let online_int = if profile.online { 1i64 } else { 0i64 };
        let conn = self.writer.lock().expect("sqlite writer lock");
        let written = if let Some(token_hash) = token_sha256_opt {
            let mut stmt = conn
                .prepare_cached(sql_core::UPSERT_NODE)
                .map_err(|e| e.to_string())?;
            stmt.execute(params![
                node_id,
                online_int,
                token_hash,
                json,
                updated_at_ms
            ])
            .map_err(|e| e.to_string())?
        } else {
            let args = params![online_int, json, updated_at_ms, node_id];
            // Ordinary heartbeats change neither membership nor online state.
            // Avoid rewriting idx_nodes_online and recounting the entire fleet.
            let same = conn.prepare_cached(
                "UPDATE nodes SET profile_json=?2, updated_at_ms=?3 WHERE node_id=?4 AND online=?1"
            ).and_then(|mut s| s.execute(args)).map_err(|e| e.to_string())?;
            if same == 1 {
                return Ok(());
            }
            conn.prepare_cached(
                "UPDATE nodes SET online=?1, profile_json=?2, updated_at_ms=?3 WHERE node_id=?4 AND online<>?1"
            ).and_then(|mut s| s.execute(args)).map_err(|e| e.to_string())?
        };
        if written != 1 {
            return Err("node registration not updated".into());
        }
        self.refresh_atomic_node_counts_on(&conn);
        Ok(())
    }

    fn delete_node(&self, node_id: &str) -> std::result::Result<bool, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached("DELETE FROM nodes WHERE node_id = ?1")
            .map_err(|e| e.to_string())?;
        let changed = stmt.execute(params![node_id]).map_err(|e| e.to_string())?;
        if changed > 0 {
            self.refresh_atomic_node_counts_on(&conn);
        }
        Ok(changed > 0)
    }

    fn list_nodes(&self, online_only: bool) -> std::result::Result<Vec<NodeProfile>, String> {
        let conn = self.pick_reader();
        let sql = orch_engine::task_queries::node_profiles(online_only);
        let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let active_cnt: i64 = row.get(1).map_err(|e| e.to_string())?;
            out.push(orch_engine::task_queries::decode_node_profile(
                col_str(row, 0)?,
                active_cnt,
            )?);
        }
        Ok(out)
    }

    fn get_task(&self, task_id: &str) -> std::result::Result<Option<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(sql_core::GET_TASK)
            .map_err(|e| e.to_string())?;
        decode_optional_text_row(&mut stmt, params![task_id], decode_task)
    }

    fn task_assigned_to(
        &self,
        task_id: &str,
        node_id: &str,
        attempt: Option<TaskAttempt>,
    ) -> std::result::Result<bool, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::ASSIGNMENT)
            .map_err(|e| e.to_string())?;
        stmt.exists(params![
            task_id,
            node_id,
            attempt.map(|a| a.turn_count),
            attempt.map(|a| a.retry_count)
        ])
        .map_err(|e| e.to_string())
    }

    fn get_task_state(&self, task_id: &str) -> std::result::Result<Option<TaskState>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(sql_core::GET_TASK_STATE)
            .map_err(|e| e.to_string())?;
        let state = stmt
            .query_row(params![task_id], |r| {
                Ok(TaskState::from_str_opt(r.get_ref(0)?.as_str()?))
            })
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(state.flatten())
    }

    fn upsert_task(&self, record: &TaskRecord) -> std::result::Result<(), String> {
        let json = encode_task(record)?;
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(sql_core::UPSERT_TASK)
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            record.task_id,
            state_key(record.state),
            record.assigned_node_id,
            record.workflow_id,
            json,
            record.created_at_ms as i64,
            record.updated_at_ms as i64
        ])
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn insert_task_dependencies(
        &self,
        downstream_task_id: &str,
        upstream_ids: &[String],
    ) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare_cached(sql_core::INSERT_TASK_DEP)
                .map_err(|e| e.to_string())?;
            for up in upstream_ids {
                stmt.execute(params![up, downstream_task_id])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    fn list_blocked_dependents_of(
        &self,
        upstream_task_id: &str,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(sql_core::BLOCKED_DEPENDENTS)
            .map_err(|e| e.to_string())?;
        decode_text_rows(&mut stmt, params![upstream_task_id], decode_task)
    }

    fn list_actionable_dependents_of(
        &self,
        upstream_task_id: &str,
        outcome: TaskState,
    ) -> std::result::Result<Vec<(TaskRecord, Option<String>)>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::ACTIONABLE_DEPENDENTS)
            .map_err(|e| e.to_string())?;
        decode_text_rows(
            &mut stmt,
            params![upstream_task_id, state_key(outcome)],
            orch_engine::task_queries::decode_actionable_dependent,
        )
    }

    fn list_workflow_tasks(
        &self,
        workflow_id: &str,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::WORKFLOW_TASKS)
            .map_err(|e| e.to_string())?;
        decode_text_rows(&mut stmt, params![workflow_id], decode_task)
    }

    fn list_task_page(
        &self,
        state: TaskState,
        assigned_node_id: Option<&str>,
        after: Option<(u64, &str)>,
        limit: usize,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let conn = self.pick_reader();
        if let Some((time, id)) = after {
            let mut stmt = conn
                .prepare_cached(orch_engine::task_queries::FIFO_PAGE)
                .map_err(|e| e.to_string())?;
            decode_text_rows(
                &mut stmt,
                params![state_key(state), assigned_node_id, time as i64, id, limit],
                decode_task,
            )
        } else {
            let mut stmt = conn
                .prepare_cached(orch_engine::task_queries::FIFO_FIRST_PAGE)
                .map_err(|e| e.to_string())?;
            decode_text_rows(
                &mut stmt,
                params![state_key(state), assigned_node_id, limit],
                decode_task,
            )
        }
    }

    fn task_tree_ids(&self, root: &str) -> std::result::Result<Vec<String>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::TASK_TREE)
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([root], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|e| e.to_string())
    }

    fn task_tree_cancel_rows(
        &self,
        root: &str,
    ) -> std::result::Result<Vec<orch_engine::task_queries::CancelTreeRow>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::TASK_TREE_CANCEL_ROWS)
            .map_err(|e| e.to_string())?;
        decode_text_rows(
            &mut stmt,
            [root],
            orch_engine::task_queries::decode_cancel_tree_row,
        )
    }

    fn commit_cancellation(&self, root: &str, now: u64, expected: usize) -> Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        conn.prepare_cached(orch_engine::task_queries::CANCEL_APPLY)
            .and_then(|mut stmt| stmt.execute(params![root, now, expected]))
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn list_recent_tasks(&self, limit: usize) -> std::result::Result<Vec<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(sql_core::RECENT_TASKS)
            .map_err(|e| e.to_string())?;
        decode_text_rows(&mut stmt, params![limit as i64], decode_task)
    }

    fn list_child_tasks(
        &self,
        parent_task_id: &str,
    ) -> std::result::Result<Vec<ChildTaskSummary>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::CHILDREN)
            .map_err(|e| e.to_string())?;
        decode_text_rows(&mut stmt, [parent_task_id], |raw| {
            serde_json::from_str(raw).map_err(|e| e.to_string())
        })
    }

    fn task_review(
        &self,
        id: &str,
        change: Option<bool>,
    ) -> std::result::Result<Option<bool>, String> {
        self.failure_review(id, change).map_err(|e| e.to_string())
    }

    fn clear_task_failure_review(&self, task_id: &str) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        conn.prepare_cached(orch_engine::inbox::REOPEN)
            .and_then(|mut stmt| stmt.execute(params![task_id]))
            .map(|_| ())
            .map_err(|e| e.to_string())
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
}
