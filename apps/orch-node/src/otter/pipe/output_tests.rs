use super::*;
use orch_drivers::loom_output::Output;
use serde_json::{json, Value};

fn fixture() -> (watch::Sender<bool>, Arc<Relay>, mpsc::Receiver<Pending>) {
    let (stop, shutdown) = watch::channel(false);
    let (tx, rx) = mpsc::channel(1);
    (stop, Arc::new(Relay::new(Writer { tx, shutdown })), rx)
}

fn config(root: PathBuf) -> NodeAgentConfig {
    let mut cfg = crate::session_tests::fixture(root, SCOPE.into());
    cfg.node_id = format!("orch-loom-{}", "a7".repeat(32));
    cfg.profile.node_id = cfg.node_id.clone();
    cfg.profile.tags = vec![
        "loom-managed-v1".into(),
        "loom-otter-v1".into(),
        "loom-output-v1".into(),
        resident_tag(&AgentKind::Codex, "project"),
    ];
    cfg.node_token.clear();
    cfg
}

fn task(cfg: &NodeAgentConfig, id: &str, payload: Value) -> TaskRecord {
    serde_json::from_value(json!({
        "task_id":id,"created_at_ms":7,"updated_at_ms":7,"state":"dispatched",
        "assigned_node_id":cfg.node_id,"granted_leases":[],
        "sync_plan":{"strategy":"local_closed_loop","workspace_path":cfg.profile.workspaces[0].root_path},
        "req":{"title":"local","project_id":"project","pinned_node_id":cfg.node_id,
            "requires_approval":true,"max_retries":0,"payload":payload}
    })).unwrap()
}

fn ack(relay: &Relay, id: &str, idx: usize, ok: bool) {
    let line = format!(
        "{}\n",
        json!({"type":"otter_output_ack","task":id,"idx":idx,"ok":ok})
    );
    let Some(Incoming::OutputAck(ack)) = read_line(&mut line.as_bytes(), &mut Vec::new()).unwrap()
    else {
        panic!("expected private receipt")
    };
    relay.ack(ack);
}

#[test]
fn acknowledgements_are_private_and_strict() {
    let good = json!({"type":"otter_output_ack","task":"test","idx":0,"ok":true});
    assert!(serde_json::from_value::<HubToNodeFrame>(good.clone()).is_err());
    for (key, value) in [
        ("ok", json!(1)),
        ("idx", json!(-1)),
        ("task", json!("..")),
        ("token", json!("secret")),
    ] {
        let mut bad = good.clone();
        bad[key] = value;
        assert!(read_line(&mut format!("{bad}\n").as_bytes(), &mut Vec::new()).is_err());
    }
}

#[tokio::test]
async fn only_private_herdr_dispatch_accepts_no_grant_and_rejects_injected_authority() {
    let (_stop, relay, _pipe) = fixture();
    let cfg = Arc::new(config(PathBuf::from(env!("CARGO_MANIFEST_DIR"))));
    for (private, delegated, inject, expected) in [
        (false, None, false, "outside approved Loom scope"),
        (false, Some("grant"), false, "Herdr is not enabled"),
        (true, None, false, "Herdr is not enabled"),
        (true, Some("grant"), false, "outside approved Loom scope"),
        (true, None, true, "invalid Otter authority"),
    ] {
        let mut payload = json!({"kind":"agent_dispatch","agent":"codex","prompt":"review",
            "session_mode":"herdr_interactive","extra_args":[]});
        if inject {
            payload["inject_mcp_url"] = json!("https://untrusted.invalid/mcp");
        }
        let (out, mut wire) = outbound::channel();
        let jobs = Arc::new(dispatch::Jobs::new(
            cfg.clone(),
            out,
            Arc::new(AtomicU32::new(0)),
            None,
            private.then(|| relay.clone()),
        ));
        let mut running = tokio::task::JoinSet::new();
        jobs.start(
            &mut running,
            task(&cfg, "review", payload),
            delegated.map(String::from),
        );
        running.join_next().await.unwrap().unwrap();
        let _running = wire.try_recv().unwrap();
        let NodeToHubFrame::TaskStateUpdate {
            state: TaskState::Failed,
            summary: Some(reason),
            ..
        } = wire.try_recv().unwrap().1
        else {
            panic!("expected scope or disabled adapter failure")
        };
        assert!(reason.contains(expected), "{reason}");
    }
}

#[tokio::test]
async fn output_confirms_each_part_and_never_replays_or_falls_back() {
    let (_stop, relay, mut pipe) = fixture();
    let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
        "orch-output-{}-{}",
        std::process::id(),
        now_ms()
    ));
    std::fs::create_dir(&root).unwrap();
    let cfg = config(root.clone());
    let hash = "0dfe8dfb4ca4e7a04a87e5cacd16f675a3a03ea011dcd754bcd9106e609e00b0";
    let size = 384 * 1024 + 1;
    for id in ["rejected", "lost", "accepted"] {
        let mut task = task(
            &cfg,
            id,
            json!({"kind":"build_test","command":"cc","args":["x.c","-o",id],"env":{}}),
        );
        task.req.required_tags.push("loom-output-v1".into());
        relay.authorize(&cfg, &task).unwrap();
        let output = Output::prepare(&task, &root).unwrap().unwrap();
        std::fs::write(root.join(id), vec![b'a'; size]).unwrap();
        let upload = relay.upload(output, &task, &cfg.node_id);
        tokio::pin!(upload);
        for idx in 0..2 {
            let (bytes, sent) = tokio::select! {
                result = &mut upload => panic!("premature completion: {result:?}"),
                message = pipe.recv() => message.unwrap(),
            };
            let frame: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(frame.as_object().unwrap().len(), 8);
            assert_eq!(frame["type"], "otter_output");
            assert_eq!(frame["task"], id);
            assert_eq!(frame["node_id"], cfg.node_id);
            assert_eq!(frame["created"], 7);
            assert_eq!(frame["hash"], hash);
            assert_eq!(frame["size"], size);
            assert_eq!(frame["idx"], idx);
            assert_eq!(
                frame["data"].as_str().unwrap().len(),
                if idx == 0 { 524288 } else { 4 }
            );
            sent.send(Ok(())).unwrap();
            ack(&relay, "other", idx, true);
            ack(&relay, id, idx + 1, true);
            assert!(futures_util::poll!(&mut upload).is_pending());
            assert!(pipe.try_recv().is_err());
            if id == "lost" {
                assert!(tokio::time::timeout(Duration::from_millis(5), &mut upload)
                    .await
                    .is_err());
                break;
            }
            ack(&relay, id, idx, id == "accepted");
            ack(&relay, id, idx, id != "accepted");
            if id == "rejected" {
                assert!(upload.await.is_err());
                break;
            }
            if idx == 1 {
                assert_eq!(upload.await.unwrap(), hash);
                break;
            }
        }
        assert!(relay.authorize(&cfg, &task).is_err());
        assert!(pipe.try_recv().is_err());
        std::fs::remove_file(root.join(id)).unwrap();
    }
    std::fs::remove_dir(root).unwrap();
}
