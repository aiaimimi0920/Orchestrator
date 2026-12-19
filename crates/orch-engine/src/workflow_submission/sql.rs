//! A single INSERT is the admission boundary in both SQLite hosts. No network
//! delivery, leases or diagnostic writes are part of this statement.
use crate::{submission::Error, task_queries::encode_task_to};
use orch_protocol::TaskRecord;
use serde::Deserialize;
use std::collections::BTreeSet;

pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS workflow_submissions (
    submission_key TEXT NOT NULL PRIMARY KEY,
    request_digest TEXT NOT NULL,
    workflow_id TEXT NOT NULL UNIQUE,
    workflow_name TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    step_count INTEGER NOT NULL
)";
pub const VIEW: &str = "CREATE VIEW IF NOT EXISTS orch_submit_dag_v1
    (submission_key,request_digest,workflow_id,workflow_name,steps_json,records,edges)
    AS SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0";
pub const TRIGGER: &str = "CREATE TRIGGER IF NOT EXISTS orch_accept_dag_v1
    INSTEAD OF INSERT ON orch_submit_dag_v1 BEGIN
        INSERT INTO workflow_submissions
            (submission_key,request_digest,workflow_id,workflow_name,steps_json,step_count)
          SELECT NEW.submission_key,NEW.request_digest,NEW.workflow_id,NEW.workflow_name,
                 NEW.steps_json,json_array_length(NEW.records)
          WHERE NEW.submission_key<>'';
        INSERT INTO tasks(task_id,state,workflow_id,record_json,created_at_ms,updated_at_ms)
          SELECT json_extract(value,'$.task_id'),json_extract(value,'$.state'),NEW.workflow_id,
                 value,json_extract(value,'$.created_at_ms'),json_extract(value,'$.updated_at_ms')
          FROM json_each(NEW.records) ORDER BY key;
        INSERT INTO task_deps(upstream_task_id,downstream_task_id)
          SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(NEW.edges);
    END";
pub const INSERT: &str = "INSERT INTO orch_submit_dag_v1 VALUES (?1,?2,?3,?4,?5,?6,?7)";
pub const READ: &str = "SELECT request_digest,workflow_id,workflow_name,steps_json,step_count
    FROM workflow_submissions WHERE submission_key=?1";
pub const HAS_KEYED_TASKS: &str = "SELECT 1 FROM tasks WHERE task_id GLOB 'task_w*' LIMIT 1";

// Archive/strict-restore only. Both directions matter: losing the registry
// would allow a replay; losing part of the graph would yield a false receipt.
// v1 remains read-only for old archives. IF NOT EXISTS cannot update its
// 32-character predicate on a live database upgraded in place.
pub const CHECK_VIEW: &str = "CREATE VIEW IF NOT EXISTS orch_incomplete_workflows_v2 AS
    SELECT 1 AS broken FROM workflow_submissions s
    WHERE length(submission_key) NOT IN (32,64) OR instr(submission_key,char(0)) OR submission_key GLOB '*[^0-9a-f]*'
       OR length(request_digest)<>64 OR instr(request_digest,char(0)) OR request_digest GLOB '*[^0-9a-f]*'
       OR workflow_id NOT GLOB 'wf_s*' OR step_count NOT BETWEEN 1 AND 64
       OR json_type(steps_json)<>'array' OR json_array_length(steps_json)<>step_count
       OR (SELECT count(DISTINCT json_extract(value,'$[0]')) FROM json_each(steps_json))<>step_count
       OR (SELECT count(DISTINCT t.task_id) FROM json_each(s.steps_json) j
           JOIN tasks t ON t.task_id=json_extract(j.value,'$[1]')
           WHERE t.workflow_id=s.workflow_id AND t.task_id GLOB 'task_w*')<>step_count
    UNION ALL SELECT 1 FROM tasks t LEFT JOIN workflow_submissions s ON s.workflow_id=t.workflow_id
    WHERE t.task_id GLOB 'task_w*' AND (s.workflow_id IS NULL
        OR json_extract(t.record_json,'$.workflow_id') IS NOT t.workflow_id
        OR json_extract(t.record_json,'$.task_id') IS NOT t.task_id
        OR json_extract(t.record_json,'$.state') IS NOT t.state
        OR json_type(t.record_json,'$.req.depends_on') IS NOT 'array'
        OR NOT EXISTS (SELECT 1 FROM json_each(s.steps_json) WHERE json_extract(value,'$[1]')=t.task_id)
        OR EXISTS (SELECT 1 FROM json_each(t.record_json,'$.req.depends_on') dep
            LEFT JOIN tasks p ON p.task_id=dep.value
            LEFT JOIN task_deps e ON e.upstream_task_id=dep.value AND e.downstream_task_id=t.task_id
            WHERE p.task_id IS NULL OR e.downstream_task_id IS NULL)
        OR (SELECT count(DISTINCT value) FROM json_each(t.record_json,'$.req.depends_on'))
            <>(SELECT count(*) FROM task_deps WHERE downstream_task_id=t.task_id))";
pub const INCONSISTENT: &str = "SELECT broken FROM orch_incomplete_workflows_v2 LIMIT 1";
pub const LEGACY_INCONSISTENT: &str = "SELECT broken FROM orch_incomplete_workflows_v1 LIMIT 1";

#[derive(Clone, Deserialize)]
pub struct Binding {
    pub request_digest: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub steps_json: String,
    pub step_count: u32,
}

pub struct Batch {
    pub key: String,
    pub binding: Binding,
    pub records: String,
    pub edges: String,
}

impl Batch {
    pub(super) fn encode(
        registration: Option<(&str, String)>,
        workflow_id: String,
        workflow_name: String,
        plan: &[(String, TaskRecord)],
    ) -> Result<Self, Error> {
        let (key, request_digest) = registration.unwrap_or_default();
        if workflow_name.contains('\0') || plan.iter().any(|(name, _)| name.contains('\0')) {
            return Err(Error::Rejected("NUL in workflow name or step key".into()));
        }
        let mut steps = Vec::with_capacity(plan.len());
        let mut records = Vec::with_capacity(plan.len() * 512 + 2);
        records.push(b'[');
        // Avoid re-parsing a large payload for every dependency in SQLite.
        let mut edges = BTreeSet::new();
        for (name, task) in plan {
            if !steps.is_empty() {
                records.push(b',');
            }
            steps.push((name, &task.task_id));
            encode_task_to(&mut records, task).map_err(|_| Error::Unavailable)?;
            for id in &task.req.depends_on {
                edges.insert((id, &task.task_id));
            }
        }
        records.push(b']');
        let records = String::from_utf8(records).map_err(|_| Error::Unavailable)?;
        let edges = serde_json::to_string(&edges).map_err(|_| Error::Unavailable)?;
        let steps_json = serde_json::to_string(&steps).map_err(|_| Error::Unavailable)?;
        // Reserve headroom under the DO's 2 MiB limit, including for later
        // assignment, lease metadata and session updates to individual rows.
        if records.len() + edges.len() + steps_json.len() + workflow_name.len() > 1536 * 1024 {
            return Err(Error::Rejected("encoded workflow exceeds 1536 KiB".into()));
        }
        Ok(Self {
            key: key.to_owned(),
            binding: Binding {
                request_digest,
                workflow_id,
                workflow_name,
                steps_json,
                step_count: plan.len() as u32,
            },
            records,
            edges,
        })
    }
}
