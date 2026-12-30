//! Both authenticated transports feed the same task owners and shutdown path.
use super::*;

pub(super) enum Incoming {
    Frame(HubToNodeFrame),
    OutputAck(otter::Ack),
    Drain,
}

pub(super) enum Reader {
    Socket(Box<futures_util::stream::SplitStream<handshake::Socket>>),
    Otter(mpsc::Receiver<Result<Incoming>>),
}

impl Reader {
    pub async fn next(&mut self) -> Result<Option<Incoming>> {
        let socket = match self {
            Self::Otter(rx) => return rx.recv().await.transpose(),
            Self::Socket(socket) => socket,
        };
        while let Some(msg) = socket.next().await {
            match msg? {
                Message::Text(text) => {
                    if let Ok(frame) = serde_json::from_str(&text) {
                        return Ok(Some(Incoming::Frame(frame)));
                    }
                }
                Message::Close(Some(cf)) if u16::from(cf.code) == NODE_SESSION_REPLACED => {
                    return Err(SessionReplaced.into());
                }
                Message::Close(Some(cf)) if u16::from(cf.code) == NODE_FRAME_REJECTED => {
                    anyhow::bail!("hub rejected a node frame (4001)");
                }
                Message::Close(_) => break,
                _ => (),
            }
        }
        Ok(None)
    }
}

pub(super) struct Connection {
    pub reader: Reader,
    pub relay: Option<Arc<otter::Relay>>,
    pub out_tx: outbound::Outbound,
    pub writer: tokio::task::JoinHandle<Result<()>>,
    pub drain: managed::Drain,
}

impl Connection {
    pub fn socket(socket: handshake::Socket) -> Self {
        let (tx, rx) = socket.split();
        let (out_tx, out_rx) = outbound::channel();
        Self {
            reader: Reader::Socket(Box::new(rx)),
            relay: None,
            out_tx,
            writer: tokio::spawn(outbound::write(tx, out_rx)),
            drain: managed::Drain::default(),
        }
    }

    pub fn otter(input: mpsc::Receiver<Result<Incoming>>, output: otter::Writer) -> Self {
        let (out_tx, out_rx) = outbound::channel();
        Self {
            reader: Reader::Otter(input),
            relay: Some(Arc::new(otter::Relay::new(output.clone()))),
            out_tx,
            writer: tokio::spawn(output.clone().forward(out_rx)),
            drain: managed::Drain::otter(output),
        }
    }
}
