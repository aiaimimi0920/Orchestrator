//! User-triggered local Loom MCP discovery. No Hub auth, token minting or tool execution.
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::io::{IsTerminal, Read};
use std::time::Duration;

const VERSION: &str = "2025-06-18";
const MAX: usize = 256 * 1024;

fn endpoint(origin: &str) -> Result<String> {
    let port: u16 = origin
        .strip_prefix("http://127.0.0.1:")
        .unwrap_or("")
        .parse()
        .context("expected http://127.0.0.1:<port>")?;
    ensure!(
        port != 0 && origin == format!("http://127.0.0.1:{port}"),
        "invalid local origin"
    );
    Ok(format!("{origin}/mcp"))
}

async fn rpc(client: &reqwest::Client, url: &str, token: &str, body: Value) -> Result<Value> {
    let mut resp = client
        .post(url)
        .bearer_auth(token)
        .json(&body)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", VERSION)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    let id = body.get("id");
    let expected = if id.is_some() { 200 } else { 202 };
    ensure!(
        resp.status().as_u16() == expected,
        "Loom MCP HTTP {}",
        resp.status().as_u16()
    );
    if id.is_none() {
        return Ok(Value::Null);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(reqwest::Error::without_url)? {
        ensure!(
            chunk.len() <= MAX - bytes.len(),
            "Loom MCP response too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    let mut msg: Value = serde_json::from_slice(&bytes).context("invalid Loom MCP JSON")?;
    ensure!(
        msg["jsonrpc"] == "2.0"
            && msg.get("id") == id
            && msg.get("error").is_none()
            && msg["result"].is_object(),
        "unexpected Loom MCP response"
    );
    Ok(msg["result"].take())
}

pub(super) async fn run(args: &[String]) -> Result<()> {
    ensure!(
        args.len() == 1,
        "usage: orch-cli loom-discover http://127.0.0.1:<port> (share token via piped stdin)"
    );
    let url = endpoint(&args[0])?;
    ensure!(
        !std::io::stdin().is_terminal(),
        "supply share token through private stdin, not terminal or argv"
    );
    let mut raw = Vec::new();
    std::io::stdin().lock().take(128).read_to_end(&mut raw)?;
    ensure!(raw.len() < 128, "invalid share token length");
    let token = std::str::from_utf8(&raw)?.trim_end_matches(['\r', '\n']);
    ensure!(
        token
            .strip_prefix("loom_mcp_")
            .is_some_and(|s| s.len() == 43
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))),
        "expected a Loom scoped share token"
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?;
    let init = rpc(&client,&url,token,json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":VERSION,"capabilities":{},"clientInfo":{"name":"orch-cli","version":env!("CARGO_PKG_VERSION")}
    }})).await?;
    ensure!(
        init["protocolVersion"] == VERSION
            && init["serverInfo"]["name"] == "loom-hub-mcp"
            && init["capabilities"]["tools"].is_object(),
        "incompatible Loom MCP discovery"
    );
    rpc(
        &client,
        &url,
        token,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await?;
    let list = rpc(
        &client,
        &url,
        token,
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
    )
    .await?;
    ensure!(
        list.get("nextCursor").is_none(),
        "incomplete Loom tool list"
    );
    let tools = list["tools"].as_array().context("missing Loom tools")?;
    ensure!(tools.len() <= 256, "too many Loom tools");
    let mut names = std::collections::BTreeSet::new();
    for tool in tools {
        let name = tool["name"].as_str().context("missing Loom tool name")?;
        ensure!(
            !name.is_empty()
                && name.len() <= 128
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                && names.insert(name),
            "invalid or duplicate Loom tool name"
        );
    }
    println!(
        "{}",
        json!({"scope":"discovery_only","protocolVersion":VERSION,"tools":names})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_local_origin_only() {
        assert_eq!(
            endpoint("http://127.0.0.1:8123").unwrap(),
            "http://127.0.0.1:8123/mcp"
        );
        for value in [
            "http://localhost:8123",
            "http://127.0.0.1:0",
            "http://127.0.0.1:80@elsewhere",
            "http://127.0.0.1:8123/",
            "http://127.0.0.1:08123",
        ] {
            assert!(endpoint(value).is_err());
        }
    }
}
