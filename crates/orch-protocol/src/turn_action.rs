use super::*;

/// What the operator actually saw. Screen refreshes and event timestamps do
/// not invalidate an answer, but replacing a question in the same turn does.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TurnTarget {
    pub task_id: String,
    pub created_at_ms: u64,
    pub state: TaskState,
    pub attempt: TaskAttempt,
    pub assigned_node_id: Option<String>,
    pub session_id: Option<String>,
    pub pending_question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resident_release: Option<ResidentRelease>,
}

impl From<&TaskRecord> for TurnTarget {
    fn from(task: &TaskRecord) -> Self {
        let session = task.session.as_ref();
        Self {
            task_id: task.task_id.clone(),
            created_at_ms: task.created_at_ms,
            state: task.state,
            attempt: task.attempt(),
            assigned_node_id: task.assigned_node_id.clone(),
            session_id: session.and_then(|s| s.session_id.clone()),
            pending_question: session.and_then(|s| s.pending_question.clone()),
            resident_release: task.resident_release(),
        }
    }
}

/// Separate endpoint: a legacy server must never silently ignore "expected".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TurnActionRequest {
    pub expected: TurnTarget,
    pub action: TurnAction,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TurnAction {
    Reply {
        message: String,
    },
    Interrupt {},
    Terminal {
        lines: u32,
    },
    Cancel {},
    Release {},
    Approve {
        approved: bool,
        reason: Option<String>,
    },
    Review {
        reviewed: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnReceipt {
    pub action: std::borrow::Cow<'static, str>,
    pub target: TurnTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed: Option<bool>,
}
