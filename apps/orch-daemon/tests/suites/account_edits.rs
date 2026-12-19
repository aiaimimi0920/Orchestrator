use orch_daemon::{spawn_daemon_server, DaemonConfig};
use orch_protocol::RuntimeEdition;
use reqwest::{Client, RequestBuilder, Response};
use serde_json::{json, Value};

async fn race(operation: &str, request: impl Fn() -> RequestBuilder) -> Value {
    let (a, b) = tokio::join!(request().send(), request().send());
    let mut responses = [a.unwrap(), b.unwrap()];
    responses.sort_by_key(Response::status);
    let [winner, loser] = responses;
    assert_eq!(winner.status(), 200, "{operation}: winner");
    assert_eq!(loser.status(), 409, "{operation}: loser");
    let raw = winner.text().await.unwrap();
    assert!(!raw.contains("private-fixture") && !raw.contains("wrapped_dek"));
    serde_json::from_str(&raw).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_account_edits_preserve_policy_and_never_revive_a_deleted_generation() {
    check_edits(":memory:".into()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_account_edits_with_file_backed_wal() {
    use rand_core::{OsRng, RngCore};
    let path = std::env::temp_dir().join(format!("orch-edits-{:016x}.db", OsRng.next_u64()));
    check_edits(path.into_os_string().into_string().unwrap()).await;
}

async fn check_edits(db_path: String) {
    let token = "account-admin-fixture";
    let (addr, _server) = spawn_daemon_server(
        "127.0.0.1:0".parse().unwrap(),
        DaemonConfig {
            edition: RuntimeEdition::Api,
            admin_token: token.into(),
            master_secret: "account-test-master".into(),
            db_path,
        },
    )
    .await
    .unwrap();
    let http = Client::new();
    let base = format!("http://{addr}/v1");
    let url = format!("{base}/account-changes");
    let post = |v: &Value| http.post(&url).bearer_auth(token).json(v);
    let id = "轮换 / 账号 %";
    let create = json!({"operation":"create","account":{"account_id":id,"provider":"generic_o_auth",
        "label":"restricted","scopes":["read"],"priority":3,"quota_limit":1,"quota_window_secs":3600,
        "secret_payload":"private-fixture"}});
    assert_eq!(
        http.post(&url).json(&create).send().await.unwrap().status(),
        401
    );
    let first = race("create", || post(&create)).await;
    let revision = first["credential_revision"].as_str().unwrap();
    assert_eq!(revision.len(), 64);
    let lease = || {
        http.post(format!("{base}/accounts/lease"))
            .bearer_auth(token)
            .json(&json!({"provider":"generic_o_auth","ttl_secs":60,"scopes":["read"]}))
    };
    assert_eq!(lease().send().await.unwrap().status(), 200);
    let cooldown = json!({"operation":"cooldown","account_id":id,"expected_revision":revision,"cooldown_secs":1800});
    let cooled = post(&cooldown)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cooled["credential_revision"], revision);
    let rotate = json!({"operation":"rotate","account_id":id,"expected_revision":revision,
        "provider":"generic_o_auth","secret_payload":"private-fixture"});
    let mut bad = rotate.clone();
    bad["provider"] = json!("cloudflare");
    assert_eq!(post(&bad).send().await.unwrap().status(), 400);
    bad["expected_revision"] = json!("private-fixture");
    let malformed = post(&bad).send().await.unwrap();
    assert_eq!(malformed.status(), 400);
    assert!(!malformed.text().await.unwrap().contains("private-fixture"));
    let next = race("rotate", || post(&rotate)).await;
    assert_ne!(next["credential_revision"], revision);
    for key in [
        "account_id",
        "label",
        "provider",
        "priority",
        "scopes",
        "quota_used",
        "quota_limit",
        "quota_reset_at_ms",
        "cooldown_until_ms",
    ] {
        assert_eq!(next[key], cooled[key], "{key}");
    }
    assert_eq!(next["quota_used"], 1);
    assert_eq!(lease().send().await.unwrap().status(), 422);
    let mut remove = json!({"operation":"remove","account_id":id,"expected_revision":revision});
    for stale in [&remove, &cooldown, &rotate] {
        assert_eq!(post(stale).send().await.unwrap().status(), 409);
    }
    remove["expected_revision"] = next["credential_revision"].clone();
    assert_eq!(race("remove", || post(&remove)).await["removed"], true);
    let mut stale = rotate;
    stale["expected_revision"] = remove["expected_revision"].clone();
    assert_eq!(post(&stale).send().await.unwrap().status(), 409);
    let list = http
        .get(format!("{base}/accounts"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(list.json::<Value>().await.unwrap(), json!([]));
    assert_eq!(post(&create).send().await.unwrap().status(), 200);
    assert_eq!(post(&remove).send().await.unwrap().status(), 409);
}
