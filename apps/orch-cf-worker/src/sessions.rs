use super::*;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub(super) struct WsNodeAttachment {
    node_id: Option<String>,
    // Old attachments deserialize, but must reconnect rather than gain ownership.
    #[serde(default)]
    session_id: Option<String>,
}

pub(super) struct DoHibernatedSignals<'a> {
    pub(super) state: &'a State,
}

impl DoHibernatedSignals<'_> {
    fn owner(&self, node_id: &str) -> Result<Option<String>> {
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT session_id AS json_col FROM node_sessions WHERE node_id=?1",
                vec![SqlStorageValue::String(node_id.into())],
            )?
            .to_array()?;
        Ok(rows.into_iter().next().map(|r| r.json_col))
    }

    fn find_ws(&self, node_id: &str) -> Option<WebSocket> {
        let owner = self.owner(node_id).ok()??;
        self.state.get_websockets().into_iter().find(|ws| {
            ws.deserialize_attachment::<WsNodeAttachment>()
                .ok()
                .flatten()
                .is_some_and(|a| {
                    a.node_id.as_deref() == Some(node_id) && a.session_id.as_ref() == Some(&owner)
                })
        })
    }
}

impl NodeSignalSink for DoHibernatedSignals<'_> {
    fn is_node_connected(&self, node_id: &str) -> bool {
        self.find_ws(node_id).is_some()
    }
    fn send_to_node(&self, node_id: &str, frame: &HubToNodeFrame) -> bool {
        self.find_ws(node_id)
            .is_some_and(|ws| ws.send(frame).is_ok())
    }
}

impl HubCoordinatorDo {
    pub(super) fn revoke_sessions(&self, id: &str, superseded: bool) -> Result<()> {
        // Fence first. Closing a socket alone does not discard already queued events.
        self.state.storage().sql().exec(
            "DELETE FROM node_sessions WHERE node_id=?1",
            vec![SqlStorageValue::String(id.into())],
        )?;
        for ws in self.state.get_websockets() {
            if ws
                .deserialize_attachment::<WsNodeAttachment>()?
                .is_some_and(|a| a.node_id.as_deref() == Some(id))
            {
                let _ = ws.close(
                    Some(if superseded {
                        NODE_SESSION_REPLACED
                    } else {
                        4000
                    }),
                    Some("session revoked"),
                );
            }
        }
        Ok(())
    }

    pub(super) fn process_socket_frame(&self, ws: WebSocket, frame: NodeToHubFrame) -> Result<()> {
        let att: WsNodeAttachment = ws.deserialize_attachment()?.unwrap_or_default();
        let engine = self.make_engine().map_err(Error::RustError)?;
        if let Some(id) = att.node_id {
            if att.session_id.is_none() || engine.signals.owner(&id)? != att.session_id {
                return ws.close(Some(4000), Some("session revoked"));
            }
            if engine.handle_node_frame(&id, frame).is_err() {
                self.finish_session(&ws)?;
                return ws.close(Some(4001), Some("node frame rejected"));
            }
            return Ok(());
        }
        let NodeToHubFrame::Authenticate {
            node_id,
            node_token,
            profile,
        } = frame
        else {
            return ws.close(Some(4001), Some("authentication required"));
        };
        if engine
            .validate_node_credentials(&node_id, &node_token, &profile)
            .is_err()
        {
            return ws.close(Some(4001), Some("invalid node credentials"));
        }
        self.revoke_sessions(&node_id, true)?;
        engine
            .handle_node_disconnect(&node_id)
            .map_err(Error::RustError)?;
        let session = engine.clock.random_hex(16);
        ws.serialize_attachment(WsNodeAttachment {
            node_id: Some(node_id.clone()),
            session_id: Some(session.clone()),
        })?;
        self.state.storage().sql().exec(
            "INSERT INTO node_sessions (node_id,session_id) VALUES (?1,?2)",
            vec![
                SqlStorageValue::String(node_id.clone()),
                SqlStorageValue::String(session),
            ],
        )?;
        engine
            .mark_node_connected(*profile)
            .map_err(Error::RustError)?;
        if let Err(e) = ws.send(&HubToNodeFrame::Welcome {
            node_id: node_id.clone(),
            server_time_ms: engine.clock.now_ms(),
        }) {
            self.finish_session(&ws)?;
            return Err(e);
        }
        engine
            .flush_queued_tasks_for_node(&node_id)
            .map_err(Error::RustError)
    }

    pub(super) fn finish_session(&self, ws: &WebSocket) -> Result<()> {
        let Some(WsNodeAttachment {
            node_id: Some(id),
            session_id: Some(session),
        }) = ws.deserialize_attachment()?
        else {
            return Ok(());
        };
        let rows: Vec<SqlJsonRow> = self.state.storage().sql().exec(
            "DELETE FROM node_sessions WHERE node_id=?1 AND session_id=?2 RETURNING node_id AS json_col",
            vec![SqlStorageValue::String(id.clone()), SqlStorageValue::String(session)],
        )?.to_array()?;
        if !rows.is_empty() {
            self.make_engine()
                .map_err(Error::RustError)?
                .handle_node_disconnect(&id)
                .map_err(Error::RustError)?;
        }
        Ok(())
    }
}
