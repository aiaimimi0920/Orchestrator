use super::*;
use crate::session_tests::fixture;
use orch_drivers::snapshot::WorkspaceSnapshotBundle;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

async fn accept(server: &TcpListener, path: &str) -> (TcpStream, String) {
    let (mut client, _) = server.accept().await.unwrap();
    let mut bytes = Vec::new();
    let body = loop {
        assert_ne!(client.read_buf(&mut bytes).await.unwrap(), 0);
        if let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let headers = std::str::from_utf8(&bytes[..body])
        .unwrap()
        .to_ascii_lowercase();
    assert!(headers.starts_with(&format!("put {path} ")));
    let length: usize = headers
        .lines()
        .find_map(|s| s.strip_prefix("content-length: "))
        .unwrap()
        .parse()
        .unwrap();
    while bytes.len() < body + length {
        assert_ne!(client.read_buf(&mut bytes).await.unwrap(), 0);
    }
    let bundle: WorkspaceSnapshotBundle = serde_json::from_slice(&bytes[body..]).unwrap();
    assert_eq!(bundle.files.len(), 1);
    (client, bundle.files[0].sha256.clone())
}

async fn ack(mut socket: TcpStream) {
    socket
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
}

async fn overlap(hold_mirror: bool) {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = std::env::temp_dir().join(format!(
        "orch-order-{}-{hold_mirror}-{}",
        std::process::id(),
        crate::now_ms()
    ));
    std::fs::create_dir(&root).unwrap();
    let cfg = Arc::new(fixture(
        root.clone(),
        format!("http://{}", server.local_addr().unwrap()),
    ));
    let mut publisher = Publisher::new();
    let start = |publisher: &mut Publisher, version: &str| {
        std::fs::write(root.join("version.txt"), version).unwrap();
        publisher.start(
            cfg.clone(),
            "project".into(),
            version.into(),
            format!("/{version}"),
            Some(format!("/latest?sig={version}")),
        );
    };
    start(&mut publisher, "old");
    let (old_attempt, old_hash) = accept(&server, "/old").await;
    let held = if hold_mirror {
        ack(old_attempt).await;
        let (old_mirror, hash) = accept(&server, "/latest?sig=old").await;
        assert_eq!(hash, old_hash);
        old_mirror
    } else {
        old_attempt
    };
    start(&mut publisher, "new");
    let (new_attempt, new_hash) = accept(&server, "/new").await;
    assert_ne!(old_hash, new_hash);
    ack(new_attempt).await;
    if hold_mirror {
        assert!(timeout(Duration::from_millis(150), server.accept())
            .await
            .is_err());
        ack(held).await;
        let (new_mirror, hash) = accept(&server, "/latest?sig=new").await;
        assert_eq!(hash, new_hash);
        ack(new_mirror).await;
    } else {
        let (new_mirror, hash) = accept(&server, "/latest?sig=new").await;
        assert_eq!(hash, new_hash);
        ack(new_mirror).await;
        publisher.tasks.join_next().await.unwrap().unwrap();
        ack(held).await;
    }
    while let Some(done) = publisher.tasks.join_next().await {
        done.unwrap();
    }
    assert!(timeout(Duration::from_millis(100), server.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn late_attempt_cannot_roll_back_a_newer_mirror() {
    timeout(Duration::from_secs(5), overlap(false))
        .await
        .unwrap();
}

#[tokio::test]
async fn in_flight_mirror_does_not_block_independent_attempt() {
    timeout(Duration::from_secs(5), overlap(true))
        .await
        .unwrap();
}
