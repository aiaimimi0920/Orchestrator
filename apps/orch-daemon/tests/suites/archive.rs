use super::*;
use std::fs;

fn offline(root: &Path, id: &str) -> Command {
    let mut c = daemon(root, "unused");
    c.env_remove("ORCH_ADMIN_TOKEN")
        .env_remove("ORCH_DB_PATH")
        .args(["--expect-hub", id]);
    c
}

async fn receipt(cmd: &mut Command, event: &str) -> serde_json::Value {
    let result = timeout(Duration::from_secs(8), cmd.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let out: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(out["event"], event);
    out["receipt"].clone()
}

async fn open(dir: &Path, db: &Path, id: Option<&str>) -> (Child, String, String) {
    let mut cmd = daemon(dir, db.to_str().unwrap());
    cmd.args(["--bind", "127.0.0.1:0"]);
    if let Some(id) = id {
        cmd.args(["--expect-hub", id]);
    }
    let mut proc = cmd.spawn().unwrap();
    let line = timeout(
        Duration::from_secs(5),
        BufReader::new(proc.stdout.take().unwrap())
            .lines()
            .next_line(),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    let ready: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(ready["event"], "orch_daemon_listening");
    let got = ready["hub_id"].as_str().unwrap();
    assert_eq!(got.len(), 32);
    if let Some(id) = id {
        assert_eq!(got, id);
    }
    (proc, ready["addr"].as_str().unwrap().into(), got.into())
}

#[tokio::test]
async fn existing_only_refuses_missing_unbound_or_wrong_hub() {
    let dir = root("guard");
    let expected = "e".repeat(32);
    for path in [
        dir.join("absent/db"),
        dir.join("missing.db"),
        PathBuf::from("relative.db"),
        PathBuf::from(":memory:"),
    ] {
        rejected(daemon(&dir, path.to_str().unwrap()).args([
            "--bind",
            "127.0.0.1:0",
            "--expect-hub",
            &expected,
        ]))
        .await;
    }
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    let db = dir.join("a.db");
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute_batch("CREATE TABLE unrelated(n)")
        .unwrap();
    rejected(daemon(&dir, db.to_str().unwrap()).args([
        "--bind",
        "127.0.0.1:0",
        "--expect-hub",
        &expected,
    ]))
    .await;
    let tables: i64 = rusqlite::Connection::open(&db)
        .unwrap()
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type='table'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tables, 1);
    let other = dir.join("b.db");
    let (mut child, _, _) = open(&dir, &other, None).await;
    child.kill().await.unwrap();
    rejected(daemon(&dir, other.to_str().unwrap()).args([
        "--bind",
        "127.0.0.1:0",
        "--expect-hub",
        &expected,
    ]))
    .await;
}

async fn scoped_submissions(
    http: &reqwest::Client,
    base: &str,
    bearer: &str,
    task: &serde_json::Value,
    dag: &serde_json::Value,
    created: bool,
) -> Vec<String> {
    let mut ids = Vec::new();
    for (name, cmd, field, id) in [
        ("tasks_submit", task, "task", "task_id"),
        ("workflows_submit", dag, "workflow", "workflow_id"),
    ] {
        let body = json!({"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":name,"arguments":cmd}});
        let response = http
            .post(format!("{base}/mcp"))
            .bearer_auth(bearer)
            .json(&body)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<serde_json::Value>()
            .await
            .unwrap();
        assert_eq!(response["result"]["isError"], false);
        let text = response["result"]["content"][0]["text"].as_str().unwrap();
        let receipt: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(receipt["key"], cmd["key"]);
        assert_eq!(receipt["created"], created);
        ids.push(receipt[field][id].as_str().unwrap().to_owned());
    }
    ids
}

#[tokio::test]
async fn authenticated_offline_backup_detects_mixed_objects_and_reopens_a_separate_copy() {
    let dir = root("archive");
    let db = dir.join("source.db");
    let (mut proc, base, id) = open(&dir, &db, None).await;
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let obj = "snapshots/project/latest.bundle.json";
    http.post(format!("{base}/v1/accounts")).bearer_auth(ADMIN)
        .json(&json!({"account_id":"fixture","provider":"generic_o_auth","label":"local",
            "scopes":["read"],"secret_payload":"local-archive-fixture","quota_limit":1,"priority":1}))
        .send().await.unwrap().error_for_status().unwrap();
    let command = json!({"action":"submit","key":"f".repeat(32),"task":{
        "title":"before backup","requires_approval":true,"payload":{"kind":"build_test","command":"not-executed","args":[],"env":{}}
    }});
    let endpoint = format!("{base}/v1/task-submissions");
    assert_eq!(
        http.post(&endpoint)
            .json(&command)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let submit = || {
        http.post(&endpoint)
            .bearer_auth(ADMIN)
            .json(&command)
            .send()
    };
    let (left, right) = tokio::join!(submit(), submit());
    let (left, right) = (left.unwrap(), right.unwrap());
    let mut codes = [left.status().as_u16(), right.status().as_u16()];
    codes.sort();
    assert_eq!(codes, [200, 201]);
    let original = left.json::<serde_json::Value>().await.unwrap();
    let duplicate = right.json::<serde_json::Value>().await.unwrap();
    assert_eq!(original["task"], duplicate["task"]);
    assert_ne!(original["created"], duplicate["created"]);
    let a: TaskRecord = serde_json::from_value(original["task"].clone()).unwrap();
    assert_eq!(a.state, TaskState::AwaitingApproval);
    let workflow_cmd = json!({"action":"submit","key":command["key"],"workflow":{
        "workflow_name":"freeze","steps":[
            {"step_key":"later","after_steps":["first"],"task":command["task"]},
            {"step_key":"first","task":command["task"]}
        ]
    }});
    let url = format!("{base}/v1/workflow-submissions");
    assert_eq!(
        http.post(&url)
            .json(&workflow_cmd)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let submit_workflow = || {
        http.post(&url)
            .bearer_auth(ADMIN)
            .json(&workflow_cmd)
            .send()
    };
    let (l, r) = tokio::join!(submit_workflow(), submit_workflow());
    let (l, r) = (l.unwrap(), r.unwrap());
    let mut codes = [l.status().as_u16(), r.status().as_u16()];
    codes.sort();
    assert_eq!(codes, [200, 201]);
    let graph = l.json::<serde_json::Value>().await.unwrap();
    assert_eq!(
        graph["workflow"],
        r.json::<serde_json::Value>().await.unwrap()["workflow"]
    );
    assert_eq!(
        graph["workflow"]["tasks"][1]["state"],
        "blocked_by_dependencies"
    );
    let issue = || {
        http.post(format!("{base}/v1/mcp/tokens"))
            .bearer_auth(ADMIN)
            .json(&json!({"label":"archive-client","scopes":["tasks_read","tasks_write"],"ttl_secs":600}))
            .send()
    };
    let active = issue()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<orch_protocol::CreateMcpShareTokenResponse>()
        .await
        .unwrap();
    let owner_ids = scoped_submissions(&http, &base, ADMIN, &command, &workflow_cmd, false).await;
    let client_ids = scoped_submissions(
        &http,
        &base,
        &active.mcp_token,
        &command,
        &workflow_cmd,
        true,
    )
    .await;
    assert!(client_ids.iter().all(|id| !owner_ids.contains(id)));
    let revoked = issue()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<orch_protocol::CreateMcpShareTokenResponse>()
        .await
        .unwrap();
    let result = http
        .delete(format!("{base}/v1/mcp/tokens/{}", revoked.token_id))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(result["revoked"], true);
    http.put(format!("{base}/v1/snapshots/{obj}"))
        .bearer_auth(ADMIN)
        .body("first generation")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let archive = dir.join("sealed");
    let create = || {
        let mut c = offline(&dir, &id);
        c.arg("--db").arg(&db).arg("--backup-to").arg(&archive);
        c
    };
    rejected(&mut create()).await;
    assert!(!archive.exists());
    proc.kill().await.unwrap();
    let sealed = receipt(&mut create(), "orch_backup_created").await;
    assert_eq!(sealed["objects"], 1);
    assert_eq!(sealed["hub_id"], id);
    assert_eq!(sealed["manifest_sha256"].as_str().unwrap().len(), 64);
    rejected(&mut create()).await;
    let check = || {
        let mut c = offline(&dir, &id);
        c.arg("--verify-backup").arg(&archive);
        c
    };
    let verified = receipt(&mut check(), "orch_backup_verified").await;
    assert_eq!(verified, sealed);
    let original_db = archive.join("hub.sqlite3");
    rejected(daemon(&dir, original_db.to_str().unwrap()).args([
        "--bind",
        "127.0.0.1:0",
        "--expect-hub",
        &id,
    ]))
    .await;
    rejected(
        offline(&dir, &id)
            .arg("--db")
            .arg(&original_db)
            .arg("--backup-to")
            .arg(dir.join("nested")),
    )
    .await;
    assert_eq!(receipt(&mut check(), "orch_backup_verified").await, sealed);
    rejected(check().env("ORCH_MASTER_SECRET", "different-private-fixture-master")).await;
    let restored = dir.join("restored.db");
    fs::copy(archive.join("hub.sqlite3"), &restored).unwrap();
    let original = archive
        .join(format!("hub.sqlite3.snapshots-{id}"))
        .join(obj);
    let copy = dir.join(format!("restored.db.snapshots-{id}")).join(obj);
    fs::create_dir_all(copy.parent().unwrap()).unwrap();
    fs::copy(&original, &copy).unwrap();
    let (mut second, base, _) = open(&dir, &restored, Some(&id)).await;
    let inventory = http
        .get(format!("{base}/v1/mcp/tokens"))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Vec<orch_protocol::McpClient>>()
        .await
        .unwrap();
    assert_eq!(inventory, vec![orch_protocol::McpClient::from(&active)]);
    assert_eq!(
        scoped_submissions(
            &http,
            &base,
            &active.mcp_token,
            &command,
            &workflow_cmd,
            false
        )
        .await,
        client_ids
    );
    for (client, allowed) in [(active, true), (revoked, false)] {
        let result = http
            .post(format!("{base}/mcp"))
            .bearer_auth(client.mcp_token)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<serde_json::Value>()
            .await
            .unwrap();
        if allowed {
            assert!(result["result"]["tools"].is_array());
        } else {
            assert_eq!(result["error"]["code"], -32003);
        }
    }
    let lease = http
        .post(format!("{base}/v1/accounts/lease"))
        .bearer_auth(ADMIN)
        .json(&json!({"provider":"generic_o_auth","scopes":["read"],"ttl_secs":60}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(lease["account_id"], "fixture");
    assert!(lease["credential_value"]
        .as_str()
        .is_some_and(|v| !v.is_empty()));
    let query = http
        .get(format!("{base}/v1/tasks/{}", a.task_id))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<TaskRecord>()
        .await
        .unwrap();
    assert_eq!(query.state, TaskState::AwaitingApproval);
    assert_eq!(query.req.title, "before backup");
    let replay = http
        .post(format!("{base}/v1/task-submissions"))
        .bearer_auth(ADMIN)
        .json(&command)
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status(), 200);
    let saved = replay.json::<serde_json::Value>().await.unwrap();
    assert_eq!(saved["task"], serde_json::to_value(&a).unwrap());
    assert_eq!(saved["created"], false);
    let restored = http
        .post(format!("{base}/v1/workflow-submissions"))
        .bearer_auth(ADMIN)
        .json(&workflow_cmd)
        .send()
        .await
        .unwrap();
    assert_eq!(restored.status(), 200);
    let replay = restored.json::<serde_json::Value>().await.unwrap();
    assert_eq!(replay["created"], false);
    assert_eq!(replay["workflow"], graph["workflow"]);
    let mut edit = command.clone();
    edit["task"]["requires_approval"] = json!(false);
    assert_eq!(
        http.post(format!("{base}/v1/task-submissions"))
            .bearer_auth(ADMIN)
            .json(&edit)
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        http.get(format!("{base}/v1/snapshots/{obj}"))
            .bearer_auth(ADMIN)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "first generation"
    );
    second.kill().await.unwrap();
    // Both are valid SQLite files but neither is a usable recovery point.
    let corrupt = |sql: &str| {
        rusqlite::Connection::open(&db)
            .unwrap()
            .execute_batch(sql)
            .unwrap()
    };
    corrupt(
        "UPDATE tasks SET state='running',record_json=json_set(record_json,'$.state','running')",
    );
    rejected(
        offline(&dir, &id)
            .arg("--db")
            .arg(&db)
            .arg("--backup-to")
            .arg(dir.join("bad-owner")),
    )
    .await;
    corrupt("UPDATE tasks SET state='awaiting_approval',record_json=json_set(record_json,'$.state','awaiting_approval');
        UPDATE accounts SET encrypted_json='{}'");
    rejected(
        offline(&dir, &id)
            .arg("--db")
            .arg(&db)
            .arg("--backup-to")
            .arg(dir.join("bad-account")),
    )
    .await;
    fs::write(&original, "other generation").unwrap();
    rejected(&mut check()).await;
    fs::remove_file(&original).unwrap();
    rejected(&mut check()).await;
    fs::copy(&copy, &original).unwrap();
    let sidecar = archive.join("hub.sqlite3-wal");
    fs::write(&sidecar, "stale").unwrap();
    rejected(&mut check()).await;
    fs::remove_file(sidecar).unwrap();
    assert_eq!(receipt(&mut check(), "orch_backup_verified").await, sealed);
    let manifest = archive.join("manifest.json");
    let mut data: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    data["manifest"]["created_at_ms"] = json!(0);
    fs::write(manifest, serde_json::to_vec(&data).unwrap()).unwrap();
    rejected(&mut check()).await;
}
