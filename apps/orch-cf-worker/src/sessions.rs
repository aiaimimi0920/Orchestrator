use super::*;
mod maintenance;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub(super) struct WsNodeAttachment {
    node_id: Option<String>,
    // Old attachments deserialize, but must reconnect rather than gain ownership.
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    auth_deadline_ms: Option<u64>,
    #[serde(default)]
    attempt_version: u16,
}

type SocketBuckets = std::collections::HashMap<String, Vec<(String, WebSocket)>>;

pub(super) struct DoHibernatedSignals<'a> {
    state: &'a State,
    sockets: RefCell<Option<SocketBuckets>>,
    owners: RefCell<std::collections::HashMap<String, Option<String>>>,
}

impl<'a> DoHibernatedSignals<'a> {
    pub(super) fn new(state: &'a State) -> Self {
        Self {
            state,
            sockets: RefCell::new(None),
            owners: RefCell::new(std::collections::HashMap::new()),
        }
    }

    fn reset_node_owner(&self, node_id: &str, owner: Option<String>) {
        *self.sockets.borrow_mut() = None;
        self.owners.borrow_mut().insert(node_id.to_owned(), owner);
    }

    fn owner(&self, node_id: &str) -> Result<Option<String>> {
        if let Some(cached) = self.owners.borrow().get(node_id) {
            return Ok(cached.clone());
        }
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(
                "SELECT session_id AS json_col FROM node_sessions WHERE node_id=?1",
                vec![SqlStorageValue::String(node_id.into())],
            )?
            .to_array()?;
        let found = rows.into_iter().next().map(|r| r.json_col);
        self.owners
            .borrow_mut()
            .insert(node_id.to_owned(), found.clone());
        Ok(found)
    }

    fn find_ws(&self, node_id: &str) -> Option<WebSocket> {
        let owner = self.owner(node_id).ok()??;
        let mut cache = self.sockets.borrow_mut();
        let map = cache.get_or_insert_with(|| {
            let mut m: SocketBuckets = std::collections::HashMap::new();
            for ws in self.state.get_websockets() {
                if let Some(a) = ws
                    .deserialize_attachment::<WsNodeAttachment>()
                    .ok()
                    .flatten()
                {
                    if a.attempt_version == TASK_ATTEMPT_VERSION {
                        if let (Some(nid), Some(sid)) = (a.node_id, a.session_id) {
                            m.entry(nid).or_default().push((sid, ws));
                        }
                    }
                }
            }
            m
        });
        map.get(node_id)?
            .iter()
            .find(|(sid, _)| *sid == owner)
            .map(|(_, ws)| ws.clone())
    }
}

impl NodeSignalSink for DoHibernatedSignals<'_> {
    fn is_node_connected(&self, node_id: &str) -> bool {
        self.find_ws(node_id).is_some()
    }
    fn send_to_node(&self, node_id: &str, frame: HubToNodeFrame) -> bool {
        self.find_ws(node_id)
            .is_some_and(|ws| ws.send(&frame).is_ok())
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
            if att.attempt_version != TASK_ATTEMPT_VERSION {
                self.finish_session(&ws)?;
                return ws.close(Some(NODE_FRAME_REJECTED), Some(NODE_UPGRADE_REASON));
            }
            if att.session_id.is_none() || engine.signals.owner(&id)? != att.session_id {
                return ws.close(Some(4000), Some("session revoked"));
            }
            if engine.handle_node_frame(&id, frame).is_err() {
                self.finish_session(&ws)?;
                return ws.close(Some(NODE_FRAME_REJECTED), Some("node frame rejected"));
            }
            return Ok(());
        }
        if att
            .auth_deadline_ms
            .is_none_or(|t| engine.clock.now_ms() >= t)
        {
            return ws.close(Some(4000), Some("authentication timeout"));
        }
        let NodeToHubFrame::Authenticate {
            attempt_version,
            node_id,
            node_token,
            profile,
        } = frame
        else {
            return ws.close(Some(NODE_FRAME_REJECTED), Some("authentication required"));
        };
        if attempt_version != TASK_ATTEMPT_VERSION {
            return ws.close(Some(NODE_FRAME_REJECTED), Some(NODE_UPGRADE_REASON));
        }
        match engine.node_credentials_match(&node_id, &node_token, &profile) {
            Ok(true) => {}
            Ok(false) => {
                return ws.close(Some(NODE_FRAME_REJECTED), Some("invalid node credentials"))
            }
            Err(_) => return ws.close(Some(4000), Some("node verification unavailable")),
        }
        self.revoke_sessions(&node_id, true)?;
        engine.signals.reset_node_owner(&node_id, None);
        engine
            .handle_node_disconnect(&node_id)
            .map_err(Error::RustError)?;
        let session = engine.clock.random_hex(16);
        ws.serialize_attachment(WsNodeAttachment {
            node_id: Some(node_id.clone()),
            session_id: Some(session.clone()),
            auth_deadline_ms: None,
            attempt_version,
        })?;
        self.state.storage().sql().exec(
            "INSERT INTO node_sessions (node_id,session_id) VALUES (?1,?2)",
            vec![
                SqlStorageValue::String(node_id.clone()),
                SqlStorageValue::String(session.clone()),
            ],
        )?;
        engine.signals.reset_node_owner(&node_id, Some(session));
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
            ..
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
