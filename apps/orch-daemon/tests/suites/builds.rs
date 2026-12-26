use super::*;
use serde_json::Value;

#[tokio::test]
async fn cloud_build_management_is_not_a_share_token_capability() {
    let admin = "isolated-build-admin-fixture";
    let (address, _server) = spawn_daemon_server(
        "127.0.0.1:0".parse().unwrap(),
        DaemonConfig {
            edition: RuntimeEdition::Web,
            admin_token: admin.into(),
            master_secret: "isolated-build-master-fixture".into(),
            db_path: ":memory:".into(),
        },
    )
    .await
    .unwrap();
    let base = format!("http://{address}");
    let url = format!("{base}/v1/builds");
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let issued: CreateMcpShareTokenResponse = http
        .post(format!("{base}/v1/mcp/tokens"))
        .bearer_auth(admin)
        .json(&json!({"label":"builder","scopes":["builds_use"],"ttl_secs":300}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let body = json!({"action":"add","provider":"antigravity_remote","environment":"isolated","name":"test"});
    for request in [
        http.get(&url),
        http.get(&url).bearer_auth(&issued.mcp_token),
        http.post(&url).bearer_auth(&issued.mcp_token).json(&body),
    ] {
        assert_eq!(request.send().await.unwrap().status().as_u16(), 401);
    }
    http.post(&url)
        .bearer_auth(admin)
        .json(&body)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let data: Value = http
        .get(&url)
        .bearer_auth(admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(data["resources"].as_array().unwrap().len(), 1);
    assert_eq!(data["resources"][0]["automatic"], false);
    assert_eq!(data["resources"][0]["connected"], false);
    let profiles = data["cloud_imports"].as_array().unwrap();
    assert_eq!(profiles.len(), 3);
    for (p, environment) in
        profiles
            .iter()
            .zip(["asenvcfg_base", "outside-of-project", "secure-vm"])
    {
        assert_eq!(p["environment"], environment);
        let import = json!({"action":"import","provider":p["provider"],"key":p["key"]});
        let post = |token: &str| http.post(&url).bearer_auth(token).json(&import).send();
        assert_eq!(
            post(&issued.mcp_token).await.unwrap().status().as_u16(),
            401
        );
        let first: Value = post(admin)
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let again: Value = post(admin)
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(first["created"], true);
        assert_eq!(first["environment"], environment);
        assert_eq!(again["created"], false);
        assert_eq!(first["id"], again["id"]);
    }
    let after: Value = http
        .get(&url)
        .bearer_auth(admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after["resources"].as_array().unwrap().len(), 4);
    assert_eq!(after["jobs"], json!([]));
    for r in after["resources"].as_array().unwrap() {
        assert_eq!(r["connected"], false);
        assert_eq!(r["enabled"], false);
        assert!(r["policy"].is_null());
        assert_eq!(r["probe_only"], r["environment"] == "outside-of-project");
    }
    let answer:Value=http.post(format!("{base}/mcp")).bearer_auth(&issued.mcp_token)
        .json(&json!({"jsonrpc":"2.0","method":"tools/call","id":7,"params":{"name":"list_build_resources","arguments":{}}}))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(answer["result"]["content"][0]["text"], "[]");
}
