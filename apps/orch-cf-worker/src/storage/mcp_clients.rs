use super::*;
use orch_engine::mcp_clients as clients;
use SqlStorageValue::{Integer, String as Text};

#[derive(Deserialize)]
struct Row {
    token_id: String,
    expires_at_ms: i64,
    metadata: String,
}

impl DoSqlStorage<'_> {
    fn client_value(
        &self,
        sql: &str,
        args: Vec<SqlStorageValue>,
    ) -> std::result::Result<Option<String>, String> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(sql, args)
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        Ok(rows.into_iter().next().map(|r| r.json_col))
    }
}

impl clients::Registry for DoSqlStorage<'_> {
    fn register_client(&self, client: &McpClient, now: u64) -> std::result::Result<bool, String> {
        self.state
            .storage()
            .sql()
            .exec(clients::PRUNE, vec![Integer(now as i64)])
            .map_err(|e| e.to_string())?;
        Ok(self
            .client_value(
                clients::INSERT,
                vec![
                    Text(client.token_id.clone()),
                    Integer(client.expires_at_ms as i64),
                    Text(clients::encode(client)),
                ],
            )?
            .is_some())
    }

    fn client_active(&self, client: &McpClient) -> std::result::Result<bool, String> {
        let row = self.client_value(
            clients::ACTIVE,
            vec![
                Text(client.token_id.clone()),
                Integer(client.expires_at_ms as i64),
            ],
        )?;
        Ok(row.is_some_and(|s| s == clients::encode(client)))
    }

    fn clients(&self, now: u64) -> std::result::Result<Vec<McpClient>, String> {
        let rows: Vec<Row> = self
            .state
            .storage()
            .sql()
            .exec(clients::LIST, vec![Integer(now as i64)])
            .map_err(|e| e.to_string())?
            .to_array()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .map(|r| clients::decode(&r.token_id, r.expires_at_ms, &r.metadata))
            .collect()
    }

    fn revoke_client(&self, id: &str) -> std::result::Result<bool, String> {
        Ok(self
            .client_value(clients::REVOKE, vec![Text(id.into())])?
            .is_some())
    }
}
