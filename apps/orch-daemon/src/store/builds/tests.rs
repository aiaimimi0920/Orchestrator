//! Synthetic ZIP/receipts only. No provider or local subprocess is invoked.
use super::*;
use serde_json::{json, Value};
const MASTER: &str = "cloud-build-test-master";
const TARGET: &str = "x86_64-unknown-linux-gnu";
const ZIP: &str = "UEsDBBQAAAAAAAAAIQAr0sIsQAAAAEAAAAAKAAAAcmVzdWx0LmJpbn9FTEYCAQEAAAAAAAAAAAAAAD4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQSwECFAMUAAAAAAAAACEAK9LCLEAAAABAAAAACgAAAAAAAAAAAAAAgIEAAAAAcmVzdWx0LmJpblBLBQYAAAAAAQABADgAAABoAAAAAAA=";
const HASH: &str = "08e547fc4ee7abfbfaa6b63d0cc995dcd8f94565a2313a16013a0252f3b90fc2";
fn token(h: &NativeHubEngine, scope: McpTokenScope) -> CreateMcpShareTokenResponse {
    h.create_mcp_share_token(CreateMcpShareTokenRequest {
        label: "fixture".into(),
        scopes: vec![scope],
        ttl_secs: 3600,
    })
    .unwrap()
}
fn rpc(h: &NativeHubEngine, t: &str, method: &str, params: Value) -> Option<Value> {
    let dispatch = h.authenticate_mcp(t, "admin")?;
    dispatch(
        serde_json::from_value(json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
            .unwrap(),
    )?
    .result
}
fn tool(h: &NativeHubEngine, t: &str, name: &str, args: Value) -> Option<Value> {
    let v = rpc(h, t, "tools/call", json!({"name":name,"arguments":args}))?;
    if v["isError"] != false {
        return None;
    }
    Some(serde_json::from_str(v["content"][0]["text"].as_str().unwrap()).unwrap())
}
fn admin(h: &NativeHubEngine, args: Value) -> Value {
    h.build_service().unwrap().manage(args).unwrap()
}
fn add(h: &NativeHubEngine, provider: &str) -> Value {
    admin(
        h,
        json!({"action":"add","name":"test","environment":"isolated","provider":provider}),
    )["id"]
        .clone()
}
fn receipt(j: &Value, ok: bool) -> Value {
    let mut spec = json!({"timeout_secs":300});
    for k in [
        "id",
        "resource_id",
        "provider",
        "project",
        "commit",
        "profile",
        "target",
    ] {
        spec[k] = j[k].clone();
    }
    json!({"manifest":{"spec":spec,"exit_code":if ok {0}else{101},"elapsed_ms":10,"toolchain":"1.90.0","filename":"build.zip","size":if ok {182}else{0},"sha256":if ok {HASH}else{""}},
        "platform":{"os":"Linux","arch":"x86_64","toolchain":"1.90.0","cpu":2,"memory_mib":null,"disk_mib":123},
        "lines":if ok {vec!["source ok","build ok","test ok"]}else{vec!["source ok","build failed","rustc E1234"]},"zip_base64":if ok {ZIP}else{""}})
}
fn run(h: &NativeHubEngine, j: &Value) -> Value {
    admin(
        h,
        json!({"action":"running","id":j["id"],"remote_id":"remote-fixture"}),
    )
}
fn finish(j: &Value, ok: bool) -> Value {
    json!({"action":"finish","id":j["id"],"remote_id":"remote-fixture","receipt":receipt(j,ok)})
}
fn policy(project: &str, clients: &[&str]) -> Value {
    json!({"project":project,"profile":"release","commit":"a".repeat(40),"target":TARGET,"output":"target/release/app","script":"ci/build.sh","max_cost_cents":0,"concurrency":1,"clients":clients,"timeout_secs":300})
}
fn ready(h: &NativeHubEngine, provider: &str, project: &str, clients: &[&str]) -> Value {
    let id = add(h, provider);
    admin(
        h,
        json!({"action":"configure","id":id,"policy":policy(project,clients)}),
    );
    assert!(h
        .build_service()
        .unwrap()
        .manage(json!({"action":"enable","id":id,"enabled":true}))
        .is_err());
    let probe = admin(h, json!({"action":"probe","id":id}));
    let script = admin(h, json!({"action":"inspect","id":probe["id"]}));
    assert!(script["script"]
        .as_str()
        .unwrap()
        .contains("cargo', 'test', '--offline'"));
    run(h, &probe);
    assert_eq!(admin(h, finish(&probe, true))["state"], "succeeded");
    admin(h, json!({"action":"enable","id":id,"enabled":true}));
    id
}
fn request(project: &str, n: u32) -> Value {
    json!({"key":format!("{n:032x}"),"project":project,"profile":"release","commit":"a".repeat(40),"target":TARGET})
}

#[test]
fn cloud_profile_import_is_bound_to_the_catalog_and_preserves_live_units() {
    use orch_engine::builds::CloudImports;
    let (h, ..) = open_native_engine(":memory:", MASTER).unwrap();
    let original = h.build_service().unwrap().dashboard().unwrap();
    let config = CloudImports::from_json(
        r#"[{"provider":"codex_cloud","name":"Office","environment":"isolated"}]"#,
    )
    .unwrap();
    let b = h.build_service().unwrap().with_cloud_imports(&config);
    let catalog = &b.dashboard().unwrap()["cloud_imports"];
    assert_eq!(catalog[0]["source"], "configured");
    assert_eq!(catalog[0]["environment"], "isolated");
    assert_eq!(catalog[1]["source"], "preset");
    let request = |p: &Value| json!({"action":"import","provider":p["provider"],"key":p["key"]});
    assert!(b.manage(request(&original["cloud_imports"][0])).is_err());
    for field in ["name", "environment", "enabled", "policy", "token"] {
        let mut body = request(&catalog[0]);
        body[field] = json!("override");
        assert!(b.manage(body).is_err());
    }
    for provider in ["loom", "muse_vm"] {
        let mut body = request(&catalog[0]);
        body["provider"] = json!(provider);
        assert!(b.manage(body).is_err());
    }
    assert_eq!(b.dashboard().unwrap()["resources"], json!([]));
    let id = ready(&h, "codex_cloud", "org/project", &[]);
    let before = b.dashboard().unwrap()["resources"].clone();
    let result = b.manage(request(&catalog[0])).unwrap();
    assert_eq!(result["created"], false);
    assert_eq!(result["id"], id);
    assert_eq!(b.dashboard().unwrap()["resources"], before);
    add(&h, "codex_cloud");
    assert!(b.manage(request(&catalog[0])).is_err());
    assert_eq!(
        b.dashboard().unwrap()["resources"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn cloud_profile_overrides_reject_invalid_and_ambiguous_input() {
    use orch_engine::builds::CloudImports;
    let p = json!({"provider":"muse_vm","name":"Muse","environment":"demo"});
    for invalid in [
        json!([p, p]),
        json!([{"provider":"loom","name":"L","environment":"test"}]),
        json!([{"provider":"muse_vm","name":"M","environment":"../x"}]),
        json!([{"provider":"muse_vm","name":"M","environment":"vm","token":"private"}]),
        json!({}),
    ] {
        assert!(CloudImports::from_json(&invalid.to_string()).is_err());
    }
    assert!(CloudImports::from_json(&" ".repeat(4097)).is_err());
}
#[test]
fn missing_probe_tools_never_grant_capacity_or_accept_private_logs() {
    let (h, ..) = open_native_engine(":memory:", MASTER).unwrap();
    let id = add(&h, "muse_vm");
    let j = admin(&h, json!({"action":"probe","id":id}));
    let inspect = json!({"action":"inspect","id":j["id"]});
    let initial = admin(&h, inspect.clone());
    assert_eq!(initial["script_sha256"].as_str().unwrap().len(), 64);
    run(&h, &j);
    assert!(admin(&h, inspect).get("script_sha256").is_none());
    let service = h.build_service().unwrap();
    let mut done = finish(&j, true);
    done["receipt"]["lines"] = json!(["source ok", "build ok", "test ok", "cargo lookup failed"]);
    assert!(service.manage(done).is_err());
    let mut failed = finish(&j, false);
    failed["receipt"]["manifest"]["toolchain"] = json!("unknown");
    failed["receipt"]["platform"]["toolchain"] = json!("unknown");
    failed["receipt"]["lines"] = json!(["/private/rustc lookup failed"]);
    assert!(service.manage(failed.clone()).is_err());
    failed["receipt"]["lines"] = json!([
        "rustc lookup failed",
        "cargo lookup failed",
        "toolchain failed"
    ]);
    assert_eq!(admin(&h, failed)["state"], "failed");
    let item = &service.dashboard().unwrap()["resources"][0];
    assert_eq!(item["authentication"], "probe_failed");
    assert_eq!(item["accepting_requests"], false);
    assert!(service
        .manage(json!({"action":"artifact","id":j["id"]}))
        .is_err());
}

#[test]
fn standalone_probe_never_grants_project_capacity() {
    let (h, ..) = open_native_engine(":memory:", MASTER).unwrap();
    let id = admin(&h, json!({"action":"add","name":"standalone","provider":"antigravity_remote","environment":"outside-of-project"}))["id"].clone();
    let job = admin(&h, json!({"action":"probe","id":id}));
    run(&h, &job);
    admin(&h, finish(&job, true));
    let service = h.build_service().unwrap();
    let item = &service.dashboard().unwrap()["resources"][0];
    assert_eq!(item["connected"], true);
    assert_eq!(item["probe_only"], true);
    assert_eq!(item["accepting_requests"], false);
    assert!(service
        .manage(json!({"action":"configure","id":id,"policy":policy("org/repo",&[])}))
        .is_err());
    assert!(service
        .manage(json!({"action":"enable","id":id,"enabled":true}))
        .is_err());
}

#[test]
fn authenticated_catalog_ownership_dedup_receipt_and_revocation() {
    let (h, ..) = open_native_engine(":memory:", MASTER).unwrap();
    let a = token(&h, McpTokenScope::BuildsUse);
    let t = &a.mcp_token;
    let b = token(&h, McpTokenScope::BuildsUse);
    let reader = token(&h, McpTokenScope::TasksRead);
    for (key, count) in [(t, 7), (&reader.mcp_token, 0)] {
        assert_eq!(
            rpc(&h, key, "tools/list", json!({"category":"builds"})).unwrap()["tools"]
                .as_array()
                .unwrap()
                .len(),
            count
        );
    }
    assert!(tool(&h, &reader.mcp_token, "list_build_resources", json!({})).is_none());
    let project = "org/repo";
    let req = request(project, 1);
    assert!(tool(&h, t, "submit_build", req.clone()).is_none());
    let id = ready(&h, "codex_cloud", project, &[&a.token_id]);
    assert_eq!(
        tool(&h, &b.mcp_token, "list_build_resources", json!({})),
        Some(json!([]))
    );
    let resources = tool(&h, t, "list_build_resources", json!({})).unwrap();
    assert_eq!(resources[0]["accepting_requests"], true);
    for private in ["clients", "ci/build.sh", "isolated", "remote-fixture"] {
        assert!(!resources.to_string().contains(private));
    }
    for field in [
        "commit",
        "target",
        "profile",
        "project",
        "resource_id",
        "command",
    ] {
        let mut bad = req.clone();
        bad[field] = json!("x");
        assert!(tool(&h, t, "submit_build", bad).is_none());
    }
    let j = tool(&h, t, "submit_build", req.clone()).unwrap();
    assert_eq!(tool(&h, t, "submit_build", req), Some(j.clone()));
    assert!(tool(&h, t, "submit_build", request("other/project", 1)).is_none());
    let arg = json!({"id":j["id"]});
    admin(&h, json!({"action":"handoff","id":j["id"]}));
    run(&h, &j);
    let s = h.build_service().unwrap();
    for pointer in [
        "/receipt/manifest/spec/commit",
        "/receipt/manifest/sha256",
        "/receipt/zip_base64",
        "/remote_id",
        "/receipt/lines/0",
        "/receipt/platform/arch",
    ] {
        let mut bad = finish(&j, true);
        *bad.pointer_mut(pointer).unwrap() = json!("bad");
        assert!(s.manage(bad).is_err());
    }
    admin(&h, finish(&j, true));
    assert!(s.manage(finish(&j, true)).is_err());
    for name in [
        "get_build_status",
        "get_build_logs",
        "cancel_build",
        "fetch_build_artifacts",
    ] {
        assert!(tool(&h, &b.mcp_token, name, arg.clone()).is_none());
    }
    assert_eq!(
        tool(&h, t, "fetch_build_artifacts", arg.clone()).unwrap()["zip_base64"],
        ZIP
    );
    assert_eq!(
        tool(&h, t, "get_build_history", json!({})).unwrap()[0]["state"],
        "succeeded"
    );
    admin(
        &h,
        json!({"action":"configure","id":id,"policy":policy(project,&[])}),
    );
    assert!(tool(&h, t, "fetch_build_artifacts", arg).is_none());
    assert_eq!(tool(&h, t, "get_build_history", json!({})), Some(json!([])));
    assert!(h.revoke_mcp_client(&a.token_id).unwrap());
    assert!(tool(&h, t, "list_build_resources", json!({})).is_none());
}
#[test]
fn parallel_providers_fifo_failure_and_unconfirmed_cancellation() {
    let (h, ..) = open_native_engine(":memory:", MASTER).unwrap();
    let r = ready(&h, "antigravity_remote", "org/a", &[]);
    ready(&h, "muse_vm", "org/b", &[]);
    let submit = |p, n| tool(&h, "admin", "submit_build", request(p, n)).unwrap();
    let a = submit("org/a", 1);
    let b = submit("org/b", 2);
    let c = submit("org/a", 3);
    let accept = |j: &Value| {
        h.build_service()
            .unwrap()
            .manage(json!({"action":"handoff","id":j["id"]}))
    };
    assert!(accept(&c).is_err());
    accept(&a).unwrap();
    accept(&b).unwrap();
    run(&h, &a);
    run(&h, &b);
    let arg = json!({"id":a["id"]});
    assert_eq!(
        tool(&h, "admin", "cancel_build", arg).unwrap()["state"],
        "cancel_pending"
    );
    assert!(accept(&c).is_err());
    assert!(h.build_service().unwrap().manage(finish(&a, true)).is_err());
    assert_eq!(admin(&h, finish(&b, false))["state"], "failed");
    assert!(tool(&h, "admin", "fetch_build_artifacts", json!({"id":b["id"]})).is_none());
    assert_eq!(
        tool(
            &h,
            "admin",
            "get_build_logs",
            json!({"id":b["id"],"cursor":5})
        )
        .unwrap()["lines"][0],
        "rustc E1234"
    );
    admin(&h, json!({"action":"confirm_stopped","id":a["id"]}));
    assert_eq!(
        tool(&h, "admin", "cancel_build", json!({"id":c["id"]})).unwrap()["state"],
        "cancelled"
    );
    admin(&h, json!({"action":"disconnect","id":r}));
    assert!(tool(&h, "admin", "submit_build", request("org/a", 4)).is_none());
}
#[test]
fn restart_preserves_reservation_timeout_and_expiry() {
    let path = std::env::temp_dir().join(format!("orch-builds-{}.db", NativeClock.random_hex(12)));
    let (h, ..) = open_native_engine(&path, MASTER).unwrap();
    let r = ready(&h, "codex_cloud", "org/a", &[]);
    let j = tool(&h, "admin", "submit_build", request("org/a", 1)).unwrap();
    admin(&h, json!({"action":"handoff","id":j["id"]}));
    run(&h, &j);
    drop(h);
    let (h, ..) = open_native_engine(&path, MASTER).unwrap();
    let s = h.build_service().unwrap();
    assert_eq!(s.dashboard().unwrap()["jobs"][0]["state"], "running");
    h.storage.writer.lock().unwrap().execute_batch("UPDATE build_jobs SET doc=json_set(doc,'$.deadline',1) WHERE active=1;UPDATE build_jobs SET doc=json_set(doc,'$.updated',1) WHERE principal='probe'").unwrap();
    let dash = s.dashboard().unwrap();
    assert_eq!(dash["jobs"][0]["state"], "timed_out");
    assert_eq!(dash["resources"][0]["authentication"], "expired");
    assert!(s.manage(json!({"action":"probe","id":r})).is_err());
    assert!(tool(&h, "admin", "submit_build", request("org/a", 2)).is_none());
    admin(&h, json!({"action":"confirm_stopped","id":j["id"]}));
    assert_eq!(
        admin(&h, json!({"action":"probe","id":r}))["state"],
        "handoff"
    );
}
#[test]
fn admin_cannot_grant_unbounded_or_unverified_capabilities() {
    let (h, ..) = open_native_engine(":memory:", MASTER).unwrap();
    let id = add(&h, "muse_vm");
    for (field, value) in [
        ("script", json!("../ci.sh")),
        ("target", json!("x86_64-pc-windows-msvc")),
        ("max_cost_cents", json!(1)),
        ("timeout_secs", json!(0)),
        ("concurrency", json!(2)),
        ("clients", json!(["mcp_00000000000000000000000000000000"])),
    ] {
        let mut p = policy("org/a", &[]);
        p[field] = value;
        assert!(h
            .build_service()
            .unwrap()
            .manage(json!({"action":"configure","id":id,"policy":p}))
            .is_err());
    }
}
