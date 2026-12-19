//! External request IDs always have 128 bits. The caller's authorization
//! domain is derived by the Hub, never selected by a request field.
use super::{SubmitTaskRequest, SubmitWorkflowDagRequest, SubmitWorkflowDagResponse, TaskRecord};
use serde::{Deserialize, Serialize};

pub fn valid_submission_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum TaskSubmission {
    Submit {
        key: String,
        task: Box<SubmitTaskRequest>,
    },
    Lookup {
        key: String,
    },
}

#[derive(Serialize)]
pub struct TaskSubmissionReceipt {
    pub key: String,
    pub created: bool,
    pub task: TaskRecord,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkflowSubmission {
    Submit {
        key: String,
        workflow: SubmitWorkflowDagRequest,
    },
    Lookup {
        key: String,
    },
}

#[derive(Serialize)]
pub struct WorkflowSubmissionReceipt {
    pub key: String,
    pub created: bool,
    pub workflow: SubmitWorkflowDagResponse,
}
