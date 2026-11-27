use super::*;

fn state_key(s: TaskState) -> &'static str {
    s.as_str()
}

fn provider_key(p: &AccountProvider) -> &'static str {
    match p {
        AccountProvider::Google => "google",
        AccountProvider::GoogleDrive => "google_drive",
        AccountProvider::Cloudflare => "cloudflare",
        AccountProvider::GenericOAuth => "generic_o_auth",
    }
}

impl HubStorage for SqliteHubStorage {
    fn insert_pairing_code(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO pairing_codes (code, label, expires_at_ms) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![code, label, expires_at_ms as i64])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn consume_pairing_code(&self, code: &str) -> std::result::Result<Option<u64>, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let exp: Option<i64> = {
            let mut stmt = conn
                .prepare_cached("SELECT expires_at_ms FROM pairing_codes WHERE code = ?1")
                .map_err(|e| e.to_string())?;
            stmt.query_row(params![code], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?
        };
        if exp.is_some() {
            let mut del = conn
                .prepare_cached("DELETE FROM pairing_codes WHERE code = ?1")
                .map_err(|e| e.to_string())?;
            del.execute(params![code]).map_err(|e| e.to_string())?;
        }
        Ok(exp.map(|v| v as u64))
    }

    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached("SELECT token_sha256, profile_json FROM nodes WHERE node_id = ?1")
            .map_err(|e| e.to_string())?;
        let row: Option<(String, String)> = stmt
            .query_row(params![node_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(|e| e.to_string())?;
        match row {
            Some((hash, json)) => {
                let p: NodeProfile = serde_json::from_str(&json).map_err(|e| e.to_string())?;
                Ok(Some((hash, p)))
            }
            None => Ok(None),
        }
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
        if let Some(token_hash) = token_sha256_opt {
            let mut stmt = conn
                .prepare_cached(
                    "INSERT INTO nodes (node_id, online, token_sha256, profile_json, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(node_id) DO UPDATE SET
                       online = excluded.online,
                       token_sha256 = excluded.token_sha256,
                       profile_json = excluded.profile_json,
                       updated_at_ms = excluded.updated_at_ms",
                )
                .map_err(|e| e.to_string())?;
            stmt.execute(params![
                node_id,
                online_int,
                token_hash,
                json,
                updated_at_ms as i64
            ])
            .map_err(|e| e.to_string())?;
        } else {
            let mut stmt = conn
                .prepare_cached(
                    "UPDATE nodes SET online = ?1, profile_json = ?2, updated_at_ms = ?3 WHERE node_id = ?4",
                )
                .map_err(|e| e.to_string())?;
            stmt.execute(params![online_int, json, updated_at_ms as i64, node_id])
                .map_err(|e| e.to_string())?;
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
        self.refresh_atomic_node_counts_on(&conn);
        Ok(changed > 0)
    }

    fn list_nodes(&self, online_only: bool) -> std::result::Result<Vec<NodeProfile>, String> {
        let conn = self.pick_reader();
        let sql = if online_only {
            "SELECT profile_json FROM nodes WHERE online = 1 ORDER BY node_id ASC"
        } else {
            "SELECT profile_json FROM nodes ORDER BY node_id ASC"
        };
        let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let raw = r.map_err(|e| e.to_string())?;
            out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn get_task(&self, task_id: &str) -> std::result::Result<Option<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached("SELECT record_json FROM tasks WHERE task_id = ?1")
            .map_err(|e| e.to_string())?;
        let raw: Option<String> = stmt
            .query_row(params![task_id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        match raw {
            Some(s) => Ok(Some(serde_json::from_str(&s).map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    fn task_assigned_to(&self, task_id: &str, node_id: &str) -> std::result::Result<bool, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE task_id=?1 AND assigned_node_id=?2)",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_row(params![task_id, node_id], |r| r.get(0))
            .map_err(|e| e.to_string())
    }

    fn get_task_state(&self, task_id: &str) -> std::result::Result<Option<TaskState>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached("SELECT state FROM tasks WHERE task_id = ?1")
            .map_err(|e| e.to_string())?;
        let raw: Option<String> = stmt
            .query_row(params![task_id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(raw.as_deref().and_then(TaskState::from_str_opt))
    }

    fn upsert_task(&self, record: &TaskRecord) -> std::result::Result<(), String> {
        let json = serde_json::to_string(record).map_err(|e| e.to_string())?;
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO tasks (task_id, state, assigned_node_id, workflow_id, record_json, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(task_id) DO UPDATE SET
                   state = excluded.state,
                   assigned_node_id = excluded.assigned_node_id,
                   workflow_id = excluded.workflow_id,
                   record_json = excluded.record_json,
                   updated_at_ms = excluded.updated_at_ms",
            )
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
                .prepare_cached(
                    "INSERT OR IGNORE INTO task_deps (upstream_task_id, downstream_task_id) VALUES (?1, ?2)",
                )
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
            .prepare_cached(
                "SELECT t.record_json
                 FROM task_deps d
                 JOIN tasks t ON t.task_id = d.downstream_task_id
                 WHERE d.upstream_task_id = ?1 AND t.state = 'blocked_by_dependencies'",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![upstream_task_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let raw = r.map_err(|e| e.to_string())?;
            out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn list_tasks_by_state_and_node(
        &self,
        states: &[TaskState],
        assigned_node_id: Option<&str>,
        limit: usize,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut out = Vec::new();
        for st in states {
            let sk = state_key(*st);
            if let Some(nid) = assigned_node_id {
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT record_json FROM tasks
                         WHERE state = ?1 AND assigned_node_id = ?2
                         ORDER BY created_at_ms ASC, rowid ASC LIMIT ?3",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![sk, nid, limit as i64], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                for r in rows {
                    let raw = r.map_err(|e| e.to_string())?;
                    out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
                }
            } else {
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT record_json FROM tasks
                         WHERE state = ?1 AND assigned_node_id IS NULL
                         ORDER BY created_at_ms ASC, rowid ASC LIMIT ?2",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![sk, limit as i64], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                for r in rows {
                    let raw = r.map_err(|e| e.to_string())?;
                    out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
                }
            }
        }
        Ok(out)
    }

    fn list_recent_tasks(&self, limit: usize) -> std::result::Result<Vec<TaskRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached("SELECT record_json FROM tasks ORDER BY created_at_ms DESC LIMIT ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![limit as i64], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let raw = r.map_err(|e| e.to_string())?;
            out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn append_events_batch(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let broadcast_queue = {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            let mut queue = Vec::with_capacity(entries.len());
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
                    let seq = tx.last_insert_rowid() as u64;
                    queue.push(TaskEvent {
                        seq,
                        task_id: task_id.to_string(),
                        timestamp_ms: e.ts_ms,
                        stream: e.stream,
                        message: e.message.clone(),
                    });
                }

                // seq is global; using it as a periodic trigger can starve a given task forever.
                if !queue.is_empty() {
                    let mut trim = tx
                            .prepare_cached(
                                "DELETE FROM task_events
                                 WHERE task_id = ?1
                                   AND seq <= COALESCE(
                                       (SELECT seq FROM task_events WHERE task_id = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2),
                                       0
                                   )",
                            )
                            .map_err(|e| e.to_string())?;
                    trim.execute(params![task_id, max_events_per_task as i64])
                        .map_err(|e| e.to_string())?;
                }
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

    fn get_events(
        &self,
        task_id: &str,
        after_seq: u64,
    ) -> std::result::Result<Vec<TaskEvent>, String> {
        let Ok(after_seq) = i64::try_from(after_seq) else {
            return Ok(Vec::new());
        };
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(
                "SELECT seq, timestamp_ms, stream, message
                 FROM task_events
                 WHERE task_id = ?1 AND seq > ?2
                 ORDER BY seq ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id, after_seq], |r| {
                let seq: i64 = r.get(0)?;
                let ts: i64 = r.get(1)?;
                let stream_s: String = r.get(2)?;
                let msg: String = r.get(3)?;
                Ok(TaskEvent {
                    seq: seq as u64,
                    task_id: task_id.to_string(),
                    timestamp_ms: ts as u64,
                    stream: EventStreamKind::from_str_lossy(&stream_s),
                    message: msg,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn get_account(
        &self,
        account_id: &str,
    ) -> std::result::Result<Option<EncryptedAccountRecord>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached("SELECT encrypted_json FROM accounts WHERE account_id = ?1")
            .map_err(|e| e.to_string())?;
        let raw: Option<String> = stmt
            .query_row(params![account_id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        match raw {
            Some(s) => Ok(Some(serde_json::from_str(&s).map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    fn upsert_account(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let json = serde_json::to_string(record).map_err(|e| e.to_string())?;
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO accounts (account_id, provider, priority, encrypted_json, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(account_id) DO UPDATE SET
                   provider = excluded.provider,
                   priority = excluded.priority,
                   encrypted_json = excluded.encrypted_json,
                   updated_at_ms = excluded.updated_at_ms",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            record.account_id,
            provider_key(&record.provider),
            i64::from(record.priority),
            json,
            updated_at_ms as i64
        ])
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn delete_account(&self, account_id: &str) -> std::result::Result<bool, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached("DELETE FROM accounts WHERE account_id = ?1")
            .map_err(|e| e.to_string())?;
        let changed = stmt
            .execute(params![account_id])
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    fn list_accounts(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> std::result::Result<Vec<EncryptedAccountRecord>, String> {
        let conn = self.pick_reader();
        let mut out = Vec::new();
        if let Some(prov) = provider_filter {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT encrypted_json FROM accounts WHERE provider = ?1 ORDER BY priority DESC, account_id ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![provider_key(prov)], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            for r in rows {
                let raw = r.map_err(|e| e.to_string())?;
                out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
            }
        } else {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT encrypted_json FROM accounts ORDER BY priority DESC, account_id ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            for r in rows {
                let raw = r.map_err(|e| e.to_string())?;
                out.push(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
            }
        }
        Ok(out)
    }

    fn record_lease_audit(
        &self,
        grant: &ShortLivedLeaseGrant,
        task_id: Option<&str>,
        created_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let scopes_json = serde_json::to_string(&grant.scopes).map_err(|e| e.to_string())?;
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO lease_audit (lease_id, account_id, task_id, scopes_json, expires_at_ms, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            grant.lease_id,
            grant.account_id,
            task_id,
            scopes_json,
            grant.expires_at_ms as i64,
            created_at_ms as i64
        ])
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn prune_expired(&self, now_ms: u64, audit_cutoff_ms: u64) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        if let Ok(mut s1) =
            conn.prepare_cached("DELETE FROM pairing_codes WHERE expires_at_ms < ?1")
        {
            let _ = s1.execute(params![now_ms as i64]);
        }
        if let Ok(mut s2) = conn.prepare_cached("DELETE FROM lease_audit WHERE created_at_ms < ?1")
        {
            let _ = s2.execute(params![audit_cutoff_ms as i64]);
        }
        Ok(())
    }
}
