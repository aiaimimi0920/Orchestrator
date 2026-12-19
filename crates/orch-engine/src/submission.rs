//! Single-task admission. A submission is an immutable pointer,
//! not a copy of the request (or of credentials subsequently issued).
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::{valid_submission_key, TaskAttempt, TaskRecord, TaskState};
pub use orch_protocol::{TaskSubmission as Command, TaskSubmissionReceipt as Receipt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS task_submissions (
    submission_key TEXT NOT NULL PRIMARY KEY,
    request_digest TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE
)";
pub const VIEW: &str = "CREATE VIEW IF NOT EXISTS orch_submit_v1
    (submission_key,request_digest,record) AS SELECT NULL,NULL,NULL WHERE 0";
// One statement in both SQLite hosts. INSERT, never UPSERT: even a random
// task ID collision must roll back the key reservation and all dependency edges.
pub const TRIGGER: &str = "CREATE TRIGGER IF NOT EXISTS orch_accept_v1
    INSTEAD OF INSERT ON orch_submit_v1 BEGIN
        INSERT INTO task_submissions(submission_key,request_digest,task_id)
          VALUES (NEW.submission_key,NEW.request_digest,json_extract(NEW.record,'$.task_id'));
        INSERT INTO tasks(task_id,state,record_json,created_at_ms,updated_at_ms)
          VALUES (json_extract(NEW.record,'$.task_id'),json_extract(NEW.record,'$.state'),
                  NEW.record,json_extract(NEW.record,'$.created_at_ms'),json_extract(NEW.record,'$.updated_at_ms'));
        INSERT INTO task_deps(upstream_task_id,downstream_task_id)
          SELECT DISTINCT value,json_extract(NEW.record,'$.task_id')
          FROM json_each(NEW.record,'$.req.depends_on');
    END";
pub const INSERT: &str = "INSERT INTO orch_submit_v1(submission_key,request_digest,record)
    VALUES (?1,?2,?3)";
pub const READ: &str =
    "SELECT request_digest,task_id FROM task_submissions WHERE submission_key=?1";
pub const HAS_KEYED_TASKS: &str = "SELECT 1 FROM tasks WHERE task_id GLOB 'task_s*' LIMIT 1";
pub const INCONSISTENT: &str = "SELECT 1 FROM task_submissions AS s
    LEFT JOIN tasks AS t ON t.task_id=s.task_id
    WHERE t.task_id IS NULL OR s.task_id NOT GLOB 'task_s*'
       OR length(s.submission_key) NOT IN (32,64) OR instr(s.submission_key,char(0)) OR s.submission_key GLOB '*[^0-9a-f]*'
       OR length(s.request_digest)<>64 OR instr(s.request_digest,char(0)) OR s.request_digest GLOB '*[^0-9a-f]*'
    UNION ALL SELECT 1 FROM tasks AS t LEFT JOIN task_submissions AS s ON s.task_id=t.task_id
    WHERE t.task_id GLOB 'task_s*' AND s.task_id IS NULL LIMIT 1";

#[derive(Clone, Deserialize)]
pub struct Binding {
    pub request_digest: String,
    pub task_id: String,
}

pub trait Store {
    fn submission(&self, key: &str) -> Result<Option<Binding>, String>;
    fn accept(&self, key: &str, digest: &str, task: &TaskRecord) -> Result<(), String>;
}

pub(crate) enum Domain {
    Owner,
    Client(String),
    Agent {
        task: String,
        created: u64,
        node: String,
        attempt: TaskAttempt,
    },
}

impl Domain {
    pub(crate) fn storage_key(&self, key: &str) -> Result<String, Error> {
        if !valid_submission_key(key) {
            return Err(Error::BadKey);
        }
        // Separate tables distinguish task vs workflow. A derived key cannot
        // be selected by an owner or used as an external key by another client.
        match self {
            Self::Owner => Ok(key.to_owned()),
            Self::Client(id) => digest_flat(&("orch.submit.client.v1", id, key)),
            Self::Agent {
                task,
                created,
                node,
                attempt,
            } => digest_flat(&(
                "orch.submit.agent.v1",
                task,
                created,
                node,
                attempt.turn_count,
                attempt.retry_count,
                key,
            )),
        }
    }
}

#[derive(Debug)]
pub enum Error {
    BadKey,
    Missing,
    Conflict,
    Rejected(String),
    Unavailable,
    UnconfirmedWorkflow,
}

impl Error {
    pub fn response(&self) -> (u16, &str) {
        match self {
            Self::BadKey => (
                400,
                "expected 32 lowercase hexadecimal submission key characters",
            ),
            Self::Missing => (404, "submission not found"),
            Self::Conflict => (409, "submission key already bound to another request"),
            Self::Rejected(e) => (422, e),
            Self::Unavailable => (503, "cannot confirm submission; check the original key"),
            Self::UnconfirmedWorkflow => (
                503,
                "cannot confirm workflow; inspect existing tasks before retrying",
            ),
        }
    }
}

struct HashWriter(Sha256);
impl std::io::Write for HashWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl HashWriter {
    fn finish_hex(self) -> String {
        let mut out = [0u8; 64];
        hex::encode_to_slice(self.0.finalize(), &mut out).expect("sha256 hex");
        std::str::from_utf8(&out).expect("ascii hex").to_owned()
    }
}

/// Streams flat, map-free tuples directly into SHA-256 without building a `Value` tree.
fn digest_flat(req: &impl Serialize) -> Result<String, Error> {
    let mut writer = HashWriter(Sha256::new());
    serde_json::to_writer(&mut writer, req).map_err(|_| Error::Unavailable)?;
    Ok(writer.finish_hex())
}

pub(crate) fn digest(req: &impl Serialize) -> Result<String, Error> {
    // Hash the typed input BEFORE normalization/continuations change parent,
    // affinity or pin. Sort nested AppAction params even with preserve_order.
    let mut value = serde_json::to_value(req).map_err(|_| Error::Unavailable)?;
    value.sort_all_objects();
    let mut writer = HashWriter(Sha256::new());
    serde_json::to_writer(&mut writer, &value).map_err(|_| Error::Unavailable)?;
    Ok(writer.finish_hex())
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    /// Hosts hold the scheduler writer throughout (no await inside the DO).
    pub fn task_submission(&self, cmd: Command) -> Result<Receipt, Error> {
        self.scoped_task_submission(&Domain::Owner, cmd)
    }

    pub(crate) fn scoped_task_submission(
        &self,
        domain: &Domain,
        cmd: Command,
    ) -> Result<Receipt, Error> {
        let (key, input) = match cmd {
            Command::Submit { key, task } => (key, Some(*task)),
            Command::Lookup { key } => (key, None),
        };
        let internal = domain.storage_key(&key)?;
        let previous = self
            .storage
            .submission(&internal)
            .map_err(|_| Error::Unavailable)?;
        if let Some(binding) = previous {
            if let Some(req) = input {
                if binding.request_digest != digest(&req)? {
                    return Err(Error::Conflict);
                }
            }
            let task = self
                .storage
                .get_task(&binding.task_id)
                .map_err(|_| Error::Unavailable)?
                .filter(|t| t.task_id == binding.task_id && t.task_id.starts_with("task_s"))
                .ok_or(Error::Unavailable)?;
            return Ok(Receipt {
                key,
                created: false,
                task,
            });
        }

        let mut req = input.ok_or(Error::Missing)?;
        let fingerprint = digest(&req)?;
        self.validate_request(&mut req).map_err(Error::Rejected)?;
        let id = format!("task_s{}", self.clock.random_hex(16));
        let mut task = self
            .initial_record(req, None, id)
            .map_err(Error::Rejected)?;
        let route = (task.state == TaskState::Queued)
            .then(|| self.select_route(&task, &[]))
            .transpose()
            .map_err(Error::Rejected)?;
        // Commit a recoverable unassigned task BEFORE preparing leases,
        // staging workspaces, or sending frames. Replays never dispatch.
        self.storage
            .accept(&internal, &fingerprint, &task)
            .map_err(|_| Error::Unavailable)?;
        if let Some(route) = route {
            self.apply_route(&mut task, route)
                .map_err(|_| Error::Unavailable)?;
        } else {
            self.log_initial_gate(&task);
        }
        Ok(Receipt {
            key,
            created: true,
            task,
        })
    }
}
