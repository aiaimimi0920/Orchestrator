use super::*;
use orch_protocol::{TaskAttempt, TaskRecord};

const DOMAIN: &[u8] = b"orch.resident.ask.v1:";
const PREFIX: &str = "orch_mcp_ask1_";
const AGENT_DOMAIN: &[u8] = b"orch.agent.attempt.v1:";
const AGENT_PREFIX: &str = "orch_mcp_agent1_";

/// Never decodes as a general MCP share token, even with a modified prefix.
#[derive(Serialize, Deserialize)]
pub struct AttemptGrant {
    task: String,
    created: u64,
    worker: String,
    attempt: TaskAttempt,
    expires: u64,
}

impl AttemptGrant {
    pub fn matches(&self, task: &TaskRecord, now: u64) -> bool {
        self.task == task.task_id
            && self.created == task.created_at_ms
            && self.expires > now
            && task.assigned_node_id.as_ref() == Some(&self.worker)
            && self.attempt == task.attempt()
    }

    pub fn task_id(&self) -> &str {
        &self.task
    }
}

impl EnvelopeVault {
    pub fn mint_resident_grant(&self, task: &TaskRecord, worker: &str, now: u64) -> String {
        self.mint_attempt(task, worker, now, PREFIX, DOMAIN)
    }

    pub fn mint_agent_grant(&self, task: &TaskRecord, worker: &str, now: u64) -> String {
        self.mint_attempt(task, worker, now, AGENT_PREFIX, AGENT_DOMAIN)
    }

    fn mint_attempt(
        &self,
        task: &TaskRecord,
        worker: &str,
        now: u64,
        prefix: &str,
        domain: &[u8],
    ) -> String {
        #[derive(Serialize)]
        struct BorrowedAttemptGrant<'a> {
            task: &'a str,
            created: u64,
            worker: &'a str,
            attempt: TaskAttempt,
            expires: u64,
        }
        let payload = BorrowedAttemptGrant {
            task: &task.task_id,
            created: task.created_at_ms,
            worker,
            attempt: task.attempt(),
            expires: now
                .saturating_add(task.req.timeout_secs.unwrap_or(1800).clamp(1, 7200) * 1000),
        };
        self.mint_signed_token(prefix, domain, &payload)
    }

    pub fn verify_resident_grant(&self, token: &str, now: u64) -> Option<AttemptGrant> {
        self.verify_attempt(token, now, PREFIX, DOMAIN)
    }

    pub fn verify_agent_grant(&self, token: &str, now: u64) -> Option<AttemptGrant> {
        self.verify_attempt(token, now, AGENT_PREFIX, AGENT_DOMAIN)
    }

    fn verify_attempt(
        &self,
        token: &str,
        now: u64,
        prefix: &str,
        domain: &[u8],
    ) -> Option<AttemptGrant> {
        let (body, sig) = token.strip_prefix(prefix)?.split_once('.')?;
        if body.len() > 4096 || !self.verify_domain_tag(domain, body.as_bytes(), sig) {
            return None;
        }
        let grant: AttemptGrant = tokens::decode_json_b64(body)?;
        (grant.expires > now).then_some(grant)
    }
}
