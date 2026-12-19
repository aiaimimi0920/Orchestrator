use crate::limits::{self, Frame};
use anyhow::{bail, ensure, Context, Result};
use orch_drivers::control_endpoint as endpoint;
use reqwest::{Client, RequestBuilder, Url};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncWriteExt, BufReader};

pub(super) async fn hub_json(request: RequestBuilder) -> Result<Value> {
    let response = request.send().await.map_err(reqwest::Error::without_url)?;
    ensure!(
        response.status().is_success(),
        "hub request failed: HTTP {}",
        response.status()
    );
    limits::json(response).await
}

pub(super) async fn print_json(request: RequestBuilder) -> Result<()> {
    print_value(&hub_json(request).await?)
}

pub(super) fn print_value(value: &Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn env(key: &str) -> Result<Option<String>> {
    std::env::var_os(key)
        .map(|s| {
            s.into_string()
                .map_err(|_| anyhow::anyhow!("{key} must be UTF-8"))
        })
        .transpose()
}

fn http_client() -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()?)
}

const LOCAL_HUB: &str = "http://127.0.0.1:4890";

fn mcp_base(address: &str) -> Option<&str> {
    address.trim_end_matches('/').strip_suffix("/mcp")
}

pub(super) async fn public_health() -> Result<()> {
    // No tenant credentials or independent backend are needed to probe the Hub.
    let root = match env("ORCH_HUB_URL")? {
        Some(hub) => hub,
        None => match env("ORCH_MCP_URL")?.filter(|s| !s.trim().is_empty()) {
            Some(address) => mcp_base(&address)
                .context("set ORCH_HUB_URL for a nonstandard MCP endpoint")?
                .to_owned(),
            None => LOCAL_HUB.to_owned(),
        },
    };
    let base = endpoint(&root)?;
    let path = base.path().trim_end_matches('/');
    let workspace = path.strip_prefix("/w/").is_some_and(|id| {
        id.len() == 64
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    let health = if workspace {
        base.join("/v1/health")?
    } else {
        endpoint(&format!(
            "{}/v1/health",
            base.as_str().trim_end_matches('/')
        ))?
    };
    print_json(http_client()?.get(health)).await
}

pub(super) struct Hub {
    pub client: Client,
    pub base: String,
    token: String,
    independent: bool,
    pub prefer_mcp: bool,
    mcp: Url,
}

impl Hub {
    pub fn from_env() -> Result<Self> {
        let explicit = env("ORCH_MCP_URL")?.filter(|s| !s.trim().is_empty());
        let hub = env("ORCH_HUB_URL")?;
        let root = hub
            .as_deref()
            .or_else(|| explicit.as_deref().and_then(mcp_base))
            .unwrap_or(LOCAL_HUB);
        let base = endpoint(root)?.as_str().trim_end_matches('/').to_owned();
        let canonical = endpoint(&format!("{base}/mcp"))?;
        let mcp = match &explicit {
            Some(url) => endpoint(url)?,
            None => canonical.clone(),
        };
        let token = match env("ORCH_MCP_TOKEN")? {
            Some(token) => token,
            None => {
                // Never let an independent MCP endpoint silently inherit a Hub admin secret.
                ensure!(
                    explicit.is_none() || (hub.is_some() && mcp == canonical),
                    "set ORCH_MCP_TOKEN for an independent ORCH_MCP_URL"
                );
                env("ORCH_ADMIN_TOKEN")?.context("set ORCH_ADMIN_TOKEN or ORCH_MCP_TOKEN")?
            }
        };
        ensure!(
            !token.trim().is_empty() && token == token.trim(),
            "invalid empty or padded token"
        );
        let prefer_mcp = explicit.is_some() || token.starts_with("orch_mcp_");
        Ok(Self {
            client: http_client()?,
            base,
            token,
            independent: mcp != canonical,
            prefer_mcp,
            mcp,
        })
    }

    pub fn rest_token(&self) -> Result<&str> {
        ensure!(
            !self.independent,
            "unset independent ORCH_MCP_URL and ORCH_MCP_TOKEN before using Hub REST commands"
        );
        Ok(&self.token)
    }

    pub async fn post(&self, path: &str, tool: &str, args: Value) -> Result<Value> {
        if self.prefer_mcp {
            self.call(tool, args).await
        } else {
            hub_json(
                self.client
                    .post(format!("{}{path}", self.base))
                    .bearer_auth(self.rest_token()?)
                    .json(&args),
            )
            .await
        }
    }

    // Transport failures must not forward arbitrary proxy pages, URLs or response bodies to stdio.
    async fn rpc(&self, req: &Value) -> Result<Option<Value>> {
        let response = self
            .client
            .post(self.mcp.clone())
            .bearer_auth(&self.token)
            .json(req)
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(reqwest::Error::without_url)
            .context("MCP transport failed")?;
        ensure!(
            response.status().is_success(),
            "MCP request failed: HTTP {}",
            response.status().as_u16()
        );
        let Some(id) = req.get("id") else {
            return Ok(None);
        };
        let body: Value = limits::json(response)
            .await
            .context("invalid MCP response")?;
        let valid = match (body.get("result"), body.get("error")) {
            (Some(result), None) => result.is_object(),
            (None, Some(err)) => err["code"].is_i64() && err["message"].is_string(),
            _ => false,
        };
        ensure!(
            valid && body["jsonrpc"] == "2.0" && body.get("id") == Some(id),
            "invalid or mismatched MCP response"
        );
        Ok(Some(body))
    }

    pub async fn call(&self, name: &str, arguments: Value) -> Result<Value> {
        let rpc = self
            .rpc(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":name,"arguments":arguments}}))
            .await?
            .context("missing MCP response")?;
        if let Some(err) = rpc.get("error") {
            bail!("MCP error {}: {}", err["code"], err["message"]);
        }
        let result = &rpc["result"];
        let text = &result["content"][0];
        ensure!(text["type"] == "text", "missing MCP text result");
        let msg = text["text"].as_str().context("missing MCP text")?;
        match result.get("isError") {
            Some(Value::Bool(true)) => bail!("MCP tool error: {msg}"),
            Some(Value::Bool(false)) | None => {
                serde_json::from_str(msg).context("invalid MCP tool JSON")
            }
            _ => bail!("invalid MCP isError flag"),
        }
    }

    pub async fn print(&self, name: &str, arguments: Value) -> Result<()> {
        print_value(&self.call(name, arguments).await?)
    }

    pub async fn stdio(&self) -> Result<()> {
        use orch_mcp::JsonRpcResponse;
        let mut input = BufReader::new(tokio::io::stdin());
        let mut line = Vec::with_capacity(4096);
        let mut out_buf = Vec::with_capacity(4096);
        let mut stdout = tokio::io::stdout();
        loop {
            let response = match limits::frame(&mut input, &mut line).await? {
                Frame::Eof => break,
                Frame::Oversized => json!(JsonRpcResponse::err(
                    Value::Null,
                    -32600,
                    "request exceeds 2 MiB"
                )),
                Frame::Json if line.iter().all(u8::is_ascii_whitespace) => continue,
                Frame::Json => match serde_json::from_slice::<Value>(&line) {
                    Err(_) => json!(JsonRpcResponse::err(Value::Null, -32700, "parse error")),
                    Ok(req)
                        if req["jsonrpc"] != "2.0"
                            || !req["method"].is_string()
                            || req.get("id").is_some_and(|id| {
                                !id.is_string() && !id.is_i64() && !id.is_u64()
                            }) =>
                    {
                        json!(JsonRpcResponse::err(Value::Null, -32600, "invalid request"))
                    }
                    Ok(req) => match self.rpc(&req).await {
                        Ok(Some(response)) => response,
                        Ok(None) => continue,
                        Err(error) if req.get("id").is_none() => {
                            eprintln!("MCP notification failed: {error}");
                            continue;
                        }
                        Err(error) => json!(JsonRpcResponse::err(
                            req["id"].clone(),
                            -32000,
                            error.to_string()
                        )),
                    },
                },
            };
            out_buf.clear();
            serde_json::to_writer(&mut out_buf, &response)?;
            out_buf.push(b'\n');
            stdout.write_all(&out_buf).await?;
            stdout.flush().await?;
        }
        Ok(())
    }
}
