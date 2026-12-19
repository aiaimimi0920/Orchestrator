//! Never fall back to an unkeyed endpoint or invent another key after sending.
use crate::{receipts, transport::print_value, Hub};
use anyhow::{ensure, Context, Result};
use orch_protocol::{valid_submission_key, SubmitWorkflowDagRequest};
use rand_core::{OsRng, RngCore};
use serde_json::{json, Value};

const KEY_HINT: &str = "expected 32 lowercase hexadecimal submission key characters";
const LOOKUP_HINT: &str = "usage: orch-cli submission-lookup task|workflow <key>";

// Only before the command: neither executable arguments nor prompts are options.
pub fn prefix(args: &[String]) -> Result<(Option<&str>, &[String])> {
    if args.first().is_none_or(|a| a != "--submission-key") {
        return Ok((None, args));
    }
    let key = args.get(1).context(KEY_HINT)?;
    ensure!(valid_submission_key(key), KEY_HINT);
    ensure!(
        matches!(
            args.get(2).map(String::as_str),
            Some("dispatch-cmd" | "spawn" | "workflow-submit")
        ),
        "--submission-key must precede dispatch-cmd, spawn or workflow-submit"
    );
    Ok((Some(key), &args[2..]))
}

fn announce(key: Option<&str>, kind: &str) -> Result<String> {
    let key = match key {
        Some(key) => key.to_owned(),
        None => {
            let mut random = [0; 16];
            OsRng
                .try_fill_bytes(&mut random)
                .map_err(|_| anyhow::anyhow!("cannot generate submission key"))?;
            format!("{:032x}", u128::from_be_bytes(random))
        }
    };
    eprintln!("orch-cli submission-lookup {kind} {key}");
    Ok(key)
}

async fn request(
    hub: &Hub,
    kind: &str,
    key: &str,
    body: Option<Value>,
    force_mcp: bool,
) -> Result<Value> {
    let (path, tool) = match kind {
        "task" => ("/v1/task-submissions", "tasks_submit"),
        "workflow" => ("/v1/workflow-submissions", "workflows_submit"),
        _ => anyhow::bail!(LOOKUP_HINT),
    };
    let lookup = body.is_none();
    let args = match body {
        Some(input) => json!({"action":"submit","key":key,(kind):input}),
        None => json!({"action":"lookup","key":key}),
    };
    let result = if force_mcp {
        hub.call(tool, args).await
    } else {
        hub.post(path, tool, args).await
    };
    let mut envelope = result.context(if lookup {
        "lookup failed; not found does not rule out an in-flight or previously executed submission"
    } else {
        "submission unconfirmed; lookup the original key with the same authority before retrying"
    })?;
    ensure!(
        envelope["key"] == key
            && envelope["created"]
                .as_bool()
                .is_some_and(|created| !lookup || !created)
            && envelope[kind].is_object(),
        "missing or mismatched submission receipt"
    );
    Ok(envelope[kind].take())
}

pub async fn task(hub: &Hub, key: Option<&str>, body: Value, force_mcp: bool) -> Result<()> {
    let key = announce(key, "task")?;
    let value = request(hub, "task", &key, Some(body), force_mcp).await?;
    receipts::submitted_task(&value)?;
    receipts::task(value, None, false)
}

pub async fn workflow(hub: &Hub, key: Option<&str>, dag: SubmitWorkflowDagRequest) -> Result<()> {
    let key = announce(key, "workflow")?;
    let value = request(
        hub,
        "workflow",
        &key,
        Some(serde_json::to_value(&dag)?),
        false,
    )
    .await?;
    receipts::workflow(value, &dag)
}

pub async fn lookup(hub: &Hub, args: &[String]) -> Result<()> {
    let [kind, key] = args else {
        anyhow::bail!(LOOKUP_HINT)
    };
    ensure!(valid_submission_key(key), KEY_HINT);
    let value = request(hub, kind, key, None, false).await?;
    if kind == "task" {
        receipts::submitted_task(&value)?;
    } else {
        receipts::check_workflow(&value, None, hub.prefer_mcp)?;
    }
    // Found is success even if execution has since failed or been cancelled.
    print_value(&value)
}
