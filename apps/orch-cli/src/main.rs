//! Operator CLI & `mcp-stdio` Bridge (`orch-cli`).

use anyhow::{Context, Result};
use orch_protocol::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
mod limits;
mod mcp_clients;
mod polling;
mod receipts;
mod resources;
mod spawn;
mod submission;
mod transport;
mod turn_actions;
use transport::{hub_json, print_json, Hub};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (key, args) = submission::prefix(&args)?;
    if args.first().map(String::as_str) == Some("loom-discover") {
        return loom_discovery::run(&args[1..]).await;
    }
    let cmd = args.first().map(String::as_str).unwrap_or("status");
    if cmd == "status" {
        return transport::public_health().await;
    }
    let hub = Hub::from_env()?;
    let Hub { client, base, .. } = &hub;

    match cmd {
        "pair-create" => {
            let label = args.get(1).cloned().unwrap_or_else(|| "new-pc".into());
            print_json(
                client
                    .post(format!("{base}/v1/pairing/codes"))
                    .bearer_auth(hub.rest_token()?)
                    .json(&CreatePairingCodeRequest {
                        label,
                        ttl_secs: 3600,
                    }),
            )
            .await?;
        }
        "mcp-token-create" | "mcp-token-list" | "mcp-token-revoke" => {
            mcp_clients::manage(&hub, cmd, &args[1..]).await?;
        }
        "nodes" if hub.prefer_mcp => hub.print("nodes_list", json!({})).await?,
        "nodes" => {
            print_json(
                client
                    .get(format!("{base}/v1/nodes"))
                    .bearer_auth(hub.rest_token()?),
            )
            .await?;
        }
        "node-remove" => {
            let node_id = args
                .get(1)
                .context("usage: orch-cli node-remove <node_id>")?;
            hub.remove_node(node_id).await?;
        }
        "account-remove" => {
            let account_id = args
                .get(1)
                .context("usage: orch-cli account-remove <account_id>")?;
            hub.edit_account(account_id, None).await?;
        }
        "snapshot-push" => {
            let token = hub.rest_token()?;
            let project_id = args
                .get(1)
                .context("usage: orch-cli snapshot-push <project_id> <workspace_dir>")?;
            let dir = args
                .get(2)
                .context("usage: orch-cli snapshot-push <project_id> <workspace_dir>")?;
            let (url, key) = hub.snapshot_url(project_id)?;
            let bundle = orch_drivers::snapshot::pack_workspace_snapshot(
                std::path::Path::new(dir),
                project_id,
            )?;
            let body = orch_drivers::snapshot::encode_bundle(&bundle)?;
            let size = body.len();
            let resp = client
                .put(url)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .body(body)
                .send()
                .await
                .map_err(reqwest::Error::without_url)?;
            if !resp.status().is_success() {
                anyhow::bail!("snapshot-push failed: HTTP {}", resp.status());
            }
            let v: Value = limits::json(resp).await?;
            anyhow::ensure!(
                v["stored"] == true
                    && v["object_key"] == key
                    && v["bytes"].as_u64() == Some(size as u64),
                "snapshot upload unconfirmed; inspect the stored object before retrying"
            );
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
                .get(hub.snapshot_url(project_id)?.0)
                .bearer_auth(hub.rest_token()?)
                .send()
                .await
                .map_err(reqwest::Error::without_url)?;
            if !resp.status().is_success() {
                anyhow::bail!("snapshot-pull failed: HTTP {}", resp.status());
            }
            let bundle: orch_drivers::snapshot::WorkspaceSnapshotBundle =
                limits::json(resp).await?;
            anyhow::ensure!(
                bundle.project_id == *project_id,
                "workspace snapshot project mismatch"
            );
            let written =
                orch_drivers::snapshot::restore_new_workspace(&bundle, std::path::Path::new(dest))?;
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
        "tasks" if hub.prefer_mcp => hub.print("tasks_list", json!({"limit":50})).await?,
        "tasks" => {
            print_json(
                client
                    .get(format!("{base}/v1/tasks"))
                    .bearer_auth(hub.rest_token()?),
            )
            .await?;
        }
        "approve" | "reject" => {
            let task_id = args
                .get(1)
                .context("usage: orch-cli approve|reject <task_id> [reason]")?;
            let mut decision = json!({"approved":cmd=="approve"});
            resources::check_task_id(task_id)?;
            if let Some(reason) = args.get(2) {
                decision["reason"] = json!(reason);
            }
            if hub.prefer_mcp {
                decision["task_id"] = json!(task_id);
            }
            let result = hub
                .post(
                    &format!("/v1/tasks/{task_id}/approve"),
                    "tasks_approve",
                    decision,
                )
                .await
                .context(receipts::UNCONFIRMED)?;
            receipts::task(result, Some(task_id), cmd == "reject")?;
        }
        "cancel" => {
            let task_id = args.get(1).context("usage: orch-cli cancel <task_id>")?;
            resources::check_task_id(task_id)?;
            let result = if hub.prefer_mcp {
                hub.call("tasks_cancel", json!({"task_id":task_id})).await?
            } else {
                hub_json(
                    client
                        .post(format!("{base}/v1/tasks/{task_id}/cancel"))
                        .bearer_auth(hub.rest_token()?),
                )
                .await?
            };
            anyhow::ensure!(
                result["task_id"].as_str() == Some(task_id.as_str()),
                "missing or mismatched task_id in cancellation response"
            );
            anyhow::ensure!(
                result["cancelled"]
                    .as_bool()
                    .context("missing or invalid cancelled flag")?,
                "task '{task_id}' was not cancelled (not found or already finished)"
            );
            println!("{}", serde_json::to_string_pretty(&result)?);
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
            anyhow::ensure!(
                (1..=86_400).contains(&secs),
                "cooldown seconds must be 1..86400"
            );
            hub.edit_account(&account_id, Some(secs)).await?;
        }
        "workflow-submit" => {
            let file_path = args
                .get(1)
                .context("usage: orch-cli workflow-submit <dag.json>")?;
            let raw = std::fs::read_to_string(file_path)?;
            let dag: SubmitWorkflowDagRequest = serde_json::from_str(&raw)?;
            submission::workflow(&hub, key, dag).await?;
        }
        "submission-lookup" => submission::lookup(&hub, &args[1..]).await?,
        "dispatch-cmd" => {
            let project = args.get(1).cloned();
            let program = args
                .get(2)
                .cloned()
                .context("usage: orch-cli dispatch-cmd <project> <program> [args...]")?;
            let prog_args: Vec<String> = args.iter().skip(3).cloned().collect();
            let req = SubmitTaskRequest {
                title: format!("Run {program}"),
                target_kind: Default::default(),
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
                parent_task_id: None,
                requires_approval: false,
                max_retries: 0,
                retry_on_disconnect: false,
                timeout_secs: Some(600),
            };
            submission::task(&hub, key, serde_json::to_value(req)?, false).await?;
        }
        "reply" => {
            let task_id = args
                .get(1)
                .cloned()
                .context("usage: orch-cli reply <task_id> <message...>")?;
            let message = args.iter().skip(2).cloned().collect::<Vec<_>>().join(" ");
            if message.trim().is_empty() {
                anyhow::bail!("usage: orch-cli reply <task_id> <message...>");
            }
            let result = hub
                .call(
                    "tasks_reply",
                    json!({ "task_id": task_id, "message": message }),
                )
                .await
                .context(receipts::UNCONFIRMED)?;
            receipts::task(result, Some(&task_id), false)?;
        }
        "ask" => {
            let mut task_id = std::env::var("ORCH_TASK_ID").ok();
            let mut idx = 1;
            if args.get(1).map(String::as_str) == Some("--task") {
                task_id = args.get(2).cloned();
                idx = 3;
            }
            let tid = task_id.context(
                "usage: orch-cli ask [--task <task_id>] <question...> (or set ORCH_TASK_ID)",
            )?;
            let question = args.iter().skip(idx).cloned().collect::<Vec<_>>().join(" ");
            if question.trim().is_empty() {
                anyhow::bail!("question cannot be empty");
            }
            hub.print(
                "tasks_request_input",
                json!({ "task_id": tid, "question": question }),
            )
            .await?;
        }
        "spawn" => {
            submission::task(&hub, key, spawn::arguments(args)?, true).await?;
        }
        "wait" => hub.wait(&args[1..]).await?,
        "children" => {
            let task_id = args
                .get(1)
                .cloned()
                .or_else(|| std::env::var("ORCH_TASK_ID").ok())
                .context("usage: orch-cli children [task_id] (or set ORCH_TASK_ID)")?;
            let status = hub.status(&task_id, u64::MAX).await?;
            let children = status["children"]
                .as_array()
                .context("missing MCP children")?;
            println!("{}", serde_json::to_string_pretty(&children)?);
        }
        "terminal" => hub.terminal(&args[1..]).await?,
        "turn-action" | "release" | "review" => {
            hub.run_turn_command(cmd, &args[1..]).await?;
        }
        "interrupt" => {
            let task_id = args
                .get(1)
                .cloned()
                .context("usage: orch-cli interrupt <task_id>")?;
            hub.print("tasks_interrupt", json!({ "task_id": task_id }))
                .await?;
        }
        "mcp-stdio" => hub.stdio().await?,
        other => {
            anyhow::bail!(
                "unknown subcommand '{other}'. Supported: status | pair-create | mcp-token-create | mcp-token-list | mcp-token-revoke | nodes | node-remove | account-remove | snapshot-push | snapshot-pull | tasks | approve | reject | reply | ask | spawn | wait | children | terminal | interrupt | cancel | release | review | turn-action | cooldown | workflow-submit | dispatch-cmd | submission-lookup | mcp-stdio | loom-discover"
            );
        }
    }
    Ok(())
}

mod loom_discovery;
