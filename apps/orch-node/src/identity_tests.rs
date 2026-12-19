use super::*;
use crate::session_tests::fixture;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::accept_async;

const TOKEN: &str = "orch_node_fixture_only";

fn stored(hub: &str) -> PersistedNodeCredentials {
    PersistedNodeCredentials {
        hub_url: hub.into(),
        node_id: "test".into(),
        node_token: TOKEN.into(),
    }
}

fn file(name: &str) -> PathBuf {
    std::env::temp_dir()
        .join(format!(
            "orch-identity-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ))
        .join("credentials.json")
}

#[test]
fn never_silently_overwrite_other_hub_or_corrupt_state() {
    let path = file("other");
    let a = stored("https://example.invalid/w/a");
    save_persisted_credentials(&path, &a).unwrap();
    let original = std::fs::read(&path).unwrap();
    assert!(save_persisted_credentials(&path, &stored("https://example.invalid/w/b")).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), original);
    std::fs::write(&path, b"{").unwrap();
    assert!(save_persisted_credentials(&path, &a).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"{");
}

#[test]
fn secret_state_is_neither_debug_logged_nor_accepted_with_blank_token() {
    let mut creds = stored("https://example.invalid");
    assert!(!format!("{creds:?}").contains(TOKEN));
    let cfg = fixture(file("debug"), creds.hub_url.clone());
    assert!(!format!("{cfg:?}").contains(&cfg.node_token));
    creds.node_token = " ".into();
    assert!(save_persisted_credentials(&file("empty"), &creds).is_err());
}

async fn respond(listener: &TcpListener, status: &str, headers: &str, body: &str) {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut bytes = [0; 8192];
    let n = socket.read(&mut bytes).await.unwrap();
    assert!(bytes[..n].starts_with(b"POST /w/test/v1/pairing/complete "));
    let response = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

#[tokio::test]
async fn insecure_pairing_is_rejected_before_reserving_a_state_file() {
    let path = file("plaintext");
    let cfg = fixture(path.clone(), "http://host.invalid/w/test".into());
    for (token, pair) in [(Some(TOKEN.into()), None), (None, Some(TOKEN.into()))] {
        let err = resolve_node_token(&cfg.hub_http_url, &cfg.profile, &path, token, pair)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("HTTPS required"));
        assert!(!format!("{err:#}").contains(TOKEN));
        assert!(!path.parent().unwrap().exists());
    }
}

#[tokio::test]
async fn pairing_rejects_mismatched_response_and_does_not_echo_server_errors() {
    for (status, body) in [
        (
            "200 OK",
            format!(r#"{{"node_id":"other","node_token":"{TOKEN}"}}"#),
        ),
        ("200 OK", r#"{"node_id":"test","node_token":""}"#.into()),
        (
            "200 OK",
            format!(
                r#"{{"node_id":"test","node_token":"{TOKEN}","pad":"{}"}}"#,
                "x".repeat(16384)
            ),
        ),
        ("403 Forbidden", TOKEN.into()),
    ] {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/w/test", server.local_addr().unwrap());
        let cfg = fixture(file("identity"), url);
        let ((), result) = tokio::join!(
            respond(&server, status, "", &body),
            pair_node_with_hub(&cfg.hub_http_url, "synthetic", cfg.profile)
        );
        let err = result.expect_err("invalid pairing must fail");
        assert!(!format!("{err:#}").contains(TOKEN));
    }
}

#[tokio::test]
async fn explicit_pair_rotates_matching_state_only_after_reserving_it() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/w/test", server.local_addr().unwrap());
    let path = file("rotate");
    let cfg = fixture(path.clone(), url.clone());
    save_persisted_credentials(&path, &stored(&url)).unwrap();
    let rotate = || resolve_node_token(&url, &cfg.profile, &path, None, Some("synthetic".into()));
    let body = r#"{"node_id":"test","node_token":"rotated"}"#;
    let ((), result) = tokio::join!(respond(&server, "200 OK", "", body), rotate());
    assert_eq!(result.unwrap(), "rotated");
    assert_eq!(
        resolve_node_token(&url, &cfg.profile, &path, None, None)
            .await
            .unwrap(),
        "rotated"
    );
    let saved = std::fs::read(&path).unwrap();
    let reserved = path.with_file_name("credentials.json.pairing.tmp");
    std::fs::write(&reserved, "pending").unwrap();
    assert!(timeout(Duration::from_secs(1), rotate())
        .await
        .unwrap()
        .is_err());
    assert!(timeout(Duration::from_millis(100), server.accept())
        .await
        .is_err());
    assert_eq!(std::fs::read(&path).unwrap(), saved);
    assert_eq!(std::fs::read(&reserved).unwrap(), b"pending");
}

#[tokio::test]
async fn remote_pair_does_not_authorize_overwriting_replaced_state_or_connecting() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/w/test", server.local_addr().unwrap());
    let path = file("save-fails");
    let cfg = fixture(path.clone(), url.clone());
    let reply = async {
        let (mut socket, _) = server.accept().await.unwrap();
        let mut bytes = [0; 8192];
        assert!(socket.read(&mut bytes).await.unwrap() > 0);
        std::fs::create_dir(&path).unwrap();
        let body = r#"{"node_id":"test","node_token":"rotated"}"#;
        socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    };
    let ((), result) = tokio::join!(
        reply,
        resolve_node_token(&url, &cfg.profile, &path, None, Some("synthetic".into()))
    );
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("Hub paired but local save failed"));
    assert!(path.is_dir());
    assert!(!path.with_file_name("credentials.json.pairing.tmp").exists());
}

#[tokio::test]
async fn only_pre_welcome_credential_rejection_stops_reconnect() {
    for authenticated in [false, true] {
        let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = fixture(
            file("rejected"),
            format!("http://{}", hub.local_addr().unwrap()),
        );
        let client = tokio::spawn(run_node_session_once(Arc::new(cfg)));
        let mut ws = accept_async(hub.accept().await.unwrap().0).await.unwrap();
        ws.next().await.unwrap().unwrap();
        if authenticated {
            ws.send(session_tests::welcome()).await.unwrap();
            ws.next().await.unwrap().unwrap();
        }
        ws.close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: NODE_FRAME_REJECTED.into(),
            reason: TOKEN.into(),
        }))
        .await
        .unwrap();
        let err = timeout(Duration::from_secs(2), client)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(err.is::<AuthenticationRejected>(), !authenticated);
        assert!(!format!("{err:#}").contains(TOKEN));
    }
}

#[tokio::test]
async fn pairing_never_resends_the_code_via_http_redirect() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let other = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/w/test", server.local_addr().unwrap());
    let cfg = fixture(file("redirect"), url);
    let location = format!(
        "Location: http://{}/w/test/v1/pairing/complete\r\n",
        other.local_addr().unwrap()
    );
    let serve = async {
        respond(&server, "307 Temporary Redirect", &location, "").await;
        timeout(Duration::from_millis(500), other.accept())
            .await
            .is_ok()
    };
    let (followed, result) = tokio::join!(
        serve,
        pair_node_with_hub(&cfg.hub_http_url, "synthetic", cfg.profile)
    );
    assert!(result.is_err() && !followed);
}

#[tokio::test]
async fn node_rejects_early_commands_and_another_nodes_welcome() {
    for msg in [
        serde_json::json!({"type":"ping","ts_ms":5}),
        serde_json::json!({"type":"welcome","node_id":"other","server_time_ms":1}),
    ] {
        let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = fixture(
            file("handshake"),
            format!("http://{}", hub.local_addr().unwrap()),
        );
        let client = tokio::spawn(run_node_session_once(Arc::new(cfg)));
        let mut ws = accept_async(hub.accept().await.unwrap().0).await.unwrap();
        let first = ws.next().await.unwrap().unwrap();
        assert!(matches!(
            serde_json::from_str(first.to_text().unwrap()),
            Ok(NodeToHubFrame::Authenticate {
                attempt_version: TASK_ATTEMPT_VERSION,
                ..
            })
        ));
        ws.send(Message::Text(msg.to_string())).await.unwrap();
        let result = timeout(Duration::from_secs(2), client)
            .await
            .expect("handshake did not abort")
            .unwrap();
        assert!(result.unwrap_err().to_string().contains("Welcome"));
    }
}
