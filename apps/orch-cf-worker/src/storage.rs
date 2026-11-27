use super::*;

pub(super) struct DoSqlStorage<'a> {
    pub(super) state: &'a State,
}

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

impl<'a> HubStorage for DoSqlStorage<'a> {
    fn insert_pairing_code(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> std::result::Result<(), String> {
        self.state
            .storage()
            .sql()
            .exec(
                "INSERT INTO pairing_codes (code, label, expires_at_ms) VALUES (?1, ?2, ?3)",
                vec![
                    SqlStorageValue::String(code.into()),
                    SqlStorageValue::String(label.into()),
                    SqlStorageValue::Integer(expires_at_ms as i64),
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn consume_pairing_code(&self, code: &str) -> std::result::Result<Option<u64>, String> {
        let rows: Vec<SqlCodeRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT expires_at_ms FROM pairing_codes WHERE code = ?1",
                vec![SqlStorageValue::String(code.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        if !rows.is_empty() {
            let _ = self.state.storage().sql().exec(
                "DELETE FROM pairing_codes WHERE code = ?1",
                vec![SqlStorageValue::String(code.into())],
            );
        }
        Ok(rows.first().map(|r| r.expires_at_ms as u64))
    }

    fn get_node_with_token_hash(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        let rows: Vec<SqlNodeAuthRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT token_sha256, profile_json FROM nodes WHERE node_id = ?1",
                vec![SqlStorageValue::String(node_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        match rows.first() {
            Some(r) => {
                let p: NodeProfile =
                    serde_json::from_str(&r.profile_json).map_err(|e| e.to_string())?;
                Ok(Some((r.token_sha256.clone(), p)))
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
        let json_str = serde_json::to_string(profile).map_err(|e| e.to_string())?;
        let online_int = if profile.online { 1i64 } else { 0i64 };
        if let Some(th) = token_sha256_opt {
            self.state
                .storage()
                .sql()
                .exec(
                    "INSERT INTO nodes (node_id, online, token_sha256, profile_json, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(node_id) DO UPDATE SET
                       online = excluded.online,
                       token_sha256 = excluded.token_sha256,
                       profile_json = excluded.profile_json,
                       updated_at_ms = excluded.updated_at_ms",
                    vec![
                        SqlStorageValue::String(node_id.into()),
                        SqlStorageValue::Integer(online_int),
                        SqlStorageValue::String(th.into()),
                        SqlStorageValue::String(json_str),
                        SqlStorageValue::Integer(updated_at_ms as i64),
                    ],
                )
                .map_err(|e| e.to_string())?;
        } else {
            self.state
                .storage()
                .sql()
                .exec(
                    "UPDATE nodes SET online = ?1, profile_json = ?2, updated_at_ms = ?3 WHERE node_id = ?4",
                    vec![
                        SqlStorageValue::Integer(online_int),
                        SqlStorageValue::String(json_str),
                        SqlStorageValue::Integer(updated_at_ms as i64),
                        SqlStorageValue::String(node_id.into()),
                    ],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn delete_node(&self, node_id: &str) -> std::result::Result<bool, String> {
        let existed = self.get_node_with_token_hash(node_id)?.is_some();
        if existed {
            self.state
                .storage()
                .sql()
                .exec(
                    "DELETE FROM nodes WHERE node_id = ?1",
                    vec![SqlStorageValue::String(node_id.into())],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(existed)
    }

    fn list_nodes(&self, online_only: bool) -> std::result::Result<Vec<NodeProfile>, String> {
        let q = if online_only {
            "SELECT profile_json AS json_col FROM nodes WHERE online = 1 ORDER BY node_id ASC"
        } else {
            "SELECT profile_json AS json_col FROM nodes ORDER BY node_id ASC"
        };
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(q, None)
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| serde_json::from_str(&r.json_col).map_err(|e| e.to_string()))
            .collect()
    }

    fn get_task(&self, task_id: &str) -> std::result::Result<Option<TaskRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT record_json AS json_col FROM tasks WHERE task_id = ?1",
                vec![SqlStorageValue::String(task_id.into())],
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

    fn task_assigned_to(&self, task_id: &str, node_id: &str) -> std::result::Result<bool, String> {
        let rows: Vec<SqlJsonRow> = self.state.storage().sql().exec(
            "SELECT assigned_node_id AS json_col FROM tasks WHERE task_id=?1 AND assigned_node_id=?2",
            vec![SqlStorageValue::String(task_id.into()), SqlStorageValue::String(node_id.into())],
        ).and_then(|c| c.to_array()).map_err(|e| e.to_string())?;
        Ok(!rows.is_empty())
    }

    fn get_task_state(&self, task_id: &str) -> std::result::Result<Option<TaskState>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT state AS json_col FROM tasks WHERE task_id = ?1",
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
        let json_str = serde_json::to_string(record).map_err(|e| e.to_string())?;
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
                "INSERT INTO tasks (task_id, state, assigned_node_id, workflow_id, record_json, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(task_id) DO UPDATE SET
                   state = excluded.state,
                   assigned_node_id = excluded.assigned_node_id,
                   workflow_id = excluded.workflow_id,
                   record_json = excluded.record_json,
                   updated_at_ms = excluded.updated_at_ms",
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
                    "INSERT OR IGNORE INTO task_deps (upstream_task_id, downstream_task_id) VALUES (?1, ?2)",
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
                "SELECT t.record_json AS json_col
                 FROM task_deps d
                 JOIN tasks t ON t.task_id = d.downstream_task_id
                 WHERE d.upstream_task_id = ?1 AND t.state = 'blocked_by_dependencies'",
                vec![SqlStorageValue::String(upstream_task_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| serde_json::from_str(&r.json_col).map_err(|e| e.to_string()))
            .collect()
    }

    fn list_tasks_by_state_and_node(
        &self,
        states: &[TaskState],
        assigned_node_id: Option<&str>,
        limit: usize,
    ) -> std::result::Result<Vec<TaskRecord>, String> {
        let mut out = Vec::new();
        for st in states {
            let sk = state_key(*st);
            let rows: Vec<SqlJsonRow> = if let Some(nid) = assigned_node_id {
                self.state
                    .storage()
                    .sql()
                    .exec(
                        "SELECT record_json AS json_col FROM tasks
                         WHERE state = ?1 AND assigned_node_id = ?2
                         ORDER BY created_at_ms ASC, rowid ASC LIMIT ?3",
                        vec![
                            SqlStorageValue::String(sk.into()),
                            SqlStorageValue::String(nid.into()),
                            SqlStorageValue::Integer(limit as i64),
                        ],
                    )
                    .map_err(|e| e.to_string())?
                    .to_array()
                    .map_err(|e| e.to_string())?
            } else {
                self.state
                    .storage()
                    .sql()
                    .exec(
                        "SELECT record_json AS json_col FROM tasks
                         WHERE state = ?1 AND assigned_node_id IS NULL
                         ORDER BY created_at_ms ASC, rowid ASC LIMIT ?2",
                        vec![
                            SqlStorageValue::String(sk.into()),
                            SqlStorageValue::Integer(limit as i64),
                        ],
                    )
                    .map_err(|e| e.to_string())?
                    .to_array()
                    .map_err(|e| e.to_string())?
            };
            for r in rows {
                out.push(serde_json::from_str(&r.json_col).map_err(|e| e.to_string())?);
            }
        }
        Ok(out)
    }

    fn list_recent_tasks(&self, limit: usize) -> std::result::Result<Vec<TaskRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT record_json AS json_col FROM tasks ORDER BY created_at_ms DESC LIMIT ?1",
                vec![SqlStorageValue::Integer(limit as i64)],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| serde_json::from_str(&r.json_col).map_err(|e| e.to_string()))
            .collect()
    }

    fn append_events_batch(
        &self,
        task_id: &str,
        entries: &[LogBatchEntry],
        max_events_per_task: usize,
    ) -> std::result::Result<(), String> {
        for e in entries {
            self.state
                .storage()
                .sql()
                .exec(
                    "INSERT INTO task_events (task_id, timestamp_ms, stream, message) VALUES (?1, ?2, ?3, ?4)",
                    vec![
                        SqlStorageValue::String(task_id.into()),
                        SqlStorageValue::Integer(e.ts_ms as i64),
                        SqlStorageValue::String(e.stream.as_str().into()),
                        SqlStorageValue::String(e.message.clone()),
                    ],
                )
                .map_err(|err| err.to_string())?;
        }
        self.state.storage().sql().exec(
            "DELETE FROM task_events
             WHERE task_id = ?1
               AND seq <= COALESCE(
                   (SELECT seq FROM task_events WHERE task_id = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2),
                   0
               )",
            vec![
                SqlStorageValue::String(task_id.into()),
                SqlStorageValue::Integer(max_events_per_task as i64),
            ],
        ).map_err(|e| e.to_string())?;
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
        let rows: Vec<SqlEventRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT seq, timestamp_ms, stream, message FROM task_events WHERE task_id = ?1 AND seq > ?2 ORDER BY seq ASC",
                vec![
                    SqlStorageValue::String(task_id.into()),
                    SqlStorageValue::Integer(after_seq),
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

    fn get_account(
        &self,
        account_id: &str,
    ) -> std::result::Result<Option<EncryptedAccountRecord>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT encrypted_json AS json_col FROM accounts WHERE account_id = ?1",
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

    fn upsert_account(
        &self,
        record: &EncryptedAccountRecord,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let json_str = serde_json::to_string(record).map_err(|e| e.to_string())?;
        self.state
            .storage()
            .sql()
            .exec(
                "INSERT INTO accounts (account_id, provider, priority, encrypted_json, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(account_id) DO UPDATE SET
                   provider = excluded.provider,
                   priority = excluded.priority,
                   encrypted_json = excluded.encrypted_json,
                   updated_at_ms = excluded.updated_at_ms",
                vec![
                    SqlStorageValue::String(record.account_id.clone()),
                    SqlStorageValue::String(provider_key(&record.provider).into()),
                    SqlStorageValue::Integer(i64::from(record.priority)),
                    SqlStorageValue::String(json_str),
                    SqlStorageValue::Integer(updated_at_ms as i64),
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn delete_account(&self, account_id: &str) -> std::result::Result<bool, String> {
        let existed = self.get_account(account_id)?.is_some();
        if existed {
            self.state
                .storage()
                .sql()
                .exec(
                    "DELETE FROM accounts WHERE account_id = ?1",
                    vec![SqlStorageValue::String(account_id.into())],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(existed)
    }

    fn list_accounts(
        &self,
        provider_filter: Option<&AccountProvider>,
    ) -> std::result::Result<Vec<EncryptedAccountRecord>, String> {
        let rows: Vec<SqlJsonRow> = if let Some(prov) = provider_filter {
            self.state
                .storage()
                .sql()
                .exec(
                    "SELECT encrypted_json AS json_col FROM accounts WHERE provider = ?1 ORDER BY priority DESC, account_id ASC",
                    vec![SqlStorageValue::String(provider_key(prov).into())],
                )
                .map_err(|e| e.to_string())?
                .to_array()
                .map_err(|e| e.to_string())?
        } else {
            self.state
                .storage()
                .sql()
                .exec(
                    "SELECT encrypted_json AS json_col FROM accounts ORDER BY priority DESC, account_id ASC",
                    None,
                )
                .map_err(|e| e.to_string())?
                .to_array()
                .map_err(|e| e.to_string())?
        };
        rows.into_iter()
            .map(|r| serde_json::from_str(&r.json_col).map_err(|e| e.to_string()))
            .collect()
    }

    fn record_lease_audit(
        &self,
        grant: &ShortLivedLeaseGrant,
        task_id: Option<&str>,
        created_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let scopes_json = serde_json::to_string(&grant.scopes).map_err(|e| e.to_string())?;
        let tid_val = match task_id {
            Some(t) => SqlStorageValue::String(t.into()),
            None => SqlStorageValue::Null,
        };
        self.state
            .storage()
            .sql()
            .exec(
                "INSERT INTO lease_audit (lease_id, account_id, task_id, scopes_json, expires_at_ms, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                vec![
                    SqlStorageValue::String(grant.lease_id.clone()),
                    SqlStorageValue::String(grant.account_id.clone()),
                    tid_val,
                    SqlStorageValue::String(scopes_json),
                    SqlStorageValue::Integer(grant.expires_at_ms as i64),
                    SqlStorageValue::Integer(created_at_ms as i64),
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn prune_expired(&self, now_ms: u64, audit_cutoff_ms: u64) -> std::result::Result<(), String> {
        let _ = self.state.storage().sql().exec(
            "DELETE FROM pairing_codes WHERE expires_at_ms < ?1",
            vec![SqlStorageValue::Integer(now_ms as i64)],
        );
        let _ = self.state.storage().sql().exec(
            "DELETE FROM lease_audit WHERE created_at_ms < ?1",
            vec![SqlStorageValue::Integer(audit_cutoff_ms as i64)],
        );
        Ok(())
    }
}
