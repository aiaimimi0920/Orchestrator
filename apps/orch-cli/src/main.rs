//! Operator CLI & `mcp-stdio` Bridge (`orch-cli`).

use anyhow::{Context, Result};
use orch_protocol::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

async fn print_json(request: reqwest::RequestBuilder) -> Result<()> {
    let response = request.send().await.map_err(reqwest::Error::without_url)?;
    anyhow::ensure!(
        response.status().is_success(),
        "hub request failed: HTTP {}",
        response.status()
    );
    let body: Value = response.json().await.map_err(reqwest::Error::without_url)?;
    println!("{}", serde_json::to_string_pretty(&body)?);
    Ok(())
}

fn parse_scope(name: &str) -> Result<McpTokenScope> {
    match name.trim() {
        "nodes_read" => Ok(McpTokenScope::NodesRead),
        "tasks_read" => Ok(McpTokenScope::TasksRead),
        "tasks_write" => Ok(McpTokenScope::TasksWrite),
        "tasks_approve" => Ok(McpTokenScope::TasksApprove),
        "accounts_read" => Ok(McpTokenScope::AccountsRead),
        "accounts_lease" => Ok(McpTokenScope::AccountsLease),
        "admin" => Ok(McpTokenScope::Admin),
        other => anyhow::bail!("unknown scope '{other}'"),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let hub_url =
        std::env::var("ORCH_HUB_URL").unwrap_or_else(|_| "http://127.0.0.1:4890".to_string());
    let token = std::env::var("ORCH_MCP_TOKEN")
        .ok()
        .or_else(|| std::env::var("ORCH_ADMIN_TOKEN").ok())
        .unwrap_or_else(|| "orch_dev_admin_token_change_me".to_string());

    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("status");

    let client = reqwest::Client::new();
    let base = hub_url.trim_end_matches('/');

    match cmd {
        "status" => {
            print_json(client.get(format!("{base}/v1/health"))).await?;
        }
        "pair-create" => {
            let label = args.get(1).cloned().unwrap_or_else(|| "new-pc".into());
            print_json(
                client
                    .post(format!("{base}/v1/pairing/codes"))
                    .bearer_auth(&token)
                    .json(&CreatePairingCodeRequest {
                        label,
                        ttl_secs: 3600,
                    }),
            )
            .await?;
        }
        "mcp-token-create" => {
            let label = args.get(1).cloned().unwrap_or_else(|| "external-ai".into());
            let scopes_csv = args
                .get(2)
                .map(String::as_str)
                .unwrap_or("nodes_read,tasks_read,tasks_write");
            let scopes = scopes_csv
                .split(',')
                .map(parse_scope)
                .collect::<Result<Vec<_>>>()?;
            print_json(
                client
                    .post(format!("{base}/v1/mcp/tokens"))
                    .bearer_auth(&token)
                    .json(&CreateMcpShareTokenRequest {
                        label,
                        scopes,
                        ttl_secs: 86_400,
                    }),
            )
            .await?;
        }
        "nodes" => {
            print_json(client.get(format!("{base}/v1/nodes")).bearer_auth(&token)).await?;
        }
        "node-remove" => {
            let node_id = args
                .get(1)
                .context("usage: orch-cli node-remove <node_id>")?;
            print_json(
                client
                    .delete(format!("{base}/v1/nodes/{node_id}"))
                    .bearer_auth(&token),
            )
            .await?;
        }
        "account-remove" => {
            let account_id = args
                .get(1)
                .context("usage: orch-cli account-remove <account_id>")?;
            print_json(
                client
                    .delete(format!("{base}/v1/accounts/{account_id}"))
                    .bearer_auth(&token),
            )
            .await?;
        }
        "snapshot-push" => {
            let project_id = args
                .get(1)
                .context("usage: orch-cli snapshot-push <project_id> <workspace_dir>")?;
            let dir = args
                .get(2)
                .context("usage: orch-cli snapshot-push <project_id> <workspace_dir>")?;
            let bundle = orch_drivers::snapshot::pack_workspace_snapshot(
                std::path::Path::new(dir),
                project_id,
            )?;
            let resp = client
                .put(format!(
                    "{base}/v1/snapshots/snapshots/{project_id}/latest.bundle.json"
                ))
                .bearer_auth(&token)
                .json(&bundle)
                .send()
                .await?;
            if !resp.status().is_success() {
                anyhow::bail!("snapshot-push failed: HTTP {}", resp.status());
            }
            let v: Value = resp.json().await?;
            println!("{}", serde_json::to_string_pretty(&v)?);
        }
        "snapshot-pull" => {
            let project_id = args
                .get(1)
                .context("usage: orch-cli snapshot-pull <project_id> <dest_dir>")?;
            let dest = args
                .get(2)
                .context("usage: orch-cli snapshot-pull <project_id> <dest_dir>")?;
            let resp = client
                .get(format!(
                    "{base}/v1/snapshots/snapshots/{project_id}/latest.bundle.json"
                ))
                .bearer_auth(&token)
                .send()
                .await?;
            if !resp.status().is_success() {
                anyhow::bail!("snapshot-pull failed: HTTP {}", resp.status());
            }
            let bundle: orch_drivers::snapshot::WorkspaceSnapshotBundle = resp.json().await?;
            anyhow::ensure!(
                bundle.project_id == *project_id,
                "workspace snapshot project mismatch"
            );
            let written = orch_drivers::snapshot::unpack_workspace_snapshot(
                &bundle,
                std::path::Path::new(dest),
            )?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "project_id": project_id,
                    "dest": dest,
                    "files_total": bundle.files.len(),
                    "files_written": written,
                    "bundle_sha256": bundle.bundle_sha256
                }))?
            );
        }
        "tasks" => {
            print_json(client.get(format!("{base}/v1/tasks")).bearer_auth(&token)).await?;
        }
        "approve" | "reject" => {
            let task_id = args
                .get(1)
                .context("usage: orch-cli approve|reject <task_id> [reason]")?;
            let reason = args.get(2).cloned();
            print_json(
                client
                    .post(format!("{base}/v1/tasks/{task_id}/approve"))
                    .bearer_auth(&token)
                    .json(&ApproveTaskRequest {
                        approved: cmd == "approve",
                        reason,
                    }),
            )
            .await?;
        }
        "cancel" => {
            let task_id = args.get(1).context("usage: orch-cli cancel <task_id>")?;
            print_json(
                client
                    .post(format!("{base}/v1/tasks/{task_id}/cancel"))
                    .bearer_auth(&token),
            )
            .await?;
        }
        "cooldown" => {
            let account_id = args
                .get(1)
                .cloned()
                .context("usage: orch-cli cooldown <account_id> [seconds]")?;
            let secs: u64 = args
                .get(2)
                .map(|s| s.parse())
                .transpose()
                .context("cooldown seconds must be a non-negative integer")?
                .unwrap_or(120);
            print_json(
                client
                    .post(format!("{base}/v1/accounts/cooldown"))
                    .bearer_auth(&token)
                    .json(&ReportAccountCooldownRequest {
                        account_id,
                        cooldown_secs: secs,
                        mark_unhealthy: false,
                        reason: Some("CLI manual cooldown".into()),
                    }),
            )
            .await?;
        }
        "workflow-submit" => {
            let file_path = args
                .get(1)
                .context("usage: orch-cli workflow-submit <dag.json>")?;
            let raw = std::fs::read_to_string(file_path)?;
            let dag: SubmitWorkflowDagRequest = serde_json::from_str(&raw)?;
            print_json(
                client
                    .post(format!("{base}/v1/workflows"))
                    .bearer_auth(&token)
                    .json(&dag),
            )
            .await?;
        }
        "dispatch-cmd" => {
            let project = args.get(1).cloned();
            let program = args
                .get(2)
                .cloned()
                .context("usage: orch-cli dispatch-cmd <project> <program> [args...]")?;
            let prog_args: Vec<String> = args.iter().skip(3).cloned().collect();
            let req = SubmitTaskRequest {
                title: format!("Run {program}"),
                project_id: project,
                pinned_node_id: None,
                affinity: AffinityMode::PreferLocal,
                required_os: None,
                required_tags: vec![],
                payload: TaskPayload::BuildTest {
                    command: program,
                    args: prog_args,
                    env: BTreeMap::new(),
                },
                resource_leases: vec![],
                depends_on: vec![],
                requires_approval: false,
                max_retries: 1,
                timeout_secs: Some(600),
            };
            print_json(
                client
                    .post(format!("{base}/v1/tasks"))
                    .bearer_auth(&token)
                    .json(&req),
            )
            .await?;
        }
        "mcp-stdio" => {
            let stdin = tokio::io::stdin();
            let mut stdout = tokio::io::stdout();
            let mut lines = BufReader::new(stdin).lines();
            while let Some(line) = lines.next_line().await? {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(rpc_val) = serde_json::from_str::<Value>(trimmed) else {
                    let err_line = json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": { "code": -32700, "message": "parse error" }
                    });
                    stdout.write_all(format!("{err_line}\n").as_bytes()).await?;
                    stdout.flush().await?;
                    continue;
                };
                let resp = client
                    .post(format!("{base}/mcp"))
                    .bearer_auth(&token)
                    .json(&rpc_val)
                    .send()
                    .await?;
                if resp.status().as_u16() != 202 {
                    let body = resp.text().await?;
                    if !body.trim().is_empty() {
                        stdout
                            .write_all(format!("{}\n", body.trim()).as_bytes())
                            .await?;
                        stdout.flush().await?;
                    }
                }
            }
        }
        other => {
            anyhow::bail!(
                "unknown subcommand '{other}'. Supported: status | pair-create | mcp-token-create | nodes | node-remove | account-remove | snapshot-push | snapshot-pull | tasks | approve | reject | cancel | cooldown | workflow-submit | dispatch-cmd | mcp-stdio"
            );
        }
    }
    Ok(())
}
