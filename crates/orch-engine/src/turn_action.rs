use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
pub use orch_protocol::TurnReceipt;
use orch_protocol::*;

#[derive(Debug)]
pub enum TurnActionError {
    NotFound,
    Conflict,
    Invalid(String),
    Storage,
    Uncertain,
}

impl TurnActionError {
    pub fn status(&self) -> u16 {
        match self {
            Self::NotFound => 404,
            Self::Conflict => 409,
            Self::Invalid(_) => 400,
            Self::Storage => 500,
            Self::Uncertain => 503,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::NotFound => "task not found",
            Self::Conflict => "task changed; refresh before acting",
            Self::Invalid(reason) => reason,
            Self::Storage => "could not verify task state",
            Self::Uncertain => "task update uncertain; check task and dependents before retrying",
        }
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    /// Run synchronously inside one scheduling mutation (native registry
    /// guard / a single DO turn). Never await between comparison and commit.
    pub fn apply_turn_action(
        &self,
        id: &str,
        request: TurnActionRequest,
    ) -> Result<TurnReceipt, TurnActionError> {
        use TurnActionError::*;
        let read = || self.storage.get_task(id).map_err(|_| Storage);
        let current = read()?.ok_or(NotFound)?;
        if current.task_id != id || TurnTarget::from(&current) != request.expected {
            return Err(Conflict);
        }
        let mut disposition = None;
        let (action, task) = match request.action {
            TurnAction::Reply { message } => (
                "reply",
                self.continue_task_with_record(current, ContinueTaskRequest { message })
                    .map_err(Invalid)?,
            ),
            TurnAction::Interrupt {} => (
                "interrupt",
                self.interrupt_task_record(current).map_err(Invalid)?,
            ),
            TurnAction::Terminal { lines } => (
                "terminal",
                self.request_terminal_record(current, lines)
                    .map_err(Invalid)?,
            ),
            TurnAction::Cancel {} => {
                if current.state.is_terminal() {
                    return Err(Invalid("cannot cancel a finished task".into()));
                }
                if !self.cancel_action(id)? {
                    return Err(Uncertain);
                }
                ("cancel", read().map_err(|_| Uncertain)?.ok_or(Uncertain)?)
            }
            TurnAction::Release {} => {
                let mut task = current;
                let node = task
                    .assigned_node_id
                    .as_deref()
                    .ok_or_else(|| Invalid("no resident node".into()))?;
                let owner = task
                    .completed_resident(node)
                    .ok_or_else(|| Invalid("not a successful Herdr session".into()))?;
                if task.resident_release().is_some() {
                    return Err(Conflict);
                }
                // Fence every continuation before the first close signal.
                // If it cannot be sent, the next idle inventory reconciles.
                task.session
                    .as_mut()
                    .expect("completed resident")
                    .resident_release = Some(ResidentRelease::Requested);
                task.updated_at_ms = self.clock.now_ms();
                self.storage.upsert_task(&task).map_err(|_| Storage)?;
                self.log_committed(
                    id,
                    "Herdr release requested; awaiting host exit",
                    task.updated_at_ms,
                );
                self.signals
                    .send_to_node(node, HubToNodeFrame::ReleaseResident { owner });
                ("release", task)
            }
            TurnAction::Approve { approved, reason } => (
                if approved { "approve" } else { "reject" },
                self.approve_task_record(current, ApproveTaskRequest { approved, reason })?,
            ),
            TurnAction::Review { reviewed } => {
                if current.state != TaskState::Failed {
                    return Err(Invalid("not a failed task".into()));
                }
                let review = |change| self.storage.task_review(id, change).map_err(|_| Storage);
                if review(None)? != Some(!reviewed) {
                    return Err(Conflict);
                }
                disposition = review(Some(reviewed))?;
                if disposition != Some(reviewed) {
                    return Err(Storage);
                }
                ("review", current)
            }
        };
        Ok(TurnReceipt {
            action: action.into(),
            target: TurnTarget::from(&task),
            reviewed: disposition,
        })
    }
}
