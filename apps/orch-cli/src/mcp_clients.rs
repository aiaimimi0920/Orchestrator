use crate::transport::{hub_json, print_value, Hub};
use anyhow::{ensure, Context, Result};
use orch_protocol::{CreateMcpShareTokenRequest, CreateMcpShareTokenResponse, McpClient};
use serde_json::json;
use std::collections::HashSet;

const INVENTORY: &str = "cannot verify MCP client list; check Hub version and registration state";
const UNCONFIRMED: &str = "MCP client change unconfirmed; check mcp-token-list before retrying";

async fn inventory(hub: &Hub, url: &str, token: &str) -> Result<Vec<McpClient>> {
    let data = hub_json(hub.client.get(url).bearer_auth(token))
        .await
        .context(INVENTORY)?;
    let clients: Vec<McpClient> =
        serde_json::from_value(data).map_err(|_| anyhow::anyhow!(INVENTORY))?;
    let mut seen = HashSet::new();
    ensure!(
        clients.len() <= McpClient::LIMIT
            && clients
                .iter()
                .all(|c| c.valid() && seen.insert(&c.token_id)),
        INVENTORY
    );
    Ok(clients)
}

fn requested(args: &[String]) -> Result<CreateMcpShareTokenRequest> {
    ensure!(
        args.len() <= 2,
        "usage: orch-cli mcp-token-create [label] [scopes_csv]"
    );
    let label = args
        .first()
        .cloned()
        .unwrap_or_else(|| "external-ai".into());
    let scopes = args
        .get(1)
        .map(String::as_str)
        .unwrap_or("tasks_read")
        .split(',')
        .map(|s| {
            serde_json::from_value(json!(s.trim()))
                .map_err(|_| anyhow::anyhow!("unknown MCP scope"))
        })
        .collect::<Result<Vec<_>>>()?;
    McpClient::validate_permissions(&label, &scopes).map_err(anyhow::Error::msg)?;
    Ok(CreateMcpShareTokenRequest {
        label,
        scopes,
        ttl_secs: 86_400,
    })
}

fn valid_bearer(value: &str) -> bool {
    let Some((payload, mac)) = value
        .strip_prefix("orch_mcp_client2_")
        .and_then(|s| s.split_once('.'))
    else {
        return false;
    };
    (1..=8192).contains(&payload.len())
        && mac.len() == 43
        && payload
            .bytes()
            .chain(mac.bytes())
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub async fn manage(hub: &Hub, cmd: &str, args: &[String]) -> Result<()> {
    let token = hub.rest_token()?;
    ensure!(
        !hub.prefer_mcp,
        "use an administrative Hub connection, not an MCP bearer"
    );
    let url = format!("{}/v1/mcp/tokens", hub.base);
    match cmd {
        "mcp-token-list" => {
            ensure!(args.is_empty(), "usage: orch-cli mcp-token-list");
            print_value(&json!(inventory(hub, &url, token).await?))
        }
        "mcp-token-revoke" => {
            let [id] = args else {
                anyhow::bail!("usage: orch-cli mcp-token-revoke <token_id>")
            };
            ensure!(McpClient::valid_id(id), "invalid MCP token id");
            let result = hub_json(hub.client.delete(format!("{url}/{id}")).bearer_auth(token))
                .await
                .context(UNCONFIRMED)?;
            ensure!(
                result["token_id"] == id.as_str() && result["revoked"].is_boolean(),
                UNCONFIRMED
            );
            print_value(&json!({"token_id":id,"revoked":result["revoked"]}))
        }
        "mcp-token-create" => {
            let req = requested(args)?;
            // A legacy Hub can still issue unrevocable v1 tokens. Probe
            // management support before performing any credential mutation.
            let existing = inventory(hub, &url, token).await?;
            let result = hub_json(hub.client.post(url).bearer_auth(token).json(&req))
                .await
                .context(UNCONFIRMED)?;
            let issued: CreateMcpShareTokenResponse =
                serde_json::from_value(result).map_err(|_| anyhow::anyhow!(UNCONFIRMED))?;
            ensure!(
                McpClient::from(&issued).valid()
                    && issued.label == req.label
                    && issued.scopes == req.scopes
                    && valid_bearer(&issued.mcp_token)
                    && !existing.iter().any(|c| c.token_id == issued.token_id),
                UNCONFIRMED
            );
            print_value(&json!(issued))
        }
        _ => unreachable!(),
    }
}
