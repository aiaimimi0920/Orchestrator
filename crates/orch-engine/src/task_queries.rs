//! SQLite read paths shared by the native daemon and the Durable Object.
//! Keep the FIFO tie-breaker stable across updates, including when a page's
//! last task has already left the queue. Tasks are updated in place by ID.
use orch_protocol::{TaskRecord, TaskState};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct CancelTreeRow {
    pub task_id: String,
    pub state: TaskState,
    pub assigned_node_id: Option<String>,
    pub created_at_ms: u64,
    pub turn_count: u32,
    pub retry_count: u32,
    pub session_id: Option<String>,
    pub parent_task_id: Option<String>,
    pub title: String,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ActionableDependentRow {
    pub record_json: String,
    pub failed_upstream_id: Option<String>,
}

pub fn decode_cancel_tree_row(raw: &str) -> Result<CancelTreeRow, String> {
    serde_json::from_str(raw).map_err(|_| "inconsistent cancellation record".into())
}

pub fn decode_actionable_dependent(raw: &str) -> Result<(TaskRecord, Option<String>), String> {
    let row: ActionableDependentRow = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    Ok((decode_task(&row.record_json)?, row.failed_upstream_id))
}

pub fn decode_task(raw: &str) -> Result<TaskRecord, String> {
    let mut task: TaskRecord = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    task.redact_grants();
    Ok(task)
}

pub fn encode_task_to(buf: &mut Vec<u8>, task: &TaskRecord) -> Result<(), String> {
    if task
        .granted_leases
        .iter()
        .any(|g| !g.credential_value.is_empty())
    {
        return Err("refusing to persist task delivery credentials".into());
    }
    serde_json::to_writer(buf, task).map_err(|e| e.to_string())
}

pub fn encode_task(task: &TaskRecord) -> Result<String, String> {
    let mut buf = Vec::with_capacity(512);
    encode_task_to(&mut buf, task)?;
    String::from_utf8(buf).map_err(|e| e.to_string())
}

pub const FIFO_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS idx_tasks_fifo ON tasks(state, assigned_node_id, created_at_ms)";
pub const STATE_UPDATED_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS idx_tasks_state_updated ON tasks(state, updated_at_ms DESC, task_id ASC)";
pub const STATE_CREATED_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS idx_tasks_state_created ON tasks(state, created_at_ms DESC, task_id ASC)";
pub const WORKFLOW_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS idx_tasks_workflow ON tasks(workflow_id) WHERE workflow_id IS NOT NULL";
pub const WORKFLOW_TASKS: &str = "SELECT record_json AS json_col FROM tasks WHERE workflow_id = ?1";

// Admission commits runnable roots as unassigned, without a route. Ordinary
// parking and routing both populate score_breakdown. Do not repeatedly scan
// parked work (possibly incompatible with every connected worker).
macro_rules! unrouted {
    () => {
        "state='queued' AND assigned_node_id IS NULL
         AND (task_id GLOB 'task_s*' OR workflow_id IS NOT NULL)
         AND json_extract(record_json,'$.score_breakdown') IS NULL"
    };
}
pub const UNROUTED_INDEX: &str = concat!(
    "CREATE INDEX IF NOT EXISTS idx_initial_route ON tasks(created_at_ms) WHERE ",
    unrouted!()
);
pub const UNROUTED: &str = concat!(
    "SELECT task_id AS json_col FROM tasks WHERE ",
    unrouted!(),
    " ORDER BY created_at_ms,rowid LIMIT 64"
);

// A failed cascade can leave no live owner or in-flight task. Detect only
// actionable blocked rows, without decoding payloads on every maintenance tick.
pub const DEPENDENT_INDEX: &str = "CREATE INDEX IF NOT EXISTS idx_task_deps_down
    ON task_deps(downstream_task_id,upstream_task_id)";
pub const DAG_REPAIR_VIEW: &str = "CREATE VIEW IF NOT EXISTS orch_dag_repair AS
    SELECT t.task_id FROM tasks t WHERE t.state='blocked_by_dependencies' AND (
      EXISTS (SELECT 1 FROM task_deps d JOIN tasks p ON p.task_id=d.upstream_task_id
              WHERE d.downstream_task_id=t.task_id AND p.state IN ('failed','cancelled'))
      OR NOT EXISTS (
        SELECT 1 FROM task_deps d LEFT JOIN tasks p ON p.task_id=d.upstream_task_id
        WHERE d.downstream_task_id=t.task_id AND p.state IS NOT 'succeeded')
    )";
pub const DAG_REPAIR_PENDING: &str = "SELECT task_id AS json_col FROM orch_dag_repair LIMIT 1";
pub const ACTIONABLE_DEPENDENTS: &str = "SELECT json_object(
        'record_json', t.record_json,
        'failed_upstream_id', (
            SELECT u.upstream_task_id FROM task_deps u
            JOIN tasks p ON p.task_id = u.upstream_task_id
            WHERE u.downstream_task_id = t.task_id AND p.state IN ('failed', 'cancelled')
            LIMIT 1
        )
     ) AS json_col
     FROM task_deps d
     JOIN tasks t ON t.task_id = d.downstream_task_id
     WHERE d.upstream_task_id = ?1 AND t.state = 'blocked_by_dependencies'
       AND (?2 != 'succeeded'
            OR EXISTS (
                SELECT 1 FROM task_deps u JOIN tasks p ON p.task_id = u.upstream_task_id
                WHERE u.downstream_task_id = t.task_id AND p.state IN ('failed', 'cancelled')
            )
            OR NOT EXISTS (
                SELECT 1 FROM task_deps u LEFT JOIN tasks p ON p.task_id = u.upstream_task_id
                WHERE u.downstream_task_id = t.task_id AND p.state IS NOT 'succeeded'
            ))";

// Reservations and state transitions must not be separate commits. Project the
// count from the FIFO covering index alongside raw profile_json so SQLite never
// parses/re-serializes JSON on every node read.
pub const NODE_AUTH_RAW: &str = "SELECT token_sha256, profile_json FROM nodes WHERE node_id=?1";
pub const NODE_AUTH: &str = "SELECT token_sha256, profile_json,
    (SELECT count(*) FROM tasks
     WHERE state IN ('dispatched','running') AND assigned_node_id=nodes.node_id) AS active_cnt
    FROM nodes WHERE node_id=?1";
pub fn node_profiles(online_only: bool) -> &'static str {
    if online_only {
        "SELECT n.profile_json, COALESCE(a.active_cnt, 0) AS active_cnt
         FROM nodes n
         LEFT JOIN (
             SELECT assigned_node_id, COUNT(*) AS active_cnt
             FROM tasks
             WHERE state IN ('dispatched','running') AND assigned_node_id IS NOT NULL
             GROUP BY assigned_node_id
         ) a ON a.assigned_node_id = n.node_id
         WHERE n.online=1 ORDER BY n.node_id"
    } else {
        "SELECT n.profile_json, COALESCE(a.active_cnt, 0) AS active_cnt
         FROM nodes n
         LEFT JOIN (
             SELECT assigned_node_id, COUNT(*) AS active_cnt
             FROM tasks
             WHERE state IN ('dispatched','running') AND assigned_node_id IS NOT NULL
             GROUP BY assigned_node_id
         ) a ON a.assigned_node_id = n.node_id
         ORDER BY n.node_id"
    }
}

pub fn decode_node_profile(
    raw: &str,
    active_cnt: i64,
) -> Result<orch_protocol::NodeProfile, String> {
    let mut profile: orch_protocol::NodeProfile =
        serde_json::from_str(raw).map_err(|e| e.to_string())?;
    profile.metrics.active_tasks = u32::try_from(active_cnt.max(0)).unwrap_or(u32::MAX);
    Ok(profile)
}

pub fn event_rows(tail: bool) -> &'static str {
    if tail {
        "SELECT * FROM (SELECT seq,timestamp_ms,stream,message FROM task_events
         WHERE task_id=?1 AND seq>?2 ORDER BY seq DESC LIMIT ?3) ORDER BY seq ASC"
    } else {
        "SELECT seq,timestamp_ms,stream,message FROM task_events
         WHERE task_id=?1 AND seq>?2 ORDER BY seq ASC LIMIT ?3"
    }
}
pub const TRIM_EVENTS: &str = "DELETE FROM task_events WHERE task_id=?1 AND seq<=COALESCE(
    CASE WHEN (SELECT max(seq) - min(seq) FROM task_events WHERE task_id=?1) >= ?2
         THEN (SELECT seq FROM task_events WHERE task_id=?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)
         ELSE 0 END, 0)";

// Project only the matching node, including for large task payloads. Both
// attempt parameters are NULL for older nodes; missing counters default to 0.
pub const ASSIGNMENT: &str = "SELECT assigned_node_id AS json_col FROM tasks
     WHERE task_id=?1 AND assigned_node_id=?2
       AND ((?3 IS NULL AND json_extract(record_json,'$.req.payload.session_mode') IS NOT 'herdr_interactive')
                OR (coalesce(json_extract(record_json,'$.session.turn_count'),0)=?3
                       AND coalesce(json_extract(record_json,'$.retry_count'),0)=?4))";
pub const FIFO_FIRST_PAGE: &str = "SELECT record_json AS json_col FROM tasks
     WHERE state = ?1 AND assigned_node_id IS ?2
     ORDER BY created_at_ms, rowid LIMIT ?3";
pub const FIFO_PAGE: &str = "SELECT record_json AS json_col FROM tasks
     WHERE state = ?1 AND assigned_node_id IS ?2
       AND (created_at_ms, rowid) > (?3, (SELECT rowid FROM tasks WHERE task_id = ?4))
     ORDER BY created_at_ms, rowid LIMIT ?5";

// Older submissions validated a trimmed parent ID but persisted the original.
pub const PARENT_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(
        trim(json_extract(record_json,'$.req.parent_task_id'),char(9,10,11,12,13,32)), created_at_ms)";
pub const CHILDREN: &str = "SELECT json_object(
        'task_id', task_id, 'title', json_extract(record_json,'$.req.title'),
        'state', state, 'assigned_node_id', assigned_node_id, 'updated_at_ms', updated_at_ms
     ) AS json_col FROM tasks
     WHERE trim(json_extract(record_json,'$.req.parent_task_id'),char(9,10,11,12,13,32)) = ?1
     ORDER BY created_at_ms, rowid LIMIT 100";

// Cancellation traverses through completed ancestors too. UNION deduplicates
// IDs and terminates even if a legacy record contains a parent cycle.
macro_rules! tree_ids {
    ($root:literal) => {
        concat!("WITH RECURSIVE tree(id) AS (
            SELECT ", $root, "
            UNION
            SELECT t.task_id FROM tree JOIN tasks t
              ON trim(json_extract(t.record_json,'$.req.parent_task_id'),char(9,10,11,12,13,32)) = tree.id
         ) SELECT id AS json_col FROM tree")
    };
}
pub const TASK_TREE: &str = tree_ids!("?1");
pub const TASK_TREE_CANCEL_ROWS: &str = "WITH RECURSIVE tree(id) AS (
        SELECT ?1
        UNION
        SELECT t.task_id FROM tree JOIN tasks t
          ON trim(json_extract(t.record_json,'$.req.parent_task_id'),char(9,10,11,12,13,32)) = tree.id
     )
     SELECT CASE
       WHEN t.task_id IS NOT NULL
         AND json_valid(t.record_json) = 1
         AND t.task_id = json_extract(t.record_json, '$.task_id')
         AND t.state = json_extract(t.record_json, '$.state')
         AND t.assigned_node_id IS json_extract(t.record_json, '$.assigned_node_id')
         AND t.created_at_ms = json_extract(t.record_json, '$.created_at_ms')
         AND json_type(t.record_json, '$.req.title') = 'text'
       THEN json_object(
         'task_id', t.task_id,
         'state', t.state,
         'assigned_node_id', t.assigned_node_id,
         'created_at_ms', t.created_at_ms,
         'turn_count', coalesce(json_extract(t.record_json, '$.session.turn_count'), 0),
         'retry_count', coalesce(json_extract(t.record_json, '$.retry_count'), 0),
         'session_id', json_extract(t.record_json, '$.session.session_id'),
         'parent_task_id', json_extract(t.record_json, '$.req.parent_task_id'),
         'title', json_extract(t.record_json, '$.req.title'),
         'summary', json_extract(t.record_json, '$.summary')
       )
       ELSE 'invalid'
     END AS json_col
     FROM tree LEFT JOIN tasks t ON t.task_id = tree.id";

// One statement on either host. Reuse the indexed walk instead of binding a
// potentially enormous JSON array of task bodies. The engine holds the host
// scheduling guard across planning and commit. Reject silent skipped writes.
pub const CANCEL_VIEW: &str = "CREATE VIEW IF NOT EXISTS orch_cancel_tree_v1
    (root_id, stamp, expected) AS SELECT task_id, updated_at_ms, NULL FROM tasks WHERE 0";
pub const CANCEL_TRIGGER: &str = concat!(
    "CREATE TRIGGER IF NOT EXISTS orch_apply_cancel_tree_v1
     INSTEAD OF INSERT ON orch_cancel_tree_v1 BEGIN
        UPDATE tasks SET state='cancelled', updated_at_ms=NEW.stamp,
          record_json=json_set(json_remove(
            CASE
              WHEN task_id<>NEW.root_id THEN json_set(record_json,'$.summary',
                'Cancelled: parent task '''||NEW.root_id||''' was cancelled')
              WHEN state='awaiting_input' THEN json_set(record_json,'$.summary',
                'Cancelled while awaiting operator input')
              ELSE record_json
            END, '$.session.pending_question'),
            '$.state','cancelled','$.updated_at_ms',NEW.stamp)
        WHERE task_id IN (", tree_ids!("NEW.root_id"), ")
          AND state IN ('blocked_by_dependencies','awaiting_approval','awaiting_input','queued','dispatched','running')
          AND state=json_extract(record_json,'$.state')
          AND task_id=json_extract(record_json,'$.task_id')
          AND assigned_node_id IS json_extract(record_json,'$.assigned_node_id')
          AND created_at_ms=json_extract(record_json,'$.created_at_ms');
        SELECT RAISE(ABORT,'incomplete cancellation') WHERE changes()<>NEW.expected;
     END"
);
// The DO binds JavaScript numbers as REAL even for SqlStorageValue::Integer.
// View inputs lack table affinity, so json_set would store a float that
// TaskRecord::updated_at_ms cannot deserialize as u64.
pub const CANCEL_APPLY: &str =
    "INSERT INTO orch_cancel_tree_v1(root_id,stamp,expected) VALUES (?1,CAST(?2 AS INTEGER),?3)";
