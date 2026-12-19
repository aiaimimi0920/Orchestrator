use super::*;
use anyhow::ensure;
use rand_core::{OsRng, RngCore};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

// Mio may report a queued overlapped write before the kernel has completed it.
// Dropping the stream alone intentionally leaves such writes pending.
#[cfg(windows)]
struct Pending(tokio::net::windows::named_pipe::NamedPipeClient);
#[cfg(windows)]
impl Drop for Pending {
    fn drop(&mut self) {
        use std::os::windows::io::{AsRawHandle, RawHandle};
        #[link(name = "kernel32")]
        extern "system" {
            fn CancelIoEx(handle: RawHandle, overlapped: *const std::ffi::c_void) -> i32;
        }
        // SAFETY: this live handle is private to this exchange. NULL requests
        // cancellation of its outstanding I/O; no buffer ownership is changed.
        unsafe {
            CancelIoEx(self.0.as_raw_handle(), std::ptr::null());
        }
    }
}

fn accepted(bytes: &[u8], id: &str) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Ack {
        delivery_id: String,
        accepted: bool,
    }
    ensure!(
        bytes.len() <= 4096 && bytes.ends_with(b"\n"),
        "incomplete or oversized IPC receipt"
    );
    let ack: Ack =
        serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("invalid IPC receipt"))?;
    ensure!(
        ack.delivery_id == id && ack.accepted,
        "IPC delivery rejected or unconfirmed"
    );
    Ok(())
}

pub(super) fn validate(path: &str) -> Result<()> {
    #[cfg(windows)]
    ensure!(
        path.strip_prefix(r"\\.\pipe\")
            .is_some_and(|s| !s.is_empty()
                && s.len() <= 240
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))),
        "local IPC expects a local Windows named pipe, not a file"
    );
    #[cfg(unix)]
    {
        let p = Path::new(path);
        ensure!(
            p.is_absolute() && p.file_name().is_some(),
            "local IPC expects an absolute Unix socket path"
        );
        checked_directory(p.parent().context("missing Unix socket directory")?)?;
    }
    Ok(())
}

pub(super) async fn deliver(
    path: &str,
    action: &str,
    params: &Value,
    display: &str,
    timeout: Option<Duration>,
    mut cancel: watch::Receiver<bool>,
    logs: impl TaskLogSink,
) -> Result<ExecutionOutcome> {
    validate(path)?;
    let mut nonce = [0u8; 16];
    OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| anyhow::anyhow!("IPC entropy unavailable"))?;
    let id = hex::encode(nonce);
    let mut envelope = json!({"action":action,"params":params,"delivery_id":id}).to_string();
    ensure!(
        envelope.len() <= 2 * 1024 * 1024,
        "oversized local IPC message"
    );
    envelope.push('\n');
    let transfer = async {
        #[cfg(windows)]
        let mut pending =
            Pending(tokio::net::windows::named_pipe::ClientOptions::new().open(path)?);
        #[cfg(windows)]
        let endpoint = &mut pending.0;
        #[cfg(unix)]
        let mut endpoint = tokio::net::UnixStream::connect(path).await?;
        endpoint.write_all(envelope.as_bytes()).await?;
        endpoint.flush().await?;
        let mut bytes = Vec::new();
        BufReader::new(endpoint.take(4097))
            .read_until(b'\n', &mut bytes)
            .await?;
        accepted(&bytes, &id)
    };
    let (kind, exit_code, reason) = tokio::select! {
        biased;
        _=cancelled(&mut cancel)=>(ExecutionOutcomeKind::Cancelled,-1,"cancelled; delivery unknown"),
        _=tokio::time::sleep(timeout.unwrap_or(Duration::from_secs(60)))=>(ExecutionOutcomeKind::TimedOut,-1,"timed out; delivery unknown"),
        r=transfer=>{
            r.context("local IPC send failed; check the recipient before retrying")?;
            logs.emit((EventStreamKind::Stdout,"IPC message accepted; application completion not tracked".into()));
            (ExecutionOutcomeKind::Completed,0,"application accepted message")
        }
    };
    Ok(ExecutionOutcome {
        kind,
        exit_code,
        summary: format!("IPC '{display}': {reason}"),
        session_id: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipt_is_bounded_and_specific_to_one_delivery() {
        let valid = b"{\"delivery_id\":\"a\",\"accepted\":true}\n";
        assert!(accepted(valid, "a").is_ok());
        assert!(accepted(valid, "b").is_err());
        assert!(accepted(&valid[..valid.len() - 1], "a").is_err());
        assert!(accepted(b"{\"delivery_id\":\"a\",\"accepted\":false}\n", "a").is_err());
        assert!(accepted(&[b'\n'; 4097], "a").is_err());
    }
    #[tokio::test]
    async fn ordinary_files_are_never_created_or_truncated() {
        let p = std::env::temp_dir().join(format!("orch-no-ipc-file-{}", std::process::id()));
        let (_owner, cancel) = watch::channel(false);
        for exists in [false, true] {
            if exists {
                std::fs::write(&p, "original").unwrap();
            }
            let (logs, _rx) = mpsc::unbounded_channel();
            assert!(deliver(
                p.to_str().unwrap(),
                "run",
                &Value::Null,
                "fixture",
                None,
                cancel.clone(),
                logs
            )
            .await
            .is_err());
            if exists {
                assert_eq!(std::fs::read_to_string(&p).unwrap(), "original");
                std::fs::remove_file(&p).unwrap();
            } else {
                assert!(!p.exists());
            }
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn suspended_pipe_respects_cancellation_and_deadline() {
        use tokio::net::windows::named_pipe::ServerOptions;
        let name = format!(r"\\.\pipe\orch-ipc-test-{}", std::process::id());
        let _server = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .in_buffer_size(4096)
            .create(&name)
            .unwrap();
        let (_owner, cancel) = watch::channel(true);
        let (logs, _rx) = mpsc::unbounded_channel();
        let stopped = deliver(
            &name,
            "run",
            &Value::Null,
            "fixture",
            None,
            cancel,
            logs.clone(),
        )
        .await
        .unwrap();
        assert_eq!(stopped.kind, ExecutionOutcomeKind::Cancelled);
        let (_owner, cancel) = watch::channel(false);
        let timeout = deliver(
            &name,
            "run",
            &Value::String("x".repeat(1_000_000)),
            "fixture",
            Some(Duration::from_millis(100)),
            cancel,
            logs,
        )
        .await
        .unwrap();
        assert_eq!(timeout.kind, ExecutionOutcomeKind::TimedOut);
    }
}
