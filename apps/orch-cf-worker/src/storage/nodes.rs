use super::*;
use orch_engine::sql_core;

impl<'a> DoSqlStorage<'a> {
    pub(super) fn insert_pairing_code_impl(
        &self,
        code: &str,
        label: &str,
        expires_at_ms: u64,
    ) -> std::result::Result<(), String> {
        self.state
            .storage()
            .sql()
            .exec(
                sql_core::INSERT_PAIRING_CODE,
                vec![
                    SqlStorageValue::String(code.into()),
                    SqlStorageValue::String(label.into()),
                    SqlStorageValue::Integer(expires_at_ms as i64),
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(super) fn consume_pairing_code_impl(
        &self,
        code: &str,
    ) -> std::result::Result<Option<u64>, String> {
        let rows: Vec<SqlCodeRow> = self
            .state
            .storage()
            .sql()
            .exec(
                sql_core::CONSUME_PAIRING_CODE,
                vec![SqlStorageValue::String(code.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.first()
            .map(|r| {
                u64::try_from(r.expires_at_ms).map_err(|_| "invalid pairing expiry".to_string())
            })
            .transpose()
    }

    pub(super) fn get_node_with_token_hash_impl(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        let rows: Vec<SqlNodeAuthRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::NODE_AUTH,
                vec![SqlStorageValue::String(node_id.into())],
            )
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        match rows.first() {
            Some(r) => {
                let p =
                    orch_engine::task_queries::decode_node_profile(&r.profile_json, r.active_cnt)?;
                Ok(Some((r.token_sha256.clone(), p)))
            }
            None => Ok(None),
        }
    }

    pub(super) fn get_node_auth_raw_impl(
        &self,
        node_id: &str,
    ) -> std::result::Result<Option<(String, NodeProfile)>, String> {
        let rows: Vec<SqlNodeAuthRawRow> = self
            .state
            .storage()
            .sql()
            .exec(
                orch_engine::task_queries::NODE_AUTH_RAW,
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

    pub(super) fn upsert_node_impl(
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
                    sql_core::UPSERT_NODE,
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
            // Ordinary heartbeats change neither membership nor online state.
            // Avoid rewriting idx_nodes_online when online status is unchanged.
            let same: Vec<SqlJsonRow> = self
                .state
                .storage()
                .sql()
                .exec(
                    "UPDATE nodes SET profile_json = ?2, updated_at_ms = ?3
                     WHERE node_id = ?4 AND online = ?1 RETURNING node_id AS json_col",
                    vec![
                        SqlStorageValue::Integer(online_int),
                        SqlStorageValue::String(json_str),
                        SqlStorageValue::Integer(updated_at_ms as i64),
                        SqlStorageValue::String(node_id.into()),
                    ],
                )
                .and_then(|c| c.to_array())
                .map_err(|e| e.to_string())?;
            if same.is_empty() {
                let fallback_json = serde_json::to_string(profile).map_err(|e| e.to_string())?;
                let flipped: Vec<SqlJsonRow> = self
                    .state
                    .storage()
                    .sql()
                    .exec(
                        "UPDATE nodes SET online = ?1, profile_json = ?2, updated_at_ms = ?3
                         WHERE node_id = ?4 AND online <> ?1 RETURNING node_id AS json_col",
                        vec![
                            SqlStorageValue::Integer(online_int),
                            SqlStorageValue::String(fallback_json),
                            SqlStorageValue::Integer(updated_at_ms as i64),
                            SqlStorageValue::String(node_id.into()),
                        ],
                    )
                    .and_then(|c| c.to_array())
                    .map_err(|e| e.to_string())?;
                if flipped.is_empty() {
                    return Err("node registration not updated".into());
                }
            }
        }
        Ok(())
    }

    pub(super) fn delete_node_impl(&self, node_id: &str) -> std::result::Result<bool, String> {
        let deleted: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "DELETE FROM nodes WHERE node_id = ?1 RETURNING node_id AS json_col",
                vec![SqlStorageValue::String(node_id.into())],
            )
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        Ok(!deleted.is_empty())
    }

    pub(super) fn list_nodes_impl(
        &self,
        online_only: bool,
    ) -> std::result::Result<Vec<NodeProfile>, String> {
        let q = orch_engine::task_queries::node_profiles(online_only);
        let rows: Vec<SqlNodeProfileRow> = self
            .state
            .storage()
            .sql()
            .exec(q, None)
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| orch_engine::task_queries::decode_node_profile(&r.profile_json, r.active_cnt))
            .collect()
    }
}
