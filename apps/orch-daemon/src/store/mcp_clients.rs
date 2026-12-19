use super::*;
use orch_engine::mcp_clients as clients;

pub(super) fn verify_archive(conn: &Connection) -> Result<()> {
    // Pre-v2 backups have no registry, so no v2 client can be authorized.
    // If present, check all rows, including those hidden from the live list.
    let kind: Option<String> = conn
        .query_row(
            "SELECT type FROM sqlite_schema WHERE name='mcp_clients'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(kind) = kind else {
        return Ok(());
    };
    anyhow::ensure!(kind == "table", "invalid MCP registry");
    let mut stmt =
        conn.prepare("SELECT token_id,expires_at_ms,metadata FROM mcp_clients LIMIT 129")?;
    let mut rows = stmt.query([])?;
    let mut seen = std::collections::HashSet::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        clients::decode(&id, row.get(1)?, &row.get::<_, String>(2)?).map_err(anyhow::Error::msg)?;
        anyhow::ensure!(
            seen.insert(id) && seen.len() <= McpClient::LIMIT,
            "inconsistent MCP registry"
        );
    }
    Ok(())
}

impl clients::Registry for SqliteHubStorage {
    fn register_client(&self, client: &McpClient, now: u64) -> Result<bool, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        conn.prepare_cached(clients::PRUNE)
            .and_then(|mut s| s.execute([now]))
            .map_err(|e| e.to_string())?;
        changed(
            &conn,
            clients::INSERT,
            params![
                client.token_id,
                client.expires_at_ms,
                clients::encode(client)
            ],
        )
        .map_err(|e| e.to_string())
    }

    fn client_active(&self, client: &McpClient) -> Result<bool, String> {
        let expected = clients::encode(client);
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(clients::ACTIVE)
            .map_err(|e| e.to_string())?;
        let matched = stmt
            .query_row(params![client.token_id, client.expires_at_ms], |r| {
                Ok(r.get_ref(0)?.as_str()? == expected)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(matched.unwrap_or(false))
    }

    fn clients(&self, now: u64) -> Result<Vec<McpClient>, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(clients::LIST)
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([now], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.map(|row| {
            let (id, expires, data) = row.map_err(|e| e.to_string())?;
            clients::decode(&id, expires, &data)
        })
        .collect()
    }

    fn revoke_client(&self, id: &str) -> Result<bool, String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        changed(&conn, clients::REVOKE, [id]).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clients::Registry;

    #[test]
    fn a_deferred_commit_error_must_not_acknowledge_revocation() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(clients::SCHEMA).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;
            INSERT INTO mcp_clients VALUES ('example',1,'{}');
            CREATE TABLE referenced(id TEXT REFERENCES mcp_clients(token_id) DEFERRABLE INITIALLY DEFERRED);
            INSERT INTO referenced VALUES ('example');").unwrap();
        assert!(changed(&conn, clients::REVOKE, ["example"]).is_err());
        assert_eq!(
            conn.query_row("SELECT count(*) FROM mcp_clients", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn client_capacity_expiry_and_failed_persistence_never_issue_unregistered_bearers() {
        let path =
            std::env::temp_dir().join(format!("orch-clients-{}.db", NativeClock.random_hex(12)));
        let (hub, ..) = open_native_engine(&path, "fixture-registry-master-key").unwrap();
        let req = CreateMcpShareTokenRequest {
            label: "client".into(),
            scopes: vec![McpTokenScope::TasksRead],
            ttl_secs: 60,
        };
        let db = &hub.storage;
        for n in 0..128 {
            let registration = McpClient {
                token_id: format!("mcp_{n:032x}"),
                label: "fixture".into(),
                scopes: req.scopes.clone(),
                expires_at_ms: now_ms() + 60000,
            };
            assert!(db.register_client(&registration, now_ms()).unwrap());
        }
        assert!(matches!(
            hub.create_mcp_share_token(req.clone()),
            Err(clients::ClientError::Full)
        ));
        assert_eq!(hub.mcp_clients().unwrap().len(), 128);
        db.writer
            .lock()
            .unwrap()
            .execute("UPDATE mcp_clients SET expires_at_ms=1", [])
            .unwrap();
        let issued = hub.create_mcp_share_token(req.clone()).unwrap();
        assert_eq!(hub.mcp_clients().unwrap(), vec![McpClient::from(&issued)]);
        let conn = db.writer.lock().unwrap();
        let data: String = conn
            .query_row("SELECT metadata FROM mcp_clients", [], |r| r.get(0))
            .unwrap();
        assert!(!data.contains("orch_mcp_"));
        conn.execute_batch("CREATE TRIGGER reject_client BEFORE INSERT ON mcp_clients BEGIN SELECT RAISE(ABORT,'fixture'); END").unwrap();
        drop(conn);
        assert!(matches!(
            hub.create_mcp_share_token(req),
            Err(clients::ClientError::Unavailable)
        ));
        assert!(hub.verify_mcp_bearer(&issued.mcp_token, "admin").is_some());
        let conn = db.writer.lock().unwrap();
        verify_archive(&conn).unwrap();
        conn.execute(
            "UPDATE mcp_clients SET metadata=json_set(metadata,'$.scopes',json('[]'))",
            [],
        )
        .unwrap();
        assert!(verify_archive(&conn).is_err());
        drop(conn);
        assert!(hub.mcp_clients().is_err());
        assert!(hub.verify_mcp_bearer(&issued.mcp_token, "admin").is_none());
    }
}
