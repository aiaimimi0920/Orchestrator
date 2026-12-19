use super::*;

/// A grant exists for the duration of one dispatch future. The resident
/// process never gets a bearer, an HTTP endpoint or a generic proxy.
pub(super) struct Grant<'a> {
    env: &'a BTreeMap<String, String>,
    task: &'a TaskRecord,
    used: bool,
}

impl<'a> Grant<'a> {
    pub fn new(env: &'a BTreeMap<String, String>, task: &'a TaskRecord) -> Result<Self> {
        ensure!(
            env.get("ORCH_MCP_TOKEN")
                .is_some_and(|t| t.starts_with("orch_mcp_ask1_"))
                && env.contains_key("ORCH_MCP_URL"),
            "missing Herdr turn grant"
        );
        Ok(Self {
            env,
            task,
            used: false,
        })
    }

    pub async fn ask(&mut self, params: &Value) -> Result<Value> {
        ensure!(
            !self.used && params["tool"] == "orch_ask" && params["namespace"].is_null(),
            "unexpected or repeated resident tool call"
        );
        let question = params["arguments"]["question"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 2000)
            .context("invalid resident question")?;
        self.used = true;
        let id = nonce()?;
        let body = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{
            "name":"tasks_request_input","arguments":{"question":question,"task_id":self.task.task_id}
        }});
        let mut response = crate::shared_http_client()?
            .post(&self.env["ORCH_MCP_URL"])
            .timeout(Duration::from_secs(10))
            .bearer_auth(&self.env["ORCH_MCP_TOKEN"])
            .json(&body)
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("question delivery unknown; inspect Hub"))?;
        ensure!(
            response.status().is_success(),
            "Hub did not accept resident question"
        );
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .context("incomplete question receipt")?
        {
            ensure!(
                bytes.len() + chunk.len() <= 512 * 1024,
                "oversized question receipt"
            );
            bytes.extend_from_slice(&chunk);
        }
        let receipt: Value = serde_json::from_slice(&bytes)?;
        ensure!(
            receipt["jsonrpc"] == "2.0"
                && receipt["id"] == id
                && receipt.get("error").is_none()
                && receipt["result"]["isError"] == false,
            "unconfirmed resident question"
        );
        let text = receipt["result"]["content"][0]["text"]
            .as_str()
            .context("missing task receipt")?;
        let saved: Value = serde_json::from_str(text)?;
        ensure!(
            saved["task_id"] == self.task.task_id
                && saved.get("session").is_none()
                && matches!(saved["state"].as_str(), Some("dispatched" | "running")),
            "question receipt does not match resident turn"
        );
        Ok(
            json!({"success":true,"contentItems":[{"type":"inputText","text":"Question saved. Finish this turn now."}]}),
        )
    }
}
