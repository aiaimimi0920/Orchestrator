use crate::transport::{print_value, Hub};
use anyhow::{bail, ensure, Context, Result};
use orch_protocol::TaskState;
use serde_json::{json, Value};
use tokio::time::{sleep, timeout, timeout_at, Duration, Instant};

impl Hub {
    pub async fn status(&self, task_id: &str, after_seq: u64) -> Result<Value> {
        let response = self
            .call(
                "tasks_status",
                json!({"task_id":task_id,"after_seq":after_seq}),
            )
            .await?;
        ensure!(
            response["task"]["task_id"] == task_id,
            "missing or mismatched task_id in status"
        );
        Ok(response)
    }

    pub async fn wait(&self, args: &[String]) -> Result<()> {
        let (id, secs) = match args {
            [id] => (id, 600),
            [id, flag, value] if flag == "--timeout" => (id, value.parse::<u64>()?),
            _ => bail!("usage: orch-cli wait <task_id> [--timeout <secs>]"),
        };
        let deadline = Instant::now()
            .checked_add(Duration::from_secs(secs))
            .context("timeout too large")?;
        let mut after_seq = 0;
        let mut last = "unknown";
        loop {
            let mut status = timeout_at(deadline, self.status(id, after_seq))
                .await
                .with_context(|| format!("timed out waiting for task '{id}' (state: {last})"))??;
            let state = status["task"]["state"]
                .as_str()
                .and_then(TaskState::from_str_opt)
                .context("missing or invalid task state")?;
            let previous = after_seq;
            for event in status["events"].as_array().context("missing task events")? {
                ensure!(event["task_id"] == *id, "mismatched event task_id");
                let seq = event["seq"]
                    .as_u64()
                    .context("invalid task event sequence")?;
                ensure!(seq > after_seq, "non-increasing task event sequence");
                after_seq = seq;
            }
            last = state.as_str();
            if let Some(flag) = status.get("events_more") {
                let more = flag.as_bool().context("invalid event page marker")?;
                ensure!(
                    status["next_after_seq"].as_u64() == Some(after_seq),
                    "mismatched event page cursor"
                );
                if more {
                    ensure!(after_seq > previous, "event page did not advance");
                    continue;
                }
            }
            if state.is_terminal() || state == TaskState::AwaitingInput {
                // Preserve one JSON result, not a potentially unbounded replay.
                if previous > 0 {
                    status["events_omitted_through_seq"] = json!(previous);
                }
                print_value(&status)?;
                if matches!(state, TaskState::Failed | TaskState::Cancelled) {
                    std::process::exit(1);
                }
                return Ok(());
            }
            if timeout_at(deadline, sleep(Duration::from_millis(300)))
                .await
                .is_err()
            {
                bail!("timed out waiting for task '{id}' (state: {last})");
            }
        }
    }

    pub async fn terminal(&self, args: &[String]) -> Result<()> {
        let wait = args.last().is_some_and(|s| s == "--wait");
        let (id, lines) = match &args[..args.len() - usize::from(wait)] {
            [id] => (id, 80),
            [id, n] => (id, n.parse::<u32>()?),
            _ => bail!("usage: orch-cli terminal <task_id> [lines] [--wait]"),
        };
        let mut ack = self
            .call("tasks_terminal_read", json!({"task_id":id,"lines":lines}))
            .await?;
        ensure!(ack["task_id"] == *id, "mismatched terminal receipt");
        let baseline = screen_time(&ack)?;
        if !wait {
            // A write-only token can request a capture, but cannot poll tasks_status.
            if let Some(session) = ack["session"].as_object_mut() {
                session.remove("last_screen");
            }
            ack["snapshot_pending"] = json!(true);
            return print_value(&ack);
        }
        let mut record = timeout(Duration::from_secs(3), async {
            loop {
                sleep(Duration::from_millis(100)).await;
                let mut status = self.status(id, u64::MAX).await?;
                let task = &mut status["task"];
                if screen_time(task)? > baseline
                    && task["session"]["last_screen"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty())
                {
                    return Ok::<_, anyhow::Error>(task.take());
                }
            }
        })
        .await
        .context("snapshot requested, but no newer screen arrived before timeout")??;
        record["snapshot_pending"] = json!(false);
        print_value(&record)
    }
}

fn screen_time(task: &Value) -> Result<Option<u64>> {
    task.pointer("/session/last_screen_at_ms")
        .map(|v| v.as_u64().context("invalid terminal timestamp"))
        .transpose()
}
