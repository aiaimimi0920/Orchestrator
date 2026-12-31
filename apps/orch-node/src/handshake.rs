use super::*;
use futures_util::SinkExt;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

pub(super) type Socket = futures_util::future::Either<
    WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    WebSocketStream<reqwest::Upgraded>,
>;

pub async fn pair_node_with_hub(
    hub_http_url: &str,
    pairing_code: &str,
    profile: NodeProfile,
) -> Result<CompletePairingResponse> {
    let hub = credentials::check_identity(hub_http_url, &profile.node_id)?;
    anyhow::ensure!(
        !pairing_code.is_empty()
            && pairing_code.len() <= 1024
            && pairing_code.bytes().all(|b| b.is_ascii_graphic()),
        "invalid pairing code"
    );
    let expected = profile.node_id.clone();
    let url = format!("{}/v1/pairing/complete", hub.as_str().trim_end_matches('/'));
    let client = match cloud_transport::current() {
        Some(client) => client,
        None => reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .build()?,
    };
    let mut resp = client
        .post(&url)
        .timeout(cloud_transport::handshake_budget(15))
        .json(&CompletePairingRequest {
            pairing_code: pairing_code.to_string(),
            profile,
        })
        .send()
        .await
        .map_err(cloud_transport::network_error)
        .context("pairing not confirmed; inspect Hub before retrying")?;

    anyhow::ensure!(
        resp.status().is_success(),
        "pairing not confirmed (HTTP {}); inspect Hub before retrying",
        resp.status().as_u16()
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(cloud_transport::network_error)
        .context("incomplete pairing receipt; inspect Hub before retrying")?
    {
        anyhow::ensure!(
            bytes.len() + chunk.len() <= 16 * 1024,
            "oversized pairing receipt"
        );
        bytes.extend_from_slice(&chunk);
    }
    let result: CompletePairingResponse =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid pairing receipt"))?;
    anyhow::ensure!(
        result.node_id == expected,
        "pairing receipt for another node"
    );
    credentials::check_token(&result.node_token)?;
    Ok(result)
}

#[derive(Debug)]
pub struct AuthenticationRejected;
impl std::fmt::Display for AuthenticationRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Hub rejected node handshake (4001); verify the node version, Hub, identity and pairing before restarting")
    }
}
impl std::error::Error for AuthenticationRejected {}

#[derive(Debug)]
pub struct SessionReplaced;
impl std::fmt::Display for SessionReplaced {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("another connection took ownership of this node ID")
    }
}
impl std::error::Error for SessionReplaced {}

pub(super) async fn connect(
    cfg: &NodeAgentConfig,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<Option<Socket>> {
    let hub = credentials::check_identity(&cfg.hub_http_url, &cfg.node_id)?;
    credentials::check_token(&cfg.node_token)?;
    anyhow::ensure!(
        cfg.profile.node_id == cfg.node_id,
        "node and profile IDs differ"
    );
    // Use the same parsed authority as the HTTP client. In particular do
    // not pass an unnormalized host to a second URL parser for the socket.
    let ws_base = hub.as_str().trim_end_matches('/').replacen("http", "ws", 1);
    let ws_url = format!("{ws_base}/v1/nodes/ws");
    let open = async {
        if let Some(client) = cloud_transport::current() {
            let url = format!("{}/v1/nodes/ws", hub.as_str().trim_end_matches('/'));
            return cloud_transport::upgrade(client, &url)
                .await
                .map(Socket::Right);
        }
        Ok(Socket::Left(connect_async(&ws_url).await?.0))
    };
    let mut socket = tokio::select! {
        _ = shutdown.wait_for(|v| *v) => return Ok(None),
        connected = tokio::time::timeout(cloud_transport::handshake_budget(30), open) =>
            connected.context("WebSocket connection timed out")?.context("failed connecting Hub WebSocket")?,
    };
    tokio::select! {
        _ = shutdown.wait_for(|v| *v) => return Ok(None),
        result = tokio::time::timeout(Duration::from_secs(12), authenticate(&mut socket,cfg)) =>
            result.context("Hub Welcome timed out")??,
    }
    if cfg.node_id.starts_with("orch-loom-")
        && cfg.profile.tags.iter().any(|tag| tag == "loom-managed-v1")
    {
        println!("{}", connected_event(cfg));
    }
    Ok(Some(socket))
}

pub(super) fn connected_event(cfg: &NodeAgentConfig) -> serde_json::Value {
    serde_json::json!({"event":"node_connected","node_id":cfg.node_id,"drain":1,
        "herdr":cfg.profile.tags.iter().any(|t| t.starts_with("herdr:v1:"))})
}

pub(super) fn first_frame(cfg: &NodeAgentConfig) -> NodeToHubFrame {
    NodeToHubFrame::Authenticate {
        attempt_version: TASK_ATTEMPT_VERSION,
        node_id: cfg.node_id.clone(),
        node_token: cfg.node_token.clone(),
        profile: Box::new(cfg.profile.clone()),
    }
}

// Until the Hub confirms this exact node, never start heartbeats or accept a
// command. After Welcome, 4001 can also mean a rejected application frame.
async fn authenticate(socket: &mut Socket, cfg: &NodeAgentConfig) -> Result<()> {
    socket
        .send(Message::Text(serde_json::to_string(&first_frame(cfg))?))
        .await?;
    while let Some(msg) = socket.next().await {
        match msg? {
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Text(text)
                if matches!(serde_json::from_str::<HubToNodeFrame>(&text),
                Ok(HubToNodeFrame::Welcome{node_id,..}) if node_id==cfg.node_id) =>
            {
                return Ok(())
            }
            Message::Close(Some(cf)) if u16::from(cf.code) == NODE_FRAME_REJECTED => {
                return Err(AuthenticationRejected.into())
            }
            Message::Close(Some(cf)) if u16::from(cf.code) == NODE_SESSION_REPLACED => {
                return Err(SessionReplaced.into())
            }
            _ => break,
        }
    }
    anyhow::bail!("expected matching Welcome before any Hub command")
}
