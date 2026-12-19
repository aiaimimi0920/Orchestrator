use super::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn no_partial_registration_or_ambiguous_names() {
    let dir = std::env::temp_dir().join(format!("orch-apps-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let spec = |id: &str| {
        format!("app_id='{id}'\ndisplay_name='导出'\n[trigger]\ntype='http_webhook'\nbase_url='https://example.invalid/api'\n")
    };
    std::fs::write(dir.join("app.toml"), spec("export")).unwrap();
    assert_eq!(try_load_generic_app_manifests(&dir).unwrap().len(), 1);
    for bad in [
        spec("EXPORT"),
        spec("Loom"),
        spec("beaver"),
        spec("other") + "bearer_en='secret'\n",
        spec("other") + "bearer_env='ORCH_NODE_TOKEN'\n",
        spec("other") + "health_path='../private'\n",
        "x".repeat(65537),
    ] {
        std::fs::write(dir.join("other.TOML"), bad).unwrap();
        let err = try_load_generic_app_manifests(&dir).unwrap_err();
        assert!(!format!("{err:#}").contains("secret"));
    }
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(try_load_generic_app_manifests(&dir).is_err());
}

fn webhook(base_url: String, auth: bool) -> GenericAppManifest {
    GenericAppManifest {
        app_id: "fixture".into(),
        display_name: "test".into(),
        trigger: GenericTriggerSpec::HttpWebhook {
            base_url,
            health_path: Some("/ready".into()),
            bearer_env: auth.then(|| "ORCH_WEBHOOK_MISSING_TEST_TOKEN_971".into()),
        },
    }
}

async fn invoke(app: GenericAppManifest, action: &str) -> Result<ExecutionOutcome> {
    let (_owner, cancel) = watch::channel(false);
    let (tx, _rx) = mpsc::unbounded_channel();
    invoke_local_application(
        "fixture",
        action,
        &json!({}),
        &[app],
        &BTreeMap::new(),
        Some(Duration::from_secs(2)),
        cancel,
        tx,
    )
    .await
}

#[tokio::test]
async fn bearer_and_route_validation_precede_network_access() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/api", listener.local_addr().unwrap());
    assert!(invoke(webhook(base.clone(), true), "run").await.is_err());
    for bad in [
        "../other",
        "a/%2e%2e/x",
        "//other",
        "/a/./b",
        "a?token=secret",
        "x#fragment",
        "a\\b",
        "",
    ] {
        assert!(invoke(webhook(base.clone(), false), bad).await.is_err());
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err()
    );
    assert_eq!(
        app_endpoint(&base, "/jobs/run").unwrap().path(),
        "/api/jobs/run"
    );
}

#[tokio::test]
async fn health_and_action_use_the_same_prefix_and_never_follow_redirects() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/api/", listener.local_addr().unwrap());
    let peer = async {
        for expected in ["GET /api/ready ", "POST /api/run "] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut first = Vec::new();
            while !first.contains(&b'\n') {
                let mut bytes = [0; 512];
                let n = socket.read(&mut bytes).await.unwrap();
                assert_ne!(n, 0);
                first.extend_from_slice(&bytes[..n]);
            }
            assert!(first.starts_with(expected.as_bytes()));
            socket.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
        }
    };
    let run = async {
        let app = webhook(base, false);
        assert!(!app.startup_health().await.unwrap());
        assert_eq!(invoke(app, "run").await.unwrap().exit_code, 1);
    };
    tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(peer, run) })
        .await
        .unwrap();
}
