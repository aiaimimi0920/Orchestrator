use super::*;
use std::io::{self, BufRead, Read, Write};
use tokio::sync::oneshot;

const LIMIT: usize = 1024 * 1024;

fn read_line(input: &mut impl BufRead, bytes: &mut Vec<u8>) -> Result<Option<Incoming>> {
    bytes.clear();
    // Bound allocation before looking for LF, allowing exactly one optional CR.
    if input.take((LIMIT + 2) as u64).read_until(b'\n', bytes)? == 0 {
        return Ok(None);
    }
    ensure!(
        bytes.pop() == Some(b'\n'),
        "oversized or truncated Otter frame"
    );
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    ensure!(
        bytes.len() <= LIMIT && !bytes.contains(&b'\r'),
        "invalid Otter framing"
    );
    if bytes.as_slice() == b"U" {
        return Ok(Some(Incoming::Drain));
    }
    if let Ok(frame) = serde_json::from_slice(bytes) {
        return Ok(Some(Incoming::Frame(frame)));
    }
    let ack =
        serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("invalid Otter command"))?;
    let Ack::Part { ref task, .. } = ack;
    ensure!(valid_task_id(task), "invalid Otter receipt");
    Ok(Some(Incoming::OutputAck(ack)))
}

// Stdin and stdout are synchronous OS pipes. Keep them off Tokio's blocking
// pool: an owner holding an open pipe must not strand runtime shutdown.
pub(super) fn read_owner(stop: watch::Sender<bool>) -> Result<mpsc::Receiver<Result<Incoming>>> {
    let (tx, rx) = mpsc::channel(4);
    std::thread::Builder::new()
        .name("otter-owner".into())
        .spawn(move || {
            let mut input = io::stdin().lock();
            let mut bytes = Vec::new();
            loop {
                match read_line(&mut input, &mut bytes) {
                    Ok(Some(message)) => {
                        if tx.blocking_send(Ok(message)).is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = tx.blocking_send(Err(error));
                        break;
                    }
                    Ok(None) => {
                        let _ = stop.send(true);
                        break;
                    }
                }
            }
        })?;
    Ok(rx)
}

type Pending = (Vec<u8>, oneshot::Sender<io::Result<()>>);

#[derive(Clone)]
pub(crate) struct Writer {
    tx: mpsc::Sender<Pending>,
    shutdown: watch::Receiver<bool>,
}

impl Writer {
    pub fn start(shutdown: watch::Receiver<bool>) -> Result<Self> {
        let (tx, mut rx) = mpsc::channel::<Pending>(1);
        // A duplicate avoids holding Rust's global stdout lock across a blocked
        // write while the process is exiting after owner EOF.
        #[cfg(windows)]
        let mut output = {
            use std::os::windows::io::AsHandle;
            std::fs::File::from(io::stdout().as_handle().try_clone_to_owned()?)
        };
        #[cfg(unix)]
        let mut output = {
            use std::os::fd::AsFd;
            std::fs::File::from(io::stdout().as_fd().try_clone_to_owned()?)
        };
        #[cfg(not(any(windows, unix)))]
        let mut output = io::stdout();
        std::thread::Builder::new()
            .name("otter-output".into())
            .spawn(move || {
                while let Some((bytes, sent)) = rx.blocking_recv() {
                    let result = output.write_all(&bytes).and_then(|_| output.flush());
                    let failed = result.is_err();
                    if sent.send(result).is_err() || failed {
                        break;
                    }
                }
            })?;
        Ok(Self { tx, shutdown })
    }

    pub async fn send(&self, value: &impl serde::Serialize) -> Result<()> {
        let mut bytes = serde_json::to_vec(value)?;
        ensure!(bytes.len() <= LIMIT, "oversized outbound Otter frame");
        bytes.push(b'\n');
        let mut shutdown = self.shutdown.clone();
        let (sent, receipt) = oneshot::channel();
        tokio::select! {
            _ = shutdown.wait_for(|v| *v) => anyhow::bail!("Otter owner closed"),
            _ = tokio::time::sleep(Duration::from_secs(10)) => anyhow::bail!("Otter write timed out"),
            result = async {
                self.tx.send((bytes, sent)).await.map_err(|_| anyhow::anyhow!("Otter writer stopped"))?;
                receipt.await.context("Otter writer stopped")??;
                Ok(())
            } => result,
        }
    }

    pub async fn forward(self, mut frames: mpsc::Receiver<outbound::Queued>) -> Result<()> {
        while let Some((deadline, frame)) = frames.recv().await {
            tokio::time::timeout_at(deadline, self.send(&frame))
                .await
                .context("Otter write timed out")??;
        }
        Ok(())
    }
}

#[cfg(test)]
mod output_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_partial_oversized_or_mixed_commands_without_echoing_input() {
        let mut buf = Vec::new();
        let ping = r#"{"type":"ping","ts_ms":9}"#;
        for line in [
            format!("{ping}\n"),
            format!("{ping}{}\r\n", " ".repeat(LIMIT - ping.len())),
        ] {
            assert!(matches!(
                read_line(&mut line.as_bytes(), &mut buf).unwrap(),
                Some(Incoming::Frame(HubToNodeFrame::Ping { ts_ms: 9 }))
            ));
        }
        for line in [
            ping.to_owned(),
            format!("{ping}{}\n", " ".repeat(LIMIT + 1 - ping.len())),
            format!("{ping}{ping}\n"),
            "U".into(),
            "U U\n".into(),
            "\n".into(),
            "{\"type\":\"secret-sentinel\"}\n".into(),
        ] {
            let err = read_line(&mut line.as_bytes(), &mut buf).err().unwrap();
            assert!(!format!("{err:#}").contains("secret-sentinel"));
        }
        assert!(matches!(
            read_line(&mut "U\n".as_bytes(), &mut buf).unwrap(),
            Some(Incoming::Drain)
        ));
        assert!(read_line(&mut "".as_bytes(), &mut buf).unwrap().is_none());
    }

    #[tokio::test]
    async fn escaped_frames_over_one_mib_never_reach_the_pipe() {
        let (_stop, shutdown) = watch::channel(false);
        let (tx, mut rx) = mpsc::channel(1);
        let writer = Writer { tx, shutdown };
        assert!(writer.send(&"\x01".repeat(LIMIT / 6 + 1)).await.is_err());
        assert!(rx.try_recv().is_err());
    }
}
