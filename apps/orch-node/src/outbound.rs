//! One ordered stream: accepted logs precede their exit frame. Reserve room
//! for reliable traffic; never block a child pipe for log delivery.
use super::*;
use futures_util::{Sink, SinkExt};
use orch_drivers::TaskLogSink;
use std::sync::atomic::AtomicU64;
use tokio::time::{timeout_at, Instant};

const CAPACITY: usize = 24;
const RESERVED: usize = 16;
const WRITE_BUDGET: Duration = Duration::from_secs(10);
pub(super) type Queued = (Instant, NodeToHubFrame);

#[derive(Clone)]
pub(super) struct Outbound(mpsc::Sender<Queued>);

pub(super) fn channel() -> (Outbound, mpsc::Receiver<Queued>) {
    let (tx, rx) = mpsc::channel(CAPACITY);
    (Outbound(tx), rx)
}

impl Outbound {
    pub async fn send(&self, frame: NodeToHubFrame) -> Result<()> {
        self.0
            .send((Instant::now() + WRITE_BUDGET, frame))
            .await
            .map_err(|_| anyhow::anyhow!("node writer stopped"))
    }

    pub fn pong(&self, ts_ms: u64) -> Result<()> {
        // The socket reader must remain available for CancelTask.
        self.0
            .try_send((
                Instant::now() + WRITE_BUDGET,
                NodeToHubFrame::Pong { ts_ms },
            ))
            .map_err(|_| anyhow::anyhow!("node control queue unavailable"))
    }

    fn try_logs(&self, frame: NodeToHubFrame) -> bool {
        let Ok(slot) = self.0.try_reserve() else {
            return false;
        };
        if self.0.capacity() < RESERVED {
            return false;
        }
        slot.send((Instant::now() + WRITE_BUDGET, frame));
        true
    }
}

pub(super) async fn write<S>(mut tx: S, mut rx: mpsc::Receiver<Queued>) -> Result<()>
where
    S: Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    while let Some((deadline, frame)) = rx.recv().await {
        let text = serde_json::to_string(&frame)?;
        timeout_at(deadline, tx.send(Message::Text(text)))
            .await
            .context("WebSocket write timed out")??;
    }
    Ok(())
}

#[derive(Clone)]
pub(super) struct Logs {
    tx: mpsc::Sender<LogBatchEntry>,
    dropped: Arc<AtomicU64>,
}

pub(super) struct BatchReader {
    rx: mpsc::Receiver<LogBatchEntry>,
    dropped: Arc<AtomicU64>,
}

pub(super) fn logs() -> (Logs, BatchReader) {
    let (tx, rx) = mpsc::channel(128);
    let dropped = Arc::new(AtomicU64::new(0));
    (
        Logs {
            tx,
            dropped: dropped.clone(),
        },
        BatchReader { rx, dropped },
    )
}

impl TaskLogSink for Logs {
    fn emit(&self, (stream, line): (EventStreamKind, String)) {
        if self
            .tx
            .try_send(LogBatchEntry {
                stream,
                message: log_preview(line),
                ts_ms: now_ms(),
            })
            .is_err()
        {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

impl BatchReader {
    pub async fn forward(
        mut self,
        out: &Outbound,
        id: &str,
        attempt: TaskAttempt,
        mut record: impl FnMut(&[LogBatchEntry]),
    ) {
        while let Some(first) = self.rx.recv().await {
            if out.0.is_closed() {
                return;
            }
            let mut size = first.message.len();
            let mut entries = Vec::with_capacity(16);
            entries.push(first);
            let deadline = Instant::now() + Duration::from_millis(25);
            // Even sixfold JSON escaping stays below 1 MiB (daemon cap 4 MiB).
            while entries.len() < LOG_BATCH_ENTRIES && size + LOG_LINE_BYTES <= LOG_BATCH_BYTES {
                let Ok(Some(line)) = timeout_at(deadline, self.rx.recv()).await else {
                    break;
                };
                size += line.message.len();
                entries.push(line);
            }
            record(&entries);
            let n = entries.len() as u64;
            if !out.try_logs(NodeToHubFrame::TaskLogBatch {
                task_id: id.into(),
                attempt: Some(attempt),
                entries,
            }) {
                self.dropped.fetch_add(n, Ordering::Relaxed);
            }
        }
        let n = self.dropped.load(Ordering::Relaxed);
        if n > 0 {
            // Do not alter the exit code or an awaiting-input question.
            let _ = out
                .send(NodeToHubFrame::TaskLog {
                    task_id: id.into(),
                    attempt: Some(attempt),
                    stream: EventStreamKind::System,
                    message: format!("Log backpressure: dropped {n} entries"),
                    ts_ms: now_ms(),
                })
                .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn escaped_flood_is_bounded_and_leaves_control_capacity() {
        let (out, mut wire) = channel();
        let (logs, reader) = logs();
        let attempt = TaskAttempt {
            turn_count: 1,
            retry_count: 2,
        };
        for _ in 0..200 {
            logs.emit((EventStreamKind::Stdout, "\x01".repeat(LOG_LINE_BYTES)));
        }
        assert_eq!(reader.rx.len(), 128);
        drop(logs);
        reader.forward(&out, "task_1", attempt, |_| {}).await;
        out.pong(123).unwrap();
        assert_eq!(wire.len(), CAPACITY - RESERVED + 2);
        let mut kept = 0;
        while let Ok((_, frame)) = wire.try_recv() {
            assert!(serde_json::to_vec(&frame).unwrap().len() < 1024 * 1024);
            match frame {
                NodeToHubFrame::TaskLogBatch { entries, .. } => kept += entries.len(),
                NodeToHubFrame::TaskLog { message, .. } => {
                    assert_eq!(kept, 64);
                    assert_eq!(message, "Log backpressure: dropped 136 entries");
                }
                NodeToHubFrame::Pong { ts_ms: 123 } => assert!(wire.is_empty()),
                _ => panic!(),
            }
        }
    }

    #[tokio::test]
    async fn stalled_writer_expires_and_wakes_reliable_senders() {
        let (out, wire) = channel();
        out.0
            .send((
                Instant::now() + Duration::from_millis(30),
                NodeToHubFrame::Pong { ts_ms: 1 },
            ))
            .await
            .unwrap();
        let stalled = Box::pin(futures_util::sink::unfold((), |_, _: Message| {
            std::future::pending::<std::io::Result<()>>()
        }));
        let err = tokio::time::timeout(Duration::from_secs(1), write(stalled, wire))
            .await
            .unwrap()
            .unwrap_err();
        assert!(err.to_string().contains("timed out"));
        assert!(out.send(NodeToHubFrame::Pong { ts_ms: 2 }).await.is_err());
    }
}
