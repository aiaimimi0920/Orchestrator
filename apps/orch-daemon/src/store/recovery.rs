use super::*;
use anyhow::ensure;

/// Called under the scheduling guard. Once the online bit has been cleared
/// the stale-node reaper alone cannot retry a partial disconnect. Consult
/// the current socket generation, not a stale list of failed node IDs.
pub(crate) fn repair_pending(engine: &NativeHubEngine) -> Result<()> {
    let owners = {
        let conn = engine.storage.pick_reader();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT assigned_node_id FROM tasks
             WHERE state IN ('dispatched','running') AND assigned_node_id IS NOT NULL",
        )?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ids
    };
    for id in owners {
        if !engine.signals.is_node_connected(&id) {
            engine.signals.remove(&id);
            engine
                .handle_node_disconnect(&id)
                .map_err(anyhow::Error::msg)?;
        }
    }
    // Drop the read lock before walking the graph.
    let pending = engine
        .storage
        .pick_reader()
        .prepare_cached(orch_engine::task_queries::DAG_REPAIR_PENDING)?
        .exists([])?;
    if pending {
        engine
            .reconcile_blocked_steps()
            .map_err(anyhow::Error::msg)?;
    }
    let unrouted = {
        let conn = engine.storage.pick_reader();
        let mut stmt = conn.prepare_cached(orch_engine::task_queries::UNROUTED)?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ids
    };
    engine
        .recover_admissions(unrouted)
        .map_err(anyhow::Error::msg)?;
    Ok(())
}

/// Read-only preflight for the archive. A physical integrity check alone
/// cannot prove these rows can be recovered or even decoded by this build.
pub(super) fn verify_records(conn: &Connection) -> Result<()> {
    submissions::verify_archive(conn)?;
    let mut nodes = conn.prepare("SELECT node_id,online,profile_json FROM nodes")?;
    let mut rows = nodes.query([])?;
    while let Some(row) = rows.next()? {
        let profile: NodeProfile = serde_json::from_str(&row.get::<_, String>(2)?)
            .map_err(|_| anyhow::anyhow!("invalid node profile"))?;
        ensure!(
            profile.node_id == row.get::<_, String>(0)?
                && i64::from(profile.online) == row.get::<_, i64>(1)?,
            "inconsistent node profile"
        );
    }

    let mut tasks = conn.prepare(
        "SELECT task_id,state,assigned_node_id,workflow_id,
        record_json,created_at_ms,updated_at_ms FROM tasks",
    )?;
    let mut rows = tasks.query([])?;
    let mut dependency = conn.prepare(
        "SELECT 1 FROM task_deps d JOIN tasks t ON t.task_id=d.upstream_task_id
        WHERE d.upstream_task_id=?1 AND d.downstream_task_id=?2",
    )?;
    while let Some(row) = rows.next()? {
        let t = orch_engine::task_queries::decode_task(&row.get::<_, String>(4)?)
            .map_err(|_| anyhow::anyhow!("invalid task record"))?;
        ensure!(
            t.task_id == row.get::<_, String>(0)?
                && t.state.as_str() == row.get::<_, String>(1)?
                && t.assigned_node_id == row.get::<_, Option<String>>(2)?
                && t.workflow_id == row.get::<_, Option<String>>(3)?
                && t.created_at_ms == row.get::<_, u64>(5)?
                && t.updated_at_ms == row.get::<_, u64>(6)?,
            "inconsistent task record"
        );
        if matches!(t.state, TaskState::Dispatched | TaskState::Running) {
            ensure!(
                t.assigned_node_id.as_ref().is_some_and(|s| !s.is_empty()),
                "unowned active task"
            );
        }
        if t.state == TaskState::BlockedByDependencies {
            ensure!(
                t.assigned_node_id.is_none() && !t.req.depends_on.is_empty(),
                "invalid blocked task"
            );
            for id in &t.req.depends_on {
                ensure!(
                    dependency.exists(params![id, t.task_id])?,
                    "missing upstream task or dependency edge"
                );
            }
        }
    }
    Ok(())
}

/// Disk state survives an abrupt stop, sockets do not. Mark all owners
/// offline *before* evaluating retry routes, including in an interrupted
/// previous recovery. Never dispatch against a persisted online bit.
pub(super) fn reconcile(engine: &NativeHubEngine) -> Result<()> {
    let storage = &engine.storage;
    let owners = {
        let mut conn = storage.writer.lock().expect("sqlite writer lock");
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE nodes SET online=0,
            profile_json=json_set(profile_json,'$.online',json('false'),'$.metrics.active_tasks',0)
            WHERE online=1",
            [],
        )?;
        let ids = tx
            .prepare(
                "SELECT DISTINCT assigned_node_id FROM tasks
            WHERE state IN ('dispatched','running') AND assigned_node_id IS NOT NULL
            ORDER BY assigned_node_id",
            )?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        tx.commit()?;
        storage.refresh_atomic_node_counts_on(&conn);
        ids
    };
    for id in owners {
        engine
            .handle_node_disconnect(&id)
            .map_err(anyhow::Error::msg)?;
    }
    engine.reconcile_blocked_steps().map_err(anyhow::Error::msg)
}
