use super::*;
use orch_engine::retention;
use std::collections::BTreeSet;

const AUTH_MS: u64 = 10_000;
const SWEEP_MS: u64 = 60_000;

#[derive(Deserialize)]
struct NextExpiry {
    deadline: Option<i64>,
}

#[derive(Deserialize)]
struct Reservation {
    node_id: String,
    session_id: Option<String>,
    online: Option<i64>,
}

// Both a revoked session and a partially processed disconnect are recoverable
// from durable rows. A socket from an earlier generation is never the owner.
const RESERVATIONS: &str = "WITH ids(id) AS (
    SELECT node_id FROM node_sessions UNION SELECT node_id FROM nodes WHERE online=1
    UNION SELECT assigned_node_id FROM tasks WHERE state IN ('dispatched','running') AND assigned_node_id IS NOT NULL
) SELECT ids.id AS node_id,s.session_id,n.online FROM ids
  LEFT JOIN node_sessions s ON s.node_id=ids.id LEFT JOIN nodes n ON n.node_id=ids.id";

impl HubCoordinatorDo {
    pub(crate) async fn wake_by(&self, deadline: u64) -> Result<()> {
        let storage = self.state.storage();
        // get_alarm returns an absolute timestamp, set_alarm(i64) takes an offset.
        if storage
            .get_alarm()
            .await?
            .is_none_or(|t| t > deadline as i64)
        {
            storage
                .set_alarm(deadline.saturating_sub(EdgeClock.now_ms()) as i64)
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn arm_audit(&self) -> Result<()> {
        self.wake_by(EdgeClock.now_ms() + retention::LEASE_AUDIT_MS)
            .await
    }

    // Rejection and cancellation can commit upstream before a downstream
    // failure. A much later expiry alarm must not delay that repair.
    pub(crate) async fn arm_cascade(&self) -> Result<()> {
        if self.state.get_websockets().is_empty() {
            let blocked: Vec<SqlJsonRow> = self.state.storage().sql().exec(
                "SELECT task_id AS json_col FROM tasks WHERE state='blocked_by_dependencies' LIMIT 1",
                None,
            )?.to_array()?;
            if !blocked.is_empty() {
                self.wake_by(EdgeClock.now_ms() + 30_000).await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn arm_tool(&self, req: &JsonRpcRequest) -> Result<()> {
        if req.method == "tools/call" {
            match req.params["name"].as_str() {
                Some("accounts_acquire_lease") => self.arm_audit().await?,
                Some("tasks_approve" | "tasks_cancel") => self.arm_cascade().await?,
                Some("tasks_turn_action") => {
                    if matches!(
                        req.params["arguments"]["action"]["kind"].as_str(),
                        Some("approve" | "cancel")
                    ) {
                        self.arm_cascade().await?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn next_retention(&self, now: u64) -> Option<u64> {
        let sql = self.state.storage().sql();
        let arg = |value| vec![SqlStorageValue::Integer(value)];
        if let Err(tables) = retention::sweep(now, |query, cutoff| {
            sql.exec(query, arg(cutoff)).map(|_| ())
        }) {
            worker::console_warn!("orch_retention_failed: {}", tables);
            return Some(now + SWEEP_MS);
        }
        let next: Result<NextExpiry> = sql
            .exec(retention::NEXT, arg(retention::LEASE_AUDIT_MS as i64))
            .and_then(|rows| rows.one());
        match next {
            Ok(row) => row.deadline.map(|due| {
                // Drain a backlog in short batches, never an immediate loop.
                if due <= now as i64 {
                    now + 10_000
                } else {
                    due as u64
                }
            }),
            Err(_) => {
                worker::console_warn!("orch_retention_failed: deadline");
                Some(now + SWEEP_MS)
            }
        }
    }

    pub(crate) async fn accept_worker(&self) -> Result<Response> {
        let pair = WebSocketPair::new()?;
        let deadline = EdgeClock.now_ms() + AUTH_MS;
        self.wake_by(deadline).await?;
        pair.server.serialize_attachment(WsNodeAttachment {
            auth_deadline_ms: Some(deadline),
            ..Default::default()
        })?;
        self.state.accept_web_socket(&pair.server);
        Response::from_websocket(pair.client)
    }

    pub(crate) async fn maintain_sessions(&self) -> Result<()> {
        let engine = self.make_engine().map_err(Error::RustError)?;
        let now = engine.clock.now_ms();
        let mut next = self.next_retention(now);
        let mut live = BTreeSet::new();
        for ws in self.state.get_websockets() {
            let att: WsNodeAttachment = ws.deserialize_attachment()?.unwrap_or_default();
            if let (Some(id), Some(session)) = (att.node_id, att.session_id) {
                if att.attempt_version == TASK_ATTEMPT_VERSION {
                    live.insert((id, session));
                } else {
                    ws.close(Some(NODE_FRAME_REJECTED), Some(NODE_UPGRADE_REASON))?;
                }
            } else if let Some(deadline) = att.auth_deadline_ms.filter(|&t| t > now) {
                next = Some(next.unwrap_or(deadline).min(deadline));
            } else {
                ws.close(Some(4000), Some("authentication timeout"))?;
            }
        }

        let reservations: Vec<Reservation> = self
            .state
            .storage()
            .sql()
            .exec(RESERVATIONS, None)?
            .to_array()?;
        for row in reservations {
            if row.online == Some(1)
                && row
                    .session_id
                    .is_some_and(|session| live.contains(&(row.node_id.clone(), session)))
            {
                continue;
            }
            self.revoke_sessions(&row.node_id, false)?;
            engine
                .handle_node_disconnect(&row.node_id)
                .map_err(Error::RustError)?;
        }
        engine
            .reap_stale_nodes_with(90_000, |id| {
                self.revoke_sessions(id, false).map_err(|e| e.to_string())
            })
            .map_err(Error::RustError)?;
        // A retry may find that every reservation was already released by
        // the preceding invocation, but its DAG cascade did not commit.
        let pending: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(orch_engine::task_queries::DAG_REPAIR_PENDING, None)?
            .to_array()?;
        if !pending.is_empty() {
            engine.reconcile_blocked_steps().map_err(Error::RustError)?;
        }
        if !live.is_empty() {
            next = Some(next.unwrap_or(now + SWEEP_MS).min(now + SWEEP_MS));
        }
        if let Some(deadline) = next {
            self.wake_by(deadline).await?;
        }
        // Arm the next sweep before attempting a possibly faulty delivery.
        // Do not await between taking the fresh candidate list and routing.
        if !live.is_empty() {
            let unrouted: Vec<SqlJsonRow> = self
                .state
                .storage()
                .sql()
                .exec(orch_engine::task_queries::UNROUTED, None)?
                .to_array()?;
            engine
                .recover_admissions(unrouted.into_iter().map(|r| r.json_col))
                .map_err(Error::RustError)?;
        }
        Ok(())
    }
}
