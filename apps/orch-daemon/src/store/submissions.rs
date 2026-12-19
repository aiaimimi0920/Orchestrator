use super::*;
use orch_engine::submission::{self, Binding};
use orch_engine::task_queries::encode_task;
use orch_engine::workflow_submission as dag;

fn present(conn: &Connection, table: &str, orphan: &str) -> Result<bool> {
    let found = conn
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1")?
        .exists([table])?;
    if !found {
        anyhow::ensure!(
            !conn.prepare(orphan)?.exists([])?,
            "missing submission registry: {table}"
        );
    }
    Ok(found)
}

pub(super) fn initialize(conn: &Connection) -> Result<()> {
    present(conn, "task_submissions", submission::HAS_KEYED_TASKS)?;
    present(conn, "workflow_submissions", dag::HAS_KEYED_TASKS)?;
    for ddl in [
        submission::SCHEMA,
        submission::VIEW,
        submission::TRIGGER,
        dag::SCHEMA,
        dag::VIEW,
        dag::TRIGGER,
        dag::CHECK_VIEW,
    ] {
        conn.execute_batch(ddl)?;
    }
    Ok(())
}

pub(super) fn verify_archive(conn: &Connection) -> Result<()> {
    if present(conn, "task_submissions", submission::HAS_KEYED_TASKS)? {
        anyhow::ensure!(
            !conn.prepare(submission::INCONSISTENT)?.exists([])?,
            "inconsistent task submission registry"
        );
    }
    if present(conn, "workflow_submissions", dag::HAS_KEYED_TASKS)? {
        let current = conn
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='orch_incomplete_workflows_v2'")?
            .exists([])?;
        let check = if current {
            dag::INCONSISTENT
        } else {
            dag::LEGACY_INCONSISTENT
        };
        anyhow::ensure!(
            !conn.prepare(check)?.exists([])?,
            "inconsistent workflow submission registry"
        );
    }
    Ok(())
}

impl dag::Store for SqliteHubStorage {
    fn workflow_binding(&self, key: &str) -> Result<Option<dag::Binding>, String> {
        let conn = self.pick_reader();
        conn.prepare_cached(dag::READ)
            .and_then(|mut stmt| {
                stmt.query_row([key], |r| {
                    Ok(dag::Binding {
                        request_digest: r.get(0)?,
                        workflow_id: r.get(1)?,
                        workflow_name: r.get(2)?,
                        steps_json: r.get(3)?,
                        step_count: r.get(4)?,
                    })
                })
                .optional()
            })
            .map_err(|e| e.to_string())
    }

    fn accept_workflow(&self, batch: dag::Batch) -> Result<(), String> {
        let b = batch.binding;
        let conn = self.writer.lock().expect("sqlite writer lock");
        conn.prepare_cached(dag::INSERT)
            .and_then(|mut stmt| {
                stmt.execute([
                    batch.key,
                    b.request_digest,
                    b.workflow_id,
                    b.workflow_name,
                    b.steps_json,
                    batch.records,
                    batch.edges,
                ])
            })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

impl submission::Store for SqliteHubStorage {
    fn submission(&self, key: &str) -> Result<Option<Binding>, String> {
        let conn = self.pick_reader();
        conn.prepare_cached(submission::READ)
            .and_then(|mut stmt| {
                stmt.query_row([key], |r| {
                    Ok(Binding {
                        request_digest: r.get(0)?,
                        task_id: r.get(1)?,
                    })
                })
                .optional()
            })
            .map_err(|e| e.to_string())
    }

    fn accept(&self, key: &str, digest: &str, task: &TaskRecord) -> Result<(), String> {
        let record = encode_task(task)?;
        let conn = self.writer.lock().expect("sqlite writer lock");
        conn.prepare_cached(submission::INSERT)
            .and_then(|mut stmt| stmt.execute([key, digest, &record]))
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
#[test]
fn legacy_view_is_accepted_for_old_archives_and_superseded_on_upgrade() {
    let (hub, ..) = open_native_engine(":memory:", "fixture-archive-mcp").unwrap();
    let conn = hub.storage.writer.lock().unwrap();
    let old = dag::CHECK_VIEW
        .replace(
            "orch_incomplete_workflows_v2",
            "orch_incomplete_workflows_v1",
        )
        .replace("NOT IN (32,64)", "<>32");
    conn.execute_batch("DROP VIEW orch_incomplete_workflows_v2")
        .unwrap();
    conn.execute_batch(&old).unwrap();
    verify_archive(&conn).unwrap();
    initialize(&conn).unwrap();
    // Both definitions are now present. Version 1 rejects the derived key.
    conn.execute_batch("INSERT INTO tasks VALUES('task_w1','queued',NULL,'wf_s1',
        '{\"workflow_id\":\"wf_s1\",\"task_id\":\"task_w1\",\"state\":\"queued\",\"req\":{\"depends_on\":[]}}',1,1);
        INSERT INTO workflow_submissions VALUES(lower(hex(randomblob(32))),lower(hex(randomblob(32))),
        'wf_s1','fixture','[[\"first\",\"task_w1\"]]',1)").unwrap();
    assert!(conn
        .prepare(dag::LEGACY_INCONSISTENT)
        .unwrap()
        .exists([])
        .unwrap());
    verify_archive(&conn).unwrap();
    conn.execute(
        "UPDATE workflow_submissions SET submission_key=submission_key||char(0)",
        [],
    )
    .unwrap();
    assert!(verify_archive(&conn).is_err());
}
