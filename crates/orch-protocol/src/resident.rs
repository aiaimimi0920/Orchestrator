use super::*;

/// Independent of task success. HostExited attests only to the original
/// visible host process, not every descendant or an external side effect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResidentRelease {
    Requested,
    HostExited,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResidentIdentity {
    pub task_id: String,
    pub created_at_ms: u64,
    pub attempt: TaskAttempt,
    pub session_id: String,
}

/// A legacy "hc" merely meant an executable was on PATH. It does not
/// authorize launching in any particular project, Space or agent adapter.
pub fn resident_tag(agent: &AgentKind, project: &str) -> String {
    format!("herdr:v1:{}:{project}", agent.as_tag())
}

pub fn resident_write_tag(project: &str) -> String {
    format!("herdr:write:v1:agent:codex:{project}")
}

/// Opaque correlation id, NOT a capability or a terminal address.
pub fn valid_resident_handle(handle: &str) -> bool {
    handle.strip_prefix("hc1:").is_some_and(|id| {
        id.len() == 32
            && id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

impl SubmitTaskRequest {
    pub fn resident_writes(&self) -> bool {
        matches!(
            self.payload,
            TaskPayload::AgentDispatch {
                session_mode: AgentSessionMode::HerdrInteractive,
                role_template: Some(AgentRoleTemplate::Implementer),
                ..
            }
        )
    }
    // A Loom workspace is local to its pinned executor but must never become
    // the primary snapshot source for other nodes with the same project ID.
    fn resident_local(&self, node: &NodeProfile, w: &crate::WorkspaceDescriptor) -> bool {
        w.is_primary_worktree
            || (node.node_id.starts_with("orch-loom-")
                && self.pinned_node_id.as_ref() == Some(&node.node_id)
                && node.tags.iter().any(|tag| tag == "loom-managed-v1"))
    }
    pub fn is_resident(&self) -> bool {
        matches!(
            self.payload,
            TaskPayload::AgentDispatch {
                session_mode: AgentSessionMode::HerdrInteractive,
                ..
            }
        )
    }

    pub fn retry_limit(&self) -> u32 {
        // Also fence persisted requests created before resident v1.
        if self.is_resident() {
            0
        } else {
            self.max_retries.min(5)
        }
    }

    pub fn validate_resident(&self) -> Result<(), &'static str> {
        let TaskPayload::AgentDispatch {
            session_mode: AgentSessionMode::HerdrInteractive,
            extra_args,
            prompt,
            agent,
            role_template,
            ..
        } = &self.payload
        else {
            return Ok(());
        };
        if !self.requires_approval || self.max_retries != 0 {
            return Err("Herdr requires operator approval and max_retries:0");
        }
        if *agent != AgentKind::Codex
            || matches!(role_template, Some(AgentRoleTemplate::Verifier))
            || (self.resident_writes()
                && !self
                    .pinned_node_id
                    .as_deref()
                    .is_some_and(|id| id.starts_with("orch-loom-")))
        {
            return Err("Herdr requires Codex review/investigation or a pinned Loom implementer");
        }
        if self
            .project_id
            .as_deref()
            .is_none_or(|p| p.trim().is_empty())
        {
            return Err("Herdr requires an explicitly enabled project");
        }
        if !extra_args.is_empty() || !self.resource_leases.is_empty() {
            return Err("Herdr v1 does not accept CLI overrides or account leases");
        }
        if prompt.trim().is_empty() || prompt.chars().count() > 16_000 {
            return Err("Herdr requires a prompt of 1..16000 characters");
        }
        Ok(())
    }

    pub fn resident_allowed_on(&self, node: &NodeProfile) -> bool {
        let TaskPayload::AgentDispatch {
            agent,
            session_mode: AgentSessionMode::HerdrInteractive,
            ..
        } = &self.payload
        else {
            return false;
        };
        let Some(project) = &self.project_id else {
            return false;
        };
        if self.resident_writes()
            && (!node.node_id.starts_with("orch-loom-")
                || self.pinned_node_id.as_ref() != Some(&node.node_id)
                || !node.tags.iter().any(|t| t == "loom-managed-v1")
                || !node.tags.contains(&resident_write_tag(project)))
        {
            return false;
        }
        // Dedicated executable; no dependency on a second headless CLI on PATH.
        let agent_tag = agent.as_tag();
        let has_tag = node.tags.iter().any(|tag| {
            tag.strip_prefix("herdr:v1:")
                .and_then(|rest| rest.strip_prefix(agent_tag))
                .and_then(|rest| rest.strip_prefix(':'))
                .is_some_and(|p| p == project)
        });
        has_tag
            && node
                .workspaces
                .iter()
                .any(|w| self.resident_local(node, w) && &w.project_id == project)
    }
}

impl TaskRecord {
    /// Explicit release is only for a confirmed successful resident. Failed
    /// and cancelled owners already use a separate cancellation path.
    pub fn completed_resident(&self, node: &str) -> Option<ResidentIdentity> {
        let session = self.session.as_ref()?;
        let handle = session.session_id.as_ref()?;
        (self.state == TaskState::Succeeded
            && self.req.is_resident()
            && self.retry_count == 0
            && self.assigned_node_id.as_deref() == Some(node)
            && session.node_id == node
            && session.mode == AgentSessionMode::HerdrInteractive
            && valid_resident_handle(handle))
        .then(|| ResidentIdentity {
            task_id: self.task_id.clone(),
            created_at_ms: self.created_at_ms,
            attempt: self.attempt(),
            session_id: handle.clone(),
        })
    }

    pub fn resident_release(&self) -> Option<ResidentRelease> {
        self.session.as_ref().and_then(|s| s.resident_release)
    }

    pub fn validate_resident_target(&self, node: &NodeProfile) -> Result<(), &'static str> {
        self.req.validate_resident()?;
        if !self.req.resident_allowed_on(node)
            || self.assigned_node_id.as_ref() != Some(&node.node_id)
            || self.retry_count != 0
            || !matches!(&self.sync_plan, Some(SyncPlan::LocalClosedLoop { workspace_path })
                if node.workspaces.iter().any(|w| self.req.resident_local(node, w)
                    && Some(&w.project_id) == self.req.project_id.as_ref() && &w.root_path == workspace_path))
        {
            return Err("Herdr requires the original enabled project on its local worker");
        }
        if let Some(session) = &self.session {
            if session.resident_release.is_some() {
                return Err("Herdr session release is irreversible; cannot resume");
            }
            if session.mode != AgentSessionMode::HerdrInteractive
                || session.node_id != node.node_id
                || (session.turn_count == 0
                    && self.state == TaskState::Queued
                    && session.session_id.is_some())
                || ((session.turn_count > 0 || self.state == TaskState::Dispatched)
                    && !session
                        .session_id
                        .as_deref()
                        .is_some_and(valid_resident_handle))
                || (session.turn_count > 0
                    && session
                        .follow_up_prompt
                        .as_deref()
                        .is_none_or(|m| m.trim().is_empty()))
            {
                return Err("missing or inconsistent Herdr session; reconcile manually");
            }
        }
        Ok(())
    }
}
