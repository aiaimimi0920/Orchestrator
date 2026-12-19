use super::*;
use orch_engine::{account_change, sql_core};

impl<'a> DoSqlStorage<'a> {
    pub(super) fn append_events_batch_impl(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> std::result::Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        if let [entry] = entries {
            self.state
                .storage()
                .sql()
                .exec(
                    "INSERT INTO task_events (task_id,timestamp_ms,stream,message) VALUES (?1,?2,?3,?4)",
                    vec![
                        SqlStorageValue::String(task_id.into()),
                        SqlStorageValue::Integer(entry.ts_ms as i64),
                        SqlStorageValue::String(entry.stream.as_str().into()),
                        SqlStorageValue::String(entry.message.clone()),
                    ],
                )
                .map_err(|e| e.to_string())?;
        } else {
            // A single statement preserves order and avoids one DO call per line.
            let data = serde_json::to_string(entries).map_err(|e| e.to_string())?;
            self.state.storage().sql().exec(
                "INSERT INTO task_events (task_id,timestamp_ms,stream,message)
                 SELECT ?1,json_extract(value,'$.ts_ms'),json_extract(value,'$.stream'),json_extract(value,'$.message')
                 FROM json_each(?2) ORDER BY key",
                vec![SqlStorageValue::String(task_id.into()),SqlStorageValue::String(data)],
            ).map_err(|e|e.to_string())?;
        }
        self.state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::TRIM_EVENTS,
                vec![
                    SqlStorageValue::String(task_id.into()),
                    SqlStorageValue::Integer(max_events_per_task as i64),
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(super) fn get_event_rows_impl(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: usize,
        tail: bool,
    ) -> std::result::Result<Vec<TaskEvent>, String> {
        let Ok(after_seq) = i64::try_from(after_seq) else {
            return Ok(Vec::new());
        };
        let rows: Vec<SqlEventRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::event_rows(tail),
                vec![
                    SqlStorageValue::String(task_id.into()),
                    SqlStorageValue::Integer(after_seq),
                    SqlStorageValue::Integer(limit as i64),
                ],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|r| TaskEvent {
                seq: r.seq as u64,
                task_id: task_id.to_string(),
                timestamp_ms: r.timestamp_ms as u64,
                stream: EventStreamKind::from_str_lossy(&r.stream),
                message: r.message,
            })
            .collect())
    }

    pub(super) fn get_account_impl(
        &self,
        account_id: &str,
    ) -> std::result::Result<Option<EncryptedAccountRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                sql_core::GET_ACCOUNT,
                vec![SqlStorageValue::String(account_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        match rows.first() {
            Some(r) => Ok(Some(
                serde_json::from_str(&r.json_col).map_err(|e| e.to_string())?,
            )),
            None => Ok(None),
        }
    }

    pub(super) fn write_account_impl(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
        create_only: bool,
    ) -> std::result::Result<bool, String> {
        let json_str = serde_json::to_string(record).map_err(|e| e.to_string())?;
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                if create_only {
                    account_change::CREATE
                } else {
                    account_change::UPSERT
                },
                vec![
                    SqlStorageValue::String(record.account_id.clone()),
                    SqlStorageValue::String(record.provider.as_str().into()),
                    SqlStorageValue::Integer(i64::from(record.priority)),
                    SqlStorageValue::String(json_str),
                    SqlStorageValue::Integer(updated_at_ms as i64),
                ],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        Ok(!rows.is_empty())
    }

    pub(super) fn delete_account_impl(
        &self,
        account_id: &str,
        expected_wrapped_key: Option<&str>,
    ) -> std::result::Result<bool, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                account_change::DELETE,
                vec![
                    SqlStorageValue::String(account_id.into()),
                    expected_wrapped_key.map_or(SqlStorageValue::Null, |key| {
                        SqlStorageValue::String(key.into())
                    }),
                ],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        Ok(!rows.is_empty())
    }

    pub(super) fn list_accounts_impl(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> std::result::Result<Vec<EncryptedAccountRecord>, String> {
        let rows: Vec<SqlJsonRow> = if let Some(prov) = provider_filter {
            self.state
                .storage()
                .sql()
                .exec(
                    sql_core::LIST_ACCOUNTS_PROVIDER,
                    vec![SqlStorageValue::String(prov.as_str().into())],
                )
                .map_err(|e| e.to_string())?
                .to_array()
                .map_err(|e| e.to_string())?
        } else {
            self.state
                .storage()
                .sql()
                .exec(sql_core::LIST_ACCOUNTS_ALL, None)
                .map_err(|e| e.to_string())?
                .to_array()
                .map_err(|e| e.to_string())?
        };
        rows.into_iter()
            .map(|r| serde_json::from_str(&r.json_col).map_err(|e| e.to_string()))
            .collect()
    }

    pub(super) fn compare_account_change_impl(
        &self,
        change: orch_engine::account_change::AccountChange<'_>,
    ) -> std::result::Result<bool, String> {
        let sql = self.state.storage().sql();
        let rows: Vec<SqlJsonRow> = sql
            .exec(
                orch_engine::account_change::READ,
                vec![SqlStorageValue::String(change.original.account_id.clone())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(false);
        };
        let original = row.json_col;
        let Some(replacement) = change.checked_replacement(&original)? else {
            return Ok(false);
        };
        sql.exec(
            orch_engine::account_change::APPLY,
            vec![
                SqlStorageValue::String(change.original.account_id.clone()),
                SqlStorageValue::String(original),
                SqlStorageValue::String(replacement),
                change
                    .audit
                    .map_or(SqlStorageValue::Null, SqlStorageValue::String),
                SqlStorageValue::Integer(change.now as i64),
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }
}
