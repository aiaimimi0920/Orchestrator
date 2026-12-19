use super::*;
use orch_engine::{account_change, sql_core};

impl SqliteHubStorage {
    pub(super) fn append_events_batch_impl(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> std::result::Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        let publish = self.event_tx.receiver_count() > 0;
        let conn = self.writer.lock().expect("sqlite writer lock");
        let broadcast_queue = {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            let mut queue = Vec::with_capacity(if publish { entries.len() } else { 0 });
            {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO task_events (task_id, timestamp_ms, stream, message) VALUES (?1, ?2, ?3, ?4)",
                    )
                    .map_err(|e| e.to_string())?;
                for e in entries {
                    stmt.execute(params![
                        task_id,
                        e.ts_ms as i64,
                        e.stream.as_str(),
                        e.message
                    ])
                    .map_err(|err| err.to_string())?;
                    if publish {
                        let seq = tx.last_insert_rowid() as u64;
                        queue.push(TaskEvent {
                            seq,
                            task_id: task_id.to_string(),
                            timestamp_ms: e.ts_ms,
                            stream: e.stream,
                            message: e.message.clone(),
                        });
                    }
                }

                // seq is global; using it as a periodic trigger can starve a given task forever.
                let mut trim = tx
                    .prepare_cached(orch_engine::task_queries::TRIM_EVENTS)
                    .map_err(|e| e.to_string())?;
                trim.execute(params![task_id, max_events_per_task as i64])
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            queue
        };

        // Publish committed events under the same writer ordering as their SQLite seq.
        for ev in broadcast_queue {
            let _ = self.event_tx.send(ev);
        }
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
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(orch_engine::task_queries::event_rows(tail))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id, after_seq, limit], |r| {
                let seq: i64 = r.get(0)?;
                let ts: i64 = r.get(1)?;
                let stream = EventStreamKind::from_str_lossy(r.get_ref(2)?.as_str()?);
                let msg: String = r.get(3)?;
                Ok(TaskEvent {
                    seq: seq as u64,
                    task_id: task_id.to_string(),
                    timestamp_ms: ts as u64,
                    stream,
                    message: msg,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(limit.min(65));
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub(super) fn get_account_impl(
        &self,
        account_id: &str,
    ) -> std::result::Result<Option<EncryptedAccountRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(sql_core::GET_ACCOUNT)
            .map_err(|e| e.to_string())?;
        sql::decode_optional_text_row(&mut stmt, params![account_id], |raw| {
            serde_json::from_str(raw).map_err(|e| e.to_string())
        })
    }

    pub(super) fn write_account_impl(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
        create_only: bool,
    ) -> std::result::Result<bool, String> {
        let json = serde_json::to_string(record).map_err(|e| e.to_string())?;
        let conn = self.writer.lock().expect("sqlite writer lock");
        changed(
            &conn,
            if create_only {
                account_change::CREATE
            } else {
                account_change::UPSERT
            },
            params![
                record.account_id,
                record.provider.as_str(),
                i64::from(record.priority),
                json,
                updated_at_ms as i64
            ],
        )
        .map_err(|e| e.to_string())
    }

    pub(super) fn delete_account_impl(
        &self,
        account_id: &str,
        expected_wrapped_key: Option<&str>,
    ) -> std::result::Result<bool, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        changed(
            &conn,
            account_change::DELETE,
            params![account_id, expected_wrapped_key],
        )
        .map_err(|e| e.to_string())
    }

    pub(super) fn list_accounts_impl(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> std::result::Result<Vec<EncryptedAccountRecord>, String> {
        let conn = self.pick_reader();
        let decode = |raw: &str| serde_json::from_str(raw).map_err(|e| e.to_string());
        if let Some(prov) = provider_filter {
            let mut stmt = conn
                .prepare_cached(sql_core::LIST_ACCOUNTS_PROVIDER)
                .map_err(|e| e.to_string())?;
            sql::decode_text_rows(&mut stmt, params![prov.as_str()], decode)
        } else {
            let mut stmt = conn
                .prepare_cached(sql_core::LIST_ACCOUNTS_ALL)
                .map_err(|e| e.to_string())?;
            sql::decode_text_rows(&mut stmt, [], decode)
        }
    }

    pub(super) fn compare_account_change_impl(
        &self,
        change: orch_engine::account_change::AccountChange<'_>,
    ) -> std::result::Result<bool, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let original: Option<String> = conn
            .prepare_cached(orch_engine::account_change::READ)
            .and_then(|mut stmt| stmt.query_row([&change.original.account_id], |row| row.get(0)))
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(original) = original else {
            return Ok(false);
        };
        let Some(replacement) = change.checked_replacement(&original)? else {
            return Ok(false);
        };
        let mut stmt = conn
            .prepare_cached(orch_engine::account_change::APPLY)
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            change.original.account_id,
            original,
            replacement,
            change.audit,
            change.now as i64
        ])
        .map_err(|e| e.to_string())?;
        Ok(true)
    }
}
