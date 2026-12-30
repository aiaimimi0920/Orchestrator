//! Private, single-flight output receipts. Neither HTTP authority nor the
//! private frame types cross the normal node protocol boundary.
use super::*;
use orch_drivers::loom_output::Output;
use std::collections::HashSet;
use tokio::sync::oneshot;

#[derive(serde::Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub(crate) enum Ack {
    #[serde(rename = "otter_output_ack")]
    Part { task: String, idx: usize, ok: bool },
}

struct Pending {
    task: String,
    idx: usize,
    receipt: Option<oneshot::Sender<bool>>,
}

pub(crate) struct Relay {
    writer: Writer,
    used: Mutex<HashSet<String>>,
    pending: Mutex<Option<Pending>>,
}

// Also release the slot when the surrounding task is cancelled or times out.
struct Slot<'a>(&'a Relay);

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        *self.0.pending.lock().expect("output slot") = None;
    }
}

impl Relay {
    pub fn new(writer: Writer) -> Self {
        Self {
            writer,
            used: Mutex::default(),
            pending: Mutex::default(),
        }
    }

    pub fn authorize(&self, cfg: &NodeAgentConfig, task: &TaskRecord) -> Result<()> {
        ensure!(
            cfg.node_id.starts_with("orch-loom-")
                && cfg.profile.node_id == cfg.node_id
                && cfg.profile.tags.iter().any(|s| s == "loom-otter-v1")
                && cfg.hub_http_url == SCOPE
                && cfg.node_token.is_empty()
                && !matches!(
                    &task.req.payload,
                    TaskPayload::AgentDispatch {
                        inject_mcp_url: Some(_),
                        ..
                    }
                ),
            "invalid Otter authority"
        );
        if task.req.wants_loom_output() {
            // ACKs do not carry created_at. Never recycle an output task ID
            // on this pipe, even on cancellation, a lost ACK or a failed build.
            let mut used = self.used.lock().expect("output owners");
            ensure!(
                used.len() < 65536 && used.insert(task.task_id.clone()),
                "output owner unavailable; do not replay"
            );
        }
        Ok(())
    }

    pub fn ack(&self, Ack::Part { task, idx, ok }: Ack) {
        let mut slot = self.pending.lock().expect("output slot");
        if let Some(ready) = slot
            .as_mut()
            .filter(|p| p.task == task && p.idx == idx)
            .and_then(|p| p.receipt.take())
        {
            let _ = ready.send(ok);
        }
    }

    pub async fn upload(&self, output: Output, task: &TaskRecord, node: &str) -> Result<String> {
        output
            .send_parts(task, node, |idx, part| self.part(&task.task_id, idx, part))
            .await
    }

    async fn part(&self, task: &str, idx: usize, mut part: serde_json::Value) -> Result<()> {
        let (receipt, rx) = oneshot::channel();
        {
            let mut slot = self.pending.lock().expect("output slot");
            ensure!(slot.is_none(), "another Otter part is pending");
            *slot = Some(Pending {
                task: task.into(),
                idx,
                receipt: Some(receipt),
            });
        }
        let _slot = Slot(self);
        part["type"] = "otter_output".into();
        self.writer.send(&part).await?;
        let ok = tokio::time::timeout(Duration::from_secs(30), rx)
            .await
            .context("Otter output receipt timed out")??;
        ensure!(ok, "Otter output rejected");
        Ok(())
    }
}
