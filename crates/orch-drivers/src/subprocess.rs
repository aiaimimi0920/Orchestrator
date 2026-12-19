use super::*;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

#[derive(Default)]
struct AgentOutput {
    session_id: Option<String>,
    question: Option<String>,
}

async fn forward_output(
    pipe: impl AsyncRead + Unpin,
    stream: EventStreamKind,
    logs: &impl TaskLogSink,
    secrets: &[String],
    mut agent: Option<&mut AgentOutput>,
) -> std::io::Result<()> {
    let mut pipe = BufReader::new(pipe);
    let mut bytes = Vec::with_capacity(1024);
    let mut overflow = false;
    loop {
        let data = pipe.fill_buf().await?;
        let eof = data.is_empty();
        if eof && bytes.is_empty() {
            return Ok(());
        }
        let n = data.iter().position(|&b| b == b'\n').unwrap_or(data.len());
        let newline = n < data.len();
        // Retain one overflow byte (or the CR of an exact-limit CRLF line).
        // Drain the remainder without treating fragments as fresh messages.
        let take = n.min(LOG_LINE_BYTES + 1 - bytes.len());
        overflow |= n > take;
        bytes.extend_from_slice(&data[..take]);
        pipe.consume(n + usize::from(newline));
        if !newline && !eof {
            continue;
        }
        if newline && !overflow && bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
        if !secrets.is_empty() && bytes.len() > LOG_LINE_BYTES {
            // A cutoff can bisect a credential. Never publish that prefix.
            logs.emit((
                stream,
                "[credential-bearing process: oversized line omitted]".into(),
            ));
            bytes.clear();
            overflow = false;
            continue;
        }
        let line = String::from_utf8_lossy(&bytes);
        if let (Some(meta), std::borrow::Cow::Borrowed(line)) = (
            agent
                .as_deref_mut()
                .filter(|_| bytes.len() <= LOG_LINE_BYTES),
            &line,
        ) {
            if meta.session_id.is_none() {
                meta.session_id = extract_agent_session_id(line)
                    .filter(|id| !secrets.iter().any(|s| id.contains(s)));
            }
            if let Some(q) = extract_awaiting_input_question(line) {
                meta.question = Some(output::mask(q, secrets));
            }
        }
        logs.emit((
            stream,
            log_preview(output::mask(line.into_owned(), secrets)),
        ));
        bytes.clear();
        overflow = false;
    }
}

async fn terminate_child_process_tree(child: &mut tokio::process::Child) -> Result<bool> {
    if child.try_wait()?.is_some() {
        return Ok(false);
    }
    #[cfg(target_os = "windows")]
    if let Some(pid) = child.id() {
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            environment::payload_command("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        )
        .await;
        if !matches!(result,Ok(Ok(status)) if status.success()) && child.try_wait()?.is_none() {
            eprintln!("taskkill did not confirm process tree termination; stopping direct child");
        }
    }
    if let Err(e) = child.kill().await {
        // On Windows taskkill may already have reaped the process.
        if child.try_wait()?.is_none() {
            return Err(e).context("terminating running subprocess");
        }
    }
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_streaming_subprocess(
    program: &str,
    args: &[String],
    cwd: &Path,
    env_vars: &BTreeMap<String, String>,
    stdout_kind: EventStreamKind,
    timeout_opt: Option<Duration>,
    cancel_rx: watch::Receiver<bool>,
    log_tx: impl TaskLogSink,
) -> Result<ExecutionOutcome> {
    run_streaming_subprocess_with_interrupt(
        program,
        args,
        cwd,
        env_vars,
        stdout_kind,
        timeout_opt,
        cancel_rx,
        None,
        log_tx,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_streaming_subprocess_with_interrupt(
    program: &str,
    args: &[String],
    cwd: &Path,
    env_vars: &BTreeMap<String, String>,
    stdout_kind: EventStreamKind,
    timeout_opt: Option<Duration>,
    mut cancel_rx: watch::Receiver<bool>,
    mut interrupt_rx: Option<watch::Receiver<bool>>,
    log_tx: impl TaskLogSink,
) -> Result<ExecutionOutcome> {
    if *cancel_rx.borrow() {
        return Ok(ExecutionOutcome {
            kind: ExecutionOutcomeKind::Cancelled,
            exit_code: -1,
            summary: "Cancelled before subprocess spawn".into(),
            session_id: None,
        });
    }

    let mut cmd = environment::payload_command(program);
    cmd.args(args)
        .current_dir(cwd)
        .envs(env_vars)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .with_context(|| format!("failed to spawn '{}'", program))?;

    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let inspect_agent = stdout_kind == EventStreamKind::AgentEvent;
    let secrets = output::child_credentials(env_vars);
    let mut out = AgentOutput::default();
    let mut err = AgentOutput::default();

    // Completion includes EOF on both pipes. If a descendant inherited one,
    // cancellation and the original deadline must still stop log forwarding.
    let mut outcome = tokio::select! {
        biased;
        _ = cancelled(&mut cancel_rx) => {
            let killed = terminate_child_process_tree(&mut child).await?;
            log_tx.emit((
                EventStreamKind::System,
                if killed {
                    format!("Killed running subprocess '{program}' upon CancelTask signal")
                } else {
                    format!("Stopped draining pipes for '{program}' upon CancelTask signal")
                },
            ));
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::Cancelled,
                exit_code: -1,
                summary: format!("Process '{}' cancelled", program),
                session_id: None,
            }
        }
        _ = interrupted(&mut interrupt_rx) => {
            terminate_child_process_tree(&mut child).await?;
            log_tx.emit((
                EventStreamKind::System,
                format!("Interrupted current turn of '{}' (preserving session & workspace)", program),
            ));
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::AwaitingInput,
                exit_code: 0,
                summary: "当前回合已被手动打断（工作区与会话已保留），请补充下一步指令。".into(),
                session_id: None,
            }
        }
        wait_res = async {
            tokio::try_join!(
                child.wait(),
                forward_output(stdout, stdout_kind, &log_tx, &secrets, inspect_agent.then_some(&mut out)),
                forward_output(stderr, EventStreamKind::Stderr, &log_tx, &secrets, inspect_agent.then_some(&mut err))
            )
        } => {
            let (status, _, _) = wait_res.context("waiting for subprocess and output pipes")?;
            let code = status.code().unwrap_or(-1);
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::Completed,
                exit_code: code,
                summary: format!("Process '{}' exited with code {code}", program),
                session_id: None,
            }
        }
        _ = task_deadline(timeout_opt) => {
            terminate_child_process_tree(&mut child).await?;
            log_tx.emit((
                EventStreamKind::System,
                format!("Stopped waiting for '{}' after exceeding timeout", program),
            ));
            ExecutionOutcome {
                kind: ExecutionOutcomeKind::TimedOut,
                exit_code: -1,
                summary: format!("Process '{}' timed out", program),
                session_id: None,
            }
        }
    };

    if matches!(
        outcome.kind,
        ExecutionOutcomeKind::Completed | ExecutionOutcomeKind::AwaitingInput
    ) && outcome.session_id.is_none()
    {
        outcome.session_id = out.session_id.or(err.session_id);
    }
    if outcome.kind == ExecutionOutcomeKind::Completed && outcome.exit_code == 0 {
        if let Some(q) = out.question.or(err.question) {
            outcome.kind = ExecutionOutcomeKind::AwaitingInput;
            outcome.summary = q;
        }
    }
    Ok(outcome)
}
