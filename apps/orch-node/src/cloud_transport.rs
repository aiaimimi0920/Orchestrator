//! The cloud launcher hands the provider route to the node, never to build jobs.
use anyhow::{anyhow, ensure, Result};
use reqwest::{header::HeaderMap, Client, StatusCode};
use std::{future::Future, io::Read, path::PathBuf, time::Duration};
use tokio_tungstenite::{
    tungstenite::{
        handshake::{client::generate_key, derive_accept_key},
        protocol::Role,
    },
    WebSocketStream,
};

tokio::task_local! { static CLOUD: Client; }

// The provider's egress gateway can hold a single CONNECT/POST for over 30s.
// Do not retry a one-shot pairing or extend the post-upgrade Welcome timeout.
pub(super) fn handshake_budget(default_secs: u64) -> Duration {
    let cloud = CLOUD.try_with(|_| ()).is_ok();
    Duration::from_secs(if cloud { 60 } else { default_secs })
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Network {
    proxy: Option<String>,
    ca_file: Option<PathBuf>,
}

fn build_client(data: &[u8]) -> Result<Client> {
    ensure!(
        data.len() <= 3072 && data.ends_with(b"\n"),
        "invalid cloud network line"
    );
    let config: Network =
        serde_json::from_slice(data).map_err(|_| anyhow!("invalid cloud network configuration"))?;
    let mut builder = Client::builder()
        .http1_only()
        .no_proxy()
        .user_agent("Orchestrator-Node/1.0")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(45));
    if let Some(proxy) = config.proxy {
        let url = reqwest::Url::parse(&proxy).map_err(|_| anyhow!("invalid cloud proxy URL"))?;
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.has_host()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none(),
            "invalid cloud proxy endpoint"
        );
        builder = builder
            .proxy(reqwest::Proxy::https(url).map_err(|_| anyhow!("unsupported cloud proxy"))?);
    }
    if let Some(path) = config.ca_file {
        const MAX_CA: u64 = 4 * 1024 * 1024;
        ensure!(
            path.is_absolute() && path.is_file(),
            "invalid cloud CA file"
        );
        let mut bytes = Vec::new();
        std::fs::File::open(path)?
            .take(MAX_CA + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 <= MAX_CA, "oversized cloud CA bundle");
        let roots = reqwest::Certificate::from_pem_bundle(&bytes)
            .map_err(|_| anyhow!("invalid cloud CA bundle"))?;
        ensure!(!roots.is_empty(), "empty cloud CA bundle");
        for root in roots {
            builder = builder.add_root_certificate(root);
        }
    }
    builder
        .build()
        .map_err(|_| anyhow!("cannot configure cloud TLS client"))
}

pub async fn with_cloud_transport(
    data: &[u8],
    run: impl Future<Output = Result<()>>,
) -> Result<()> {
    CLOUD.scope(build_client(data)?, run).await
}

pub(super) fn current() -> Option<Client> {
    CLOUD.try_with(Clone::clone).ok()
}

pub(super) fn network_error(err: reqwest::Error) -> anyhow::Error {
    if CLOUD.try_with(|_| ()).is_err() {
        err.without_url().into()
    } else if err.is_timeout() {
        anyhow!("cloud Hub request timed out")
    } else if err.is_connect() {
        anyhow!("cloud Hub connection failed; check proxy and TLS trust")
    } else {
        anyhow!("cloud Hub transport failed")
    }
}

fn validate_upgrade(status: StatusCode, headers: &HeaderMap, key: &str) -> Result<()> {
    ensure!(
        status == StatusCode::SWITCHING_PROTOCOLS,
        "Hub refused WebSocket upgrade (HTTP {})",
        status.as_u16()
    );
    let single = |name: &'static str| {
        let mut values = headers.get_all(name).iter();
        let first = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(first)
    };
    ensure!(
        single("upgrade").is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
            && single("connection").is_some_and(|s| s.eq_ignore_ascii_case("upgrade"))
            && single("sec-websocket-accept") == Some(derive_accept_key(key.as_bytes()).as_str())
            && !headers.contains_key("sec-websocket-protocol")
            && !headers.contains_key("sec-websocket-extensions"),
        "invalid Hub WebSocket upgrade"
    );
    Ok(())
}

// Use the same verified HTTPS tunnel for both protocols. Only hand a checked
// HTTP/1.1 upgrade to tungstenite; authentication is sent after this returns.
pub(super) async fn upgrade(
    client: Client,
    url: &str,
) -> Result<WebSocketStream<reqwest::Upgraded>> {
    let key = generate_key();
    let response = client
        .get(url)
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", &key)
        .send()
        .await
        .map_err(network_error)?;
    validate_upgrade(response.status(), response.headers(), &key)?;
    let stream = response.upgrade().await.map_err(network_error)?;
    Ok(WebSocketStream::from_raw_socket(stream, Role::Client, None).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_routes_fail_closed_without_echoing_credentials() {
        for data in [
            "{}",
            "{\"proxy\":\"socks5://private:secret@localhost\"}\n",
            "{\"proxy\":\"http://localhost/?secret\"}\n",
            "{\"ca_file\":\"secret\"}\n",
            "{\"secret\":true}\n",
        ] {
            let error = build_client(data.as_bytes()).unwrap_err();
            assert!(!format!("{error:#}").contains("secret"));
        }
        assert!(build_client(format!("{}{{}}\n", " ".repeat(3072)).as_bytes()).is_err());
    }

    #[test]
    fn only_accept_matching_unambiguous_websocket_handshake() {
        let mut headers = HeaderMap::new();
        headers.insert("connection", "Upgrade".parse().unwrap());
        headers.insert("upgrade", "WebSocket".parse().unwrap());
        headers.insert(
            "sec-websocket-accept",
            derive_accept_key(b"test").parse().unwrap(),
        );
        let ok = StatusCode::SWITCHING_PROTOCOLS;
        validate_upgrade(ok, &headers, "test").unwrap();
        assert!(validate_upgrade(StatusCode::OK, &headers, "test").is_err());
        assert!(validate_upgrade(ok, &headers, "other").is_err());
        for name in [
            "connection",
            "upgrade",
            "sec-websocket-accept",
            "sec-websocket-protocol",
            "sec-websocket-extensions",
        ] {
            let mut bad = headers.clone();
            bad.append(name, "unexpected".parse().unwrap());
            assert!(validate_upgrade(ok, &bad, "test").is_err());
        }
    }

    #[tokio::test]
    async fn proxy_handles_https_and_upgrade_without_leaking_to_spawned_jobs() -> Result<()> {
        assert_eq!(handshake_budget(15), Duration::from_secs(15));
        assert_eq!(handshake_budget(30), Duration::from_secs(30));
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let data = format!("{{\"proxy\":\"http://{}\"}}\n", listener.local_addr()?);
        let proxy = tokio::spawn(async move {
            for _ in 0..2 {
                let mut stream = BufReader::new(listener.accept().await.unwrap().0);
                let mut first = String::new();
                stream.read_line(&mut first).await.unwrap();
                assert_eq!(first, "CONNECT hub.invalid:443 HTTP/1.1\r\n");
                stream
                    .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    .await
                    .unwrap();
            }
        });
        with_cloud_transport(data.as_bytes(), async {
            assert_eq!(handshake_budget(15), Duration::from_secs(60));
            assert_eq!(handshake_budget(30), Duration::from_secs(60));
            assert!(tokio::spawn(async { current().is_none() }).await?);
            let client = current().unwrap();
            assert!(client
                .post("https://hub.invalid/pair")
                .send()
                .await
                .is_err());
            assert!(upgrade(client, "https://hub.invalid/ws").await.is_err());
            tokio::time::timeout(Duration::from_secs(3), proxy).await??;
            Ok(())
        })
        .await?;
        assert!(current().is_none());
        assert_eq!(handshake_budget(15), Duration::from_secs(15));
        Ok(())
    }
}
