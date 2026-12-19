use crate::receipts::UNCONFIRMED;
use crate::resources::check_task_id;
use crate::transport::{hub_json, print_value, Hub};
use anyhow::{bail, ensure, Context, Result};
use orch_protocol::{
    TaskRecord, TaskState, TurnAction, TurnActionRequest, TurnReceipt, TurnTarget,
};
use serde_json::json;

impl Hub {
    pub async fn run_turn_command(&self, cmd: &str, args: &[String]) -> Result<()> {
        let mut idx = 0;
        let mut explicit_expected: Option<TurnTarget> = None;
        if args.get(idx).map(String::as_str) == Some("--expected") {
            let raw = args
                .get(idx + 1)
                .context("missing JSON value after --expected")?;
            explicit_expected =
                Some(serde_json::from_str(raw).context("invalid --expected TurnTarget JSON")?);
            idx += 2;
        }
        let rest = &args[idx..];
        let (task_id, verb, tail): (&str, &str, &[String]) = match cmd {
            "turn-action" => {
                let tid = rest.first().context(
                    "usage: orch-cli turn-action [--expected <json>] <task_id> <approve|reject|reply|interrupt|terminal|cancel|release|review|reopen> [arg...]",
                )?;
                let act = rest.get(1).context(
                    "usage: orch-cli turn-action [--expected <json>] <task_id> <approve|reject|reply|interrupt|terminal|cancel|release|review|reopen> [arg...]",
                )?;
                (tid.as_str(), act.as_str(), &rest[2..])
            }
            "release" => {
                ensure!(
                    rest.len() == 1,
                    "usage: orch-cli release [--expected <json>] <task_id>"
                );
                (rest[0].as_str(), "release", &[])
            }
            "review" => match rest {
                [tid] => (tid.as_str(), "review", &[]),
                [tid, flag] if flag == "--reopen" => (tid.as_str(), "reopen", &[]),
                _ => bail!("usage: orch-cli review [--expected <json>] <task_id> [--reopen]"),
            },
            _ => unreachable!(),
        };

        check_task_id(task_id)?;
        let action = parse_turn_action(verb, tail)?;

        let expected = match explicit_expected {
            Some(exp) => {
                ensure!(
                    exp.task_id == task_id,
                    "expected TurnTarget task_id does not match '{task_id}'"
                );
                exp
            }
            None => self.fetch_turn_target(task_id).await?,
        };

        let raw_receipt = if self.prefer_mcp {
            self.call(
                "tasks_turn_action",
                json!({
                    "task_id": task_id,
                    "expected": &expected,
                    "action": &action,
                }),
            )
            .await
            .context(UNCONFIRMED)?
        } else {
            let req = TurnActionRequest {
                expected: expected.clone(),
                action: action.clone(),
            };
            hub_json(
                self.client
                    .post(format!("{}/v1/tasks/{task_id}/turn-action", self.base))
                    .bearer_auth(self.rest_token()?)
                    .json(&req),
            )
            .await
            .context(UNCONFIRMED)?
        };

        let receipt: TurnReceipt =
            serde_json::from_value(raw_receipt).map_err(|_| anyhow::anyhow!(UNCONFIRMED))?;
        verify_turn_receipt(task_id, &expected, verb, &receipt)?;
        print_value(&serde_json::to_value(&receipt)?)
    }

    async fn fetch_turn_target(&self, task_id: &str) -> Result<TurnTarget> {
        let raw_task = if self.prefer_mcp {
            let status = self.status(task_id, u64::MAX).await?;
            status["task"].clone()
        } else {
            hub_json(
                self.client
                    .get(format!("{}/v1/tasks/{task_id}", self.base))
                    .bearer_auth(self.rest_token()?),
            )
            .await?
        };
        let record: TaskRecord = serde_json::from_value(raw_task)
            .context("invalid task record from Hub; verify Hub version before acting")?;
        ensure!(
            record.task_id == task_id,
            "mismatched task_id from Hub before turn-action"
        );
        Ok(TurnTarget::from(&record))
    }
}

fn parse_turn_action(verb: &str, tail: &[String]) -> Result<TurnAction> {
    let joined_opt = || {
        (!tail.is_empty())
            .then(|| tail.join(" "))
            .filter(|s| !s.trim().is_empty())
    };
    Ok(match verb {
        "approve" => TurnAction::Approve {
            approved: true,
            reason: joined_opt(),
        },
        "reject" => TurnAction::Approve {
            approved: false,
            reason: joined_opt(),
        },
        "reply" => {
            let message = joined_opt().context("reply message cannot be empty")?;
            TurnAction::Reply { message }
        }
        "interrupt" => {
            ensure!(tail.is_empty(), "interrupt takes no extra arguments");
            TurnAction::Interrupt {}
        }
        "terminal" => {
            let lines = match tail {
                [] => 80,
                [n] => n.parse::<u32>().context("terminal lines must be u32")?,
                _ => bail!("terminal takes at most one [lines] argument"),
            };
            TurnAction::Terminal { lines }
        }
        "cancel" => {
            ensure!(tail.is_empty(), "cancel takes no extra arguments");
            TurnAction::Cancel {}
        }
        "release" => {
            ensure!(tail.is_empty(), "release takes no extra arguments");
            TurnAction::Release {}
        }
        "review" => {
            ensure!(tail.is_empty(), "review takes no extra arguments");
            TurnAction::Review { reviewed: true }
        }
        "reopen" => {
            ensure!(tail.is_empty(), "reopen takes no extra arguments");
            TurnAction::Review { reviewed: false }
        }
        other => bail!(
            "unknown turn-action '{other}'; expected approve | reject | reply | interrupt | terminal | cancel | release | review | reopen"
        ),
    })
}

fn verify_turn_receipt(
    task_id: &str,
    expected: &TurnTarget,
    verb: &str,
    receipt: &TurnReceipt,
) -> Result<()> {
    ensure!(
        receipt.target.task_id == task_id && receipt.target.created_at_ms == expected.created_at_ms,
        UNCONFIRMED
    );
    let ok = match verb {
        "approve" => {
            receipt.action == "approve"
                && matches!(
                    receipt.target.state,
                    TaskState::Queued | TaskState::Dispatched | TaskState::Running
                )
        }
        "reject" => receipt.action == "reject" && receipt.target.state == TaskState::Cancelled,
        "reply" => {
            receipt.action == "reply"
                && receipt.target.attempt.turn_count > expected.attempt.turn_count
                && matches!(
                    receipt.target.state,
                    TaskState::Queued | TaskState::Dispatched | TaskState::Running
                )
        }
        "interrupt" => receipt.action == "interrupt",
        "terminal" => receipt.action == "terminal",
        "cancel" => receipt.action == "cancel" && receipt.target.state == TaskState::Cancelled,
        "release" => {
            receipt.action == "release"
                && receipt.target.state == TaskState::Succeeded
                && receipt.target.resident_release.is_some()
        }
        "review" => {
            receipt.action == "review"
                && receipt.target.state == TaskState::Failed
                && receipt.reviewed == Some(true)
        }
        "reopen" => {
            receipt.action == "review"
                && receipt.target.state == TaskState::Failed
                && receipt.reviewed == Some(false)
        }
        _ => false,
    };
    ensure!(ok, UNCONFIRMED);
    Ok(())
}
