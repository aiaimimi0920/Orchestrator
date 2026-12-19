use super::*;
use serde_json::Value;

#[cfg(test)]
#[tokio::test]
async fn credential_echo_is_not_an_application_log() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = shared_http_client()
        .unwrap()
        .get(format!("http://{}", listener.local_addr().unwrap()))
        .bearer_auth("webhook-fixture");
    let (_owner, cancel) = watch::channel(false);
    let (logs, mut rx) = mpsc::unbounded_channel();
    let app = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0; 512];
        let n = socket.read(&mut buf).await.unwrap();
        assert!(String::from_utf8_lossy(&buf[..n]).contains("Bearer webhook-fixture"));
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nreceived webhook-fixture")
            .await
            .unwrap();
    };
    let ((), result) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            app,
            run_http_action(request, "test".into(), None, None, cancel, logs)
        )
    })
    .await
    .unwrap();
    assert_eq!(result.unwrap().exit_code, 0);
    assert_eq!(rx.recv().await.unwrap().1, "received [redacted]");
}

pub fn builtin_base(var: &str, default: &str) -> Result<String> {
    match std::env::var(var) {
        Ok(v) => {
            app_endpoint(&v, "status")?;
            Ok(v)
        }
        Err(std::env::VarError::NotPresent) => Ok(default.to_string()),
        Err(_) => anyhow::bail!("invalid application URL encoding for {var}"),
    }
}

async fn run_http_action(
    request: reqwest::RequestBuilder,
    label: String,
    log_prefix: Option<String>,
    timeout: Option<Duration>,
    mut cancel: watch::Receiver<bool>,
    logs: impl TaskLogSink,
) -> Result<ExecutionOutcome> {
    let response = async {
        let (client, request) = request.build_split();
        let request = request.map_err(reqwest::Error::without_url)?;
        let secret = request
            .headers()
            .get(reqwest::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .filter(|v| !v.is_empty())
            .map(str::to_owned);
        let mut response = client
            .execute(request)
            .await
            .map_err(reqwest::Error::without_url)?;
        let status = response.status();
        // A log preview limit isn't a delivery failure. Drain to EOF to
        // distinguish a large success from a broken HTTP response.
        let cap = response
            .content_length()
            .map_or(256, |n| (n as usize).min(LOG_LINE_BYTES + 1));
        let mut body = Vec::with_capacity(cap);
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(reqwest::Error::without_url)?
        {
            let take = chunk.len().min(LOG_LINE_BYTES + 1 - body.len());
            body.extend_from_slice(&chunk[..take]);
        }
        let text = match secret {
            Some(_) if body.len() > LOG_LINE_BYTES => {
                "[authenticated response too large; omitted]".into()
            }
            Some(secret) => output::mask(
                String::from_utf8_lossy(&body).into_owned(),
                &output::credential_forms([secret.as_str()]),
            ),
            None => String::from_utf8_lossy(&body).into_owned(),
        };
        Ok::<_, reqwest::Error>((status, text))
    };
    // Drop the HTTP future on cancellation, including during body reads.
    // This stops the local wait; it cannot undo a request accepted remotely.
    let (kind, exit_code, summary) = tokio::select! {
        biased;
        _ = cancelled(&mut cancel) => (
            ExecutionOutcomeKind::Cancelled, -1, format!("{label}: HTTP wait cancelled"),
        ),
        _ = task_deadline(timeout) => (
            ExecutionOutcomeKind::TimedOut, -1, format!("{label}: HTTP wait timed out"),
        ),
        result = response => {
            let (status, text) = result.with_context(|| format!("{label}: HTTP request failed"))?;
            let code = status.as_u16();
            let line = match log_prefix {
                Some(prefix) => format!("{prefix} -> HTTP {code}: {text}"),
                None => text,
            };
            logs.emit((EventStreamKind::Stdout, log_preview(line)));
            (ExecutionOutcomeKind::Completed, i32::from(!status.is_success()), format!("{label} HTTP {code}"))
        }
    };
    Ok(ExecutionOutcome {
        kind,
        exit_code,
        summary,
        session_id: None,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn invoke_local_application(
    app_id: &str,
    action: &str,
    params: &Value,
    generic_apps: &[GenericAppManifest],
    lease_env: &BTreeMap<String, String>,
    timeout_opt: Option<Duration>,
    cancel_rx: watch::Receiver<bool>,
    log_tx: impl TaskLogSink,
) -> Result<ExecutionOutcome> {
    if app_id.eq_ignore_ascii_case("loom") {
        let client = shared_http_client()?;
        let base_url = builtin_base("LOOM_DAEMON_URL", "http://127.0.0.1:8765")?;
        let endpoint = app_endpoint(
            &base_url,
            if action == "invoke" {
                "v1/invoke"
            } else {
                action
            },
        )?;
        let mut req = if action == "status" {
            client.get(endpoint)
        } else {
            client.post(endpoint).json(params)
        };
        match std::env::var("LOOM_DAEMON_TOKEN") {
            Ok(t) if !t.is_empty() && t.bytes().all(|b| b.is_ascii_graphic()) => {
                req = req.bearer_auth(t)
            }
            Err(std::env::VarError::NotPresent) => {}
            _ => anyhow::bail!("invalid configured Loom token"),
        }
        return run_http_action(
            req,
            format!("Loom action '{action}'"),
            Some(format!("Loom [{action}]")),
            timeout_opt,
            cancel_rx,
            log_tx,
        )
        .await;
    }

    if app_id.eq_ignore_ascii_case("beaver") {
        let base_url = builtin_base("BEAVER_API_URL", "http://127.0.0.1:4780")?;
        let endpoint = app_endpoint(&base_url, action)?;
        return run_http_action(
            shared_http_client()?.post(endpoint).json(params),
            format!("Beaver action '{action}'"),
            Some(format!("Beaver [{action}]")),
            timeout_opt,
            cancel_rx,
            log_tx,
        )
        .await;
    }

    let Some(manifest) = generic_apps
        .iter()
        .find(|m| m.app_id.eq_ignore_ascii_case(app_id))
    else {
        anyhow::bail!("local app '{app_id}' is not registered on this node");
    };

    match &manifest.trigger {
        GenericTriggerSpec::HttpWebhook {
            base_url,
            bearer_env,
            ..
        } => {
            let url = app_endpoint(base_url, action)?;
            let mut req = shared_http_client()?.post(url).json(params);
            if let Some(env_name) = bearer_env {
                req = req.bearer_auth(manifests::bearer(env_name)?);
            }
            run_http_action(
                req,
                format!("Generic webhook '{}'", manifest.display_name),
                None,
                timeout_opt,
                cancel_rx,
                log_tx,
            )
            .await
        }
        GenericTriggerSpec::LocalIpc {
            pipe_or_socket_path,
        } => {
            ipc::deliver(
                pipe_or_socket_path,
                action,
                params,
                &manifest.display_name,
                timeout_opt,
                cancel_rx,
                log_tx,
            )
            .await
        }
        GenericTriggerSpec::ManagedCli {
            executable,
            default_args,
            working_dir,
        } => {
            let mut args = default_args.clone();
            args.push(action.to_string());
            if !params.is_null() {
                args.push(params.to_string());
            }
            let cwd = working_dir
                .as_ref()
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir);
            run_streaming_subprocess(
                executable,
                &args,
                &cwd,
                lease_env,
                EventStreamKind::Stdout,
                timeout_opt,
                cancel_rx,
                log_tx,
            )
            .await
        }
    }
}
