use super::*;
use pipe::{receive, send};
use std::collections::VecDeque;
mod models;
type Wire = BufReader<NamedPipeServer>;

async fn call(stream: &mut Wire, id: u64, method: &str, params: Value) -> Result<Value> {
    send(
        stream.get_mut(),
        &json!({"id":id,"method":method,"params":params}),
    )
    .await?;
    let mut buf = Vec::new();
    loop {
        let msg = receive(stream, &mut buf).await?;
        if msg.get("id").is_some() {
            ensure!(
                msg["id"] == id
                    && msg.get("method").is_none()
                    && msg["result"].is_object()
                    && msg.get("error").is_none(),
                "resident request failed or mismatched: {method}"
            );
            return Ok(msg);
        }
        ensure!(
            msg["method"].is_string() && msg["method"] != "turn/completed",
            "unexpected resident notification during {method}"
        );
    }
}

// The cwd is implicit. Do not grant extra roots (including TEMP), network
// access or a broader policy when continuing a previously approved turn.
fn sandbox(writable: bool) -> Value {
    if writable {
        json!({"type":"workspaceWrite","writableRoots":[],"networkAccess":false,
            "excludeTmpdirEnvVar":true,"excludeSlashTmp":true})
    } else {
        json!({"type":"readOnly","networkAccess":false})
    }
}

fn thread_params(cwd: &Path, writable: bool, model: &str, can_ask: bool) -> Value {
    let mut instructions = if writable {
        String::from("Implement only the approved task in this project. Do not start other agents, publish, or deploy.")
    } else {
        String::from("Read-only review. Do not start other agents.")
    };
    let tools = if can_ask {
        instructions
            .push_str(" If operator input is needed, use orch_ask once, then finish the turn.");
        json!([{"type":"function","name":"orch_ask",
            "description":"Ask this task's operator a question, then finish this turn.",
            "inputSchema":{"type":"object","properties":{"question":{"type":"string"}},"required":["question"],"additionalProperties":false}}])
    } else {
        instructions.push_str(
            " Do not contact the Hub or run orch-cli. Report any blockers in your final answer.",
        );
        json!([])
    };
    let mut params = json!({
        "model":model,"allowProviderModelFallback":false,
        "cwd":cwd,"ephemeral":true,"sandbox":pipe::sandbox_name(writable),"approvalPolicy":"never",
        "config":{"mcp_servers":{},"features.multi_agent":false},
        "developerInstructions":instructions,"dynamicTools":tools
    });
    if writable {
        params["config"]["sandbox_workspace_write"] = json!({"writable_roots":[],"network_access":false,
            "exclude_tmpdir_env_var":true,"exclude_slash_tmp":true});
    }
    params
}

pub(super) async fn initialize(
    stream: &mut Wire,
    config: &placement::Config,
    cwd: &Path,
    address: &str,
    job: &str,
    writable: bool,
    can_ask: bool,
) -> Result<String> {
    send(
        stream.get_mut(),
        &json!({"codex":config.codex,"codex_home":config.codex_home,"address":address,"job":job,"writable":writable}),
    )
    .await?;
    ensure!(
        receive(stream, &mut Vec::new()).await? == json!({"contained":true}),
        "resident process containment not confirmed"
    );
    call(
        stream,
        1,
        "initialize",
        json!({
            "clientInfo":{"name":"orchestrator","title":null,"version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true,"requestAttestation":false}
        }),
    )
    .await?;
    send(stream.get_mut(), &json!({"method":"initialized"})).await?;
    let model = models::select(stream).await?;
    let response = call(
        stream,
        2,
        "thread/start",
        thread_params(cwd, writable, model, can_ask),
    )
    .await?;
    let result = &response["result"];
    ensure!(result["model"] == model, "resident model not confirmed");
    ensure!(
        result["sandbox"] == sandbox(writable)
            && result["approvalPolicy"] == "never"
            && result["thread"]["ephemeral"] == true
            && placement::local_dir(Path::new(
                result["cwd"].as_str().context("missing resident cwd")?
            ))? == cwd,
        "approved resident policy or project not confirmed"
    );
    Ok(result["thread"]["id"]
        .as_str()
        .filter(|v| !v.is_empty())
        .context("missing resident thread")?
        .to_owned())
}

fn receipt(
    params: &Value,
    thread: &str,
    turn: &str,
    interrupted: bool,
    answer: Option<String>,
    handle: &str,
) -> Result<ExecutionOutcome> {
    let done = &params["turn"];
    ensure!(
        params["threadId"] == thread && done["id"] == turn,
        "unrelated Herdr completion"
    );
    let (kind, exit_code, summary) =
        match done["status"].as_str() {
            Some("completed") if done["error"].is_null() => {
                let text =
                    answer
                        .or_else(|| {
                            done["items"].as_array()?.iter().rev().find(|i| {
                                i["type"] == "agentMessage" && i["phase"] != "commentary"
                            })?["text"]
                                .as_str()
                                .map(str::to_owned)
                        })
                        .filter(|s| !s.trim().is_empty())
                        .context("missing final resident answer")?;
                (ExecutionOutcomeKind::Completed, 0, log_preview(text))
            }
            Some("interrupted") if interrupted => (
                ExecutionOutcomeKind::AwaitingInput,
                0,
                "本轮已打断，原驻留终端已保留。请补充指令。".into(),
            ),
            Some("failed" | "interrupted") => (
                ExecutionOutcomeKind::Completed,
                1,
                "Herdr turn failed or stopped externally; inspect before retrying".into(),
            ),
            _ => bail!("unconfirmed Herdr turn result"),
        };
    Ok(ExecutionOutcome {
        kind,
        exit_code,
        summary,
        session_id: Some(handle.to_owned()),
    })
}

// The JSON-RPC response and event streams can race. Do not execute a
// pre-acknowledgement tool request before we know which turn owns it.
async fn start(
    stream: &mut Wire,
    id: u64,
    thread: &str,
    message: &str,
    writable: bool,
) -> Result<(String, VecDeque<Value>)> {
    send(
        stream.get_mut(),
        &json!({"id":id,"method":"turn/start","params":{
                "threadId":thread,"input":[{"type":"text","text":message,"text_elements":[]}],
                "approvalPolicy":"never","sandboxPolicy":sandbox(writable)
        }}),
    )
    .await?;
    let mut early = VecDeque::new();
    let mut size = 0;
    let mut buf = Vec::new();
    loop {
        let msg = receive(stream, &mut buf).await?;
        match msg["method"].as_str() {
            None => {
                ensure!(
                    msg.get("method").is_none() && msg["id"] == id && msg.get("error").is_none(),
                    "mismatched or failed Herdr start"
                );
                let turn = msg["result"]["turn"]["id"]
                    .as_str()
                    .filter(|v| !v.is_empty() && v.len() <= 256)
                    .context("missing Herdr turn id")?;
                return Ok((turn.to_owned(), early));
            }
            Some("item/completed" | "turn/completed" | "item/tool/call") => {
                size += serde_json::to_vec(&msg)?.len();
                ensure!(
                    early.len() < 32 && size <= 2 * 1024 * 1024,
                    "too many early Herdr events"
                );
                early.push_back(msg);
            }
            Some(_) => ensure!(
                msg.get("id").is_none(),
                "unsupported resident server request"
            ),
        }
    }
}

async fn stop(stream: &mut Wire, id: u64, thread: &str, turn: &str) -> Result<()> {
    send(
        stream.get_mut(),
        &json!({"id":id+1,"method":"turn/interrupt",
        "params":{"threadId":thread,"turnId":turn}}),
    )
    .await
}

pub(super) async fn turn(
    session: &mut Session,
    n: u32,
    message: &str,
    handle: &str,
    mut grant: Option<inbox::Grant<'_>>,
    interrupt: &mut Option<watch::Receiver<bool>>,
) -> Result<ExecutionOutcome> {
    let stream = &mut session.stream;
    let thread = &session.thread;
    let id = 3 + 2 * u64::from(n);
    ensure!(
        session.turns.len() < 1024,
        "Herdr session turn limit reached"
    );
    let (turn, mut early) = start(stream, id, thread, message, session.writable).await?;
    ensure!(session.turns.insert(turn.clone()), "reused Herdr turn id");
    let mut requested = false;
    let mut acknowledged = false;
    let mut finished = None;
    let mut buf = Vec::new();
    let mut answer = None;
    loop {
        let msg = if let Some(msg) = early.pop_front() {
            msg
        } else {
            tokio::select! {
                biased;
                _=super::super::interrupted(interrupt),if !requested=>{
                    requested=true;
                    stop(stream,id,thread,&turn).await?;
                    continue;
                }
                result=receive(stream,&mut buf)=>result?,
            }
        };
        let params = &msg["params"];
        match msg["method"].as_str() {
            Some("item/tool/call") => {
                let grant = grant.as_mut().context("resident tools disabled")?;
                ensure!(
                    (msg["id"].is_number() || msg["id"].is_string())
                        && params["threadId"] == *thread
                        && params["turnId"] == turn,
                    "unrelated resident tool call"
                );
                let result = if requested {
                    None
                } else {
                    tokio::select! {
                        biased;
                        _=super::super::interrupted(interrupt)=>{
                            requested=true;
                            stop(stream,id,thread,&turn).await?;
                            None
                        }
                        r=grant.ask(params)=>Some(r?),
                    }
                };
                let result=result.unwrap_or_else(||json!({"success":false,"contentItems":[{"type":"inputText","text":"Turn interrupted"}]}));
                send(stream.get_mut(), &json!({"id":msg["id"],"result":result})).await?;
            }
            Some(_) if msg.get("id").is_some() => {
                bail!("unsupported resident permission or server request")
            }
            Some("item/completed") if params["threadId"] == *thread && params["turnId"] == turn => {
                let item = &params["item"];
                if item["type"] == "agentMessage" && item["phase"] != "commentary" {
                    answer = item["text"].as_str().map(|s| log_preview(s.to_owned()));
                }
            }
            Some("turn/completed") => {
                ensure!(finished.is_none(), "duplicate Herdr completion");
                finished = Some(receipt(
                    params,
                    thread,
                    &turn,
                    requested,
                    answer.take(),
                    handle,
                )?);
            }
            Some(_) => {}
            None if requested
                && !acknowledged
                && msg.get("method").is_none()
                && msg["id"] == id + 1
                && msg["result"].is_object()
                && msg.get("error").is_none() =>
            {
                acknowledged = true;
            }
            None => bail!("unknown resident response"),
        }
        if !requested || acknowledged {
            if let Some(outcome) = finished.take() {
                ensure!(early.is_empty(), "events after early Herdr completion");
                return Ok(outcome);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_write_never_adds_extra_roots_or_network() {
        let cwd = Path::new("C:/demo");
        assert_eq!(
            thread_params(cwd, false, "chosen", true)["sandbox"],
            "read-only"
        );
        assert_eq!(
            sandbox(false),
            json!({"type":"readOnly","networkAccess":false})
        );
        let write = thread_params(cwd, true, "chosen", true);
        assert_eq!(write["model"], "chosen");
        assert_eq!(write["allowProviderModelFallback"], false);
        assert_eq!(write["sandbox"], "workspace-write");
        assert_eq!(write["approvalPolicy"], "never");
        assert_eq!(
            write["config"]["sandbox_workspace_write"]["writable_roots"],
            json!([])
        );
        assert_eq!(
            sandbox(true),
            json!({"type":"workspaceWrite","networkAccess":false,
            "writableRoots":[],"excludeTmpdirEnvVar":true,"excludeSlashTmp":true})
        );
    }
    #[test]
    fn otter_has_no_dynamic_ask_tool_or_mcp_endpoint() {
        for writable in [false, true] {
            let cwd = Path::new("C:/demo");
            let managed = thread_params(cwd, writable, "chosen", false);
            let ordinary = thread_params(cwd, writable, "chosen", true);
            assert_eq!(managed["sandbox"], ordinary["sandbox"]);
            assert_eq!(managed["config"], ordinary["config"]);
            assert_eq!(managed["config"]["mcp_servers"], json!({}));
            assert_eq!(managed["dynamicTools"], json!([]));
            assert!(!managed.to_string().contains("orch_ask"));
            assert_eq!(ordinary["dynamicTools"][0]["name"], "orch_ask");
        }
    }
    #[test]
    fn only_a_correlated_current_turn_can_succeed_or_pause() {
        let mut done = json!({"threadId":"s","turn":{"id":"b","status":"completed","error":null}});
        let check = |p: &Value, stop| receipt(p, "s", "b", stop, Some("OK".into()), "handle");
        assert_eq!(check(&done, false).unwrap().exit_code, 0);
        assert!(receipt(&done, "s", "b", false, None, "handle").is_err());
        assert!(receipt(&done, "s", "a", false, Some("stale".into()), "handle").is_err());
        for status in ["inProgress", "idle", "unknown"] {
            done["turn"]["status"] = json!(status);
            assert!(check(&done, false).is_err());
        }
        done["turn"]["status"] = json!("interrupted");
        assert_ne!(check(&done, false).unwrap().exit_code, 0);
        assert_eq!(
            check(&done, true).unwrap().kind,
            ExecutionOutcomeKind::AwaitingInput
        );
        done["turn"]["status"] = json!("failed");
        assert_ne!(check(&done, true).unwrap().exit_code, 0);
    }
}
