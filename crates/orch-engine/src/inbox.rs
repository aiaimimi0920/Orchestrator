//! A read model for the operator console. Filter *before* paging, not after the
//! recent-task limit. Both SQLite hosts use the same projection and ordering.
use serde::{Deserialize, Serialize};

pub const PAGE: usize = 30;
// Keep operator disposition separate from the immutable execution outcome.
pub const REVIEW_SCHEMA: &str =
    "CREATE TABLE IF NOT EXISTS task_failure_reviews (task_id TEXT PRIMARY KEY NOT NULL)";
pub const REVIEW_STATUS: &str =
    "SELECT EXISTS(SELECT 1 FROM task_failure_reviews r WHERE r.task_id=t.task_id) AS reviewed
    FROM tasks t WHERE t.task_id=?1 AND t.state='failed'";
pub const MARK: &str = "INSERT OR IGNORE INTO task_failure_reviews(task_id) SELECT task_id FROM tasks WHERE task_id=?1 AND state='failed'";
pub const REOPEN: &str = "DELETE FROM task_failure_reviews WHERE task_id=?1";
pub const COUNTS: &str =
    "SELECT state, COUNT(*) AS n FROM tasks WHERE state != 'failed' GROUP BY state
    UNION ALL SELECT 'failed', COUNT(*) FROM tasks t WHERE state='failed'
    AND NOT EXISTS(SELECT 1 FROM task_failure_reviews r WHERE r.task_id=t.task_id)";

macro_rules! inbox_query {
    ($predicate:literal, $search:literal, $order:literal) => {
        concat!(
            "SELECT json_object('id',t.task_id,'title',json_extract(t.record_json,'$.req.title'),
          'project',json_extract(t.record_json,'$.req.project_id'),'state',t.state,
          'node',t.assigned_node_id,'updated',t.updated_at_ms,'reviewed',p.reviewed,
          'created',t.created_at_ms,'pinned',json_extract(t.record_json,'$.req.pinned_node_id'),
          'exit_code',json_extract(t.record_json,'$.exit_code'),
          'parent_id',json_extract(t.record_json,'$.req.parent_task_id'),
          'question',json_extract(t.record_json,'$.session.pending_question')) AS json_col
          FROM (
            SELECT t.rowid AS rid, (r.task_id IS NOT NULL) AS reviewed
            FROM tasks t LEFT JOIN task_failure_reviews r ON r.task_id=t.task_id
            WHERE ",
            $predicate,
            " AND ",
            $search,
            " ORDER BY ",
            $order,
            ", t.task_id ASC LIMIT 31 OFFSET ?2
          ) p
          JOIN tasks t ON t.rowid = p.rid
          ORDER BY ",
            $order,
            ", t.task_id ASC"
        )
    };
}

macro_rules! inbox_pair {
    ($predicate:literal, $order:literal) => {
        (
            inbox_query!($predicate, "?1 = ''", $order),
            inbox_query!(
                $predicate,
                "(instr(lower(t.task_id), lower(?1)) > 0 OR
                  instr(lower(json_extract(t.record_json,'$.req.title')), lower(?1)) > 0 OR
                  instr(lower(json_extract(t.record_json,'$.req.project_id')), lower(?1)) > 0)",
                $order
            ),
        )
    };
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Review {
    pub reviewed: bool,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Query {
    pub view: String,
    pub q: String,
    pub offset: u32,
}

impl Query {
    pub fn sql(&self) -> Result<&'static str, &'static str> {
        // Bind both ?1 and ?2 even when empty. When q is empty (the common 5s poll),
        // ordinary inbox views omit json_extract from WHERE so the inner LIMIT/OFFSET slice is satisfied
        // via covering B-tree indexes, decoding record_json for at most PAGE+1 rows.
        let (empty_q, search_q) = match self.view.as_str() {
            "" | "attention" => inbox_pair!(
                "state IN ('awaiting_input','awaiting_approval','failed') AND r.task_id IS NULL",
                "CASE state WHEN 'awaiting_input' THEN 0 WHEN 'awaiting_approval' THEN 1 ELSE 2 END ASC, created_at_ms DESC"
            ),
            "input" => inbox_pair!("state = 'awaiting_input'", "updated_at_ms ASC"),
            "approval" => inbox_pair!("state = 'awaiting_approval'", "created_at_ms ASC"),
            "failed" => inbox_pair!(
                "state = 'failed' AND r.task_id IS NULL",
                "updated_at_ms DESC"
            ),
            "active" => inbox_pair!(
                "state IN ('blocked_by_dependencies','queued','dispatched','running')",
                "created_at_ms DESC"
            ),
            "all" => inbox_pair!("1", "created_at_ms DESC"),
            "compute" => inbox_pair!(
                "json_extract(t.record_json,'$.req.payload.kind')='build_test'",
                "created_at_ms DESC"
            ),
            _ => return Err("invalid inbox view"),
        };
        if self.q.chars().count() > 160 {
            return Err("search exceeds 160 characters");
        }
        Ok(if self.q.is_empty() { empty_q } else { search_q })
    }
}

#[derive(Deserialize, Serialize)]
pub struct Count {
    pub state: String,
    pub n: u64,
}

pub fn page(counts: Vec<Count>, mut rows: Vec<serde_json::Value>) -> serde_json::Value {
    let more = rows.len() > PAGE;
    rows.truncate(PAGE);
    serde_json::json!({ "counts": counts, "tasks": rows, "more": more })
}

/// Streams pre-projected `json_object(...)` rows directly into a single HTTP JSON
/// buffer without allocating `serde_json::Value` AST maps per task row.
pub struct PageWriter {
    buf: Vec<u8>,
    written: usize,
    more: bool,
}

impl PageWriter {
    pub fn begin(counts: &[Count]) -> Result<Self, String> {
        let mut buf = Vec::with_capacity(2048);
        buf.extend_from_slice(b"{\"counts\":");
        serde_json::to_writer(&mut buf, counts).map_err(|e| e.to_string())?;
        buf.extend_from_slice(b",\"tasks\":[");
        Ok(Self {
            buf,
            written: 0,
            more: false,
        })
    }

    pub fn push_row(&mut self, raw: &str) -> Result<(), String> {
        serde_json::from_str::<serde::de::IgnoredAny>(raw).map_err(|e| e.to_string())?;
        if self.written < PAGE {
            if self.written > 0 {
                self.buf.push(b',');
            }
            self.buf.extend_from_slice(raw.as_bytes());
            self.written += 1;
        } else {
            self.more = true;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Vec<u8> {
        self.buf.extend_from_slice(if self.more {
            b"],\"more\":true}"
        } else {
            b"],\"more\":false}"
        });
        self.buf
    }
}
