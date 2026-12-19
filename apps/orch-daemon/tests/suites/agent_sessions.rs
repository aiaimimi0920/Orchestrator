use super::*;

#[tokio::test]
async fn live_multi_turn_agent_spawns_cross_node_child_pauses_in_inbox_pulls_screen_and_resumes() {
    let admin = "e2e_session_admin_token";
    let (addr, _srv) = spawn_daemon_server(
        SocketAddr::from(([127, 0, 0, 1], 0)),
        DaemonConfig {
            edition: RuntimeEdition::Local,
            admin_token: admin.into(),
            master_secret: "e2e-session-master-secret-2026".into(),
            db_path: ":memory:".into(),
        },
    )
    .await
    .expect("spawn daemon");
    let hub = format!("http://{addr}");
    let http = reqwest::Client::new();
    let tmp = std::env::temp_dir().join(format!("orch_e2e_sessions_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();

    let mut handles = Vec::new();
    for (nid, with_agent) in [("lead-pc", true), ("helper-pc", false)] {
        let code: CreatePairingCodeResponse = http
            .post(format!("{hub}/v1/pairing/codes"))
            .bearer_auth(admin)
            .json(&CreatePairingCodeRequest {
                label: nid.into(),
                ttl_secs: 300,
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let mut profile =
            make_profile(nid, OsFamily::Windows, "lan-e2e", "127.0.0.1", None, vec![]);
        if with_agent {
            profile.agents.push(AgentKind::CustomCli);
        }
        let paired = pair_node_with_hub(&hub, &code.pairing_code, profile.clone())
            .await
            .unwrap();
        let cfg = Arc::new(NodeAgentConfig {
            hub_http_url: hub.clone(),
            node_id: paired.node_id,
            node_token: paired.node_token,
            profile,
            scratch_dir: tmp.join(nid),
            generic_apps: vec![],
        });
        handles.push(tokio::spawn(async move {
            let _ = run_node_session_once(cfg).await;
        }));
    }

    // Wait for both nodes online
    for _ in 0..50 {
        let nodes: Vec<NodeProfile> = http
            .get(format!("{hub}/v1/nodes"))
            .bearer_auth(admin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if nodes.iter().filter(|n| n.online).count() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // A first attempt may leave a draft even when the process exits nonzero.
    // On the only eligible node the retry must safely reclaim that same draft.
    let retried: TaskRecord = http
        .post(format!("{hub}/v1/tasks"))
        .bearer_auth(admin)
        .json(&json!({
            "title":"Retry without losing edits","pinned_node_id":"lead-pc","max_retries":1,
            "payload":{"kind":"agent_dispatch","agent":"custom_cli","prompt":"draft",
                "extra_args":["node","-e",r#"
                    const fs = require('node:fs');
                    const {ORCH_TASK_ID:id,ORCH_TURN_COUNT:turn,ORCH_RETRY_COUNT:retry}=process.env;
                    if (!id || turn!=='0') process.exit(17);
                    if (!fs.existsSync('draft')) {
                      if (retry!=='0') process.exit(18);
                      fs.writeFileSync('draft',id); process.exit(19);
                    }
                    if (retry!=='1' || fs.readFileSync('draft','utf8') !== id) process.exit(20);
                    console.log('[ORCH_SESSION_ID] retry_ok');
                "#]}
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let cur: TaskRecord = http
                .get(format!("{hub}/v1/tasks/{}", retried.task_id))
                .bearer_auth(admin)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if cur.state.is_terminal() {
                break cur;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(result.retry_count, 1);
    assert_eq!(result.state, TaskState::Succeeded, "{:?}", result.summary);
    assert_eq!(
        result.session.unwrap().session_id.as_deref(),
        Some("retry_ok")
    );

    // Inline Node.js custom agent script handling both Turn 0 and Turn 1!
    let agent_js = r#"
      const fs = require('node:fs');
      const prompt = process.argv.at(-1);
      const resumeSid = process.env.ORCH_RESUME_SESSION_ID || '';
      (async () => {
        if (!resumeSid) {
          fs.writeFileSync('turn0.txt', 'preserved-across-turns');
          console.log('SCREEN_BANNER_TURN_0');
          const res = await fetch(process.env.ORCH_MCP_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + process.env.ORCH_MCP_TOKEN
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'tasks_dispatch',
                arguments: {
                  title: 'Cross-node helper check',
                  pinned_node_id: 'helper-pc',
                  parent_task_id: process.env.ORCH_PARENT_TASK_ID,
                  payload: { kind: 'build_test', command: 'node', args: ['-e', 'console.log("helper-ok")'], env: {} }
                }
              }
            })
          });
          if (!res.ok) process.exit(2);
          const call = async (name, args) => {
            const response = await fetch(process.env.ORCH_MCP_URL, {
              method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer '+process.env.ORCH_MCP_TOKEN},
              body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
                params:{name,arguments:{task_id:process.env.ORCH_TASK_ID,...args}}})
            });
            if (!response.ok) process.exit(6);
            return (await response.json()).result;
          };
          const ask = await call('tasks_request_input',{question:'Proceed with deployment?'});
          if (ask.isError || JSON.parse(ask.content[0].text).state !== 'running') process.exit(7);
          // This process cannot have exited yet. The Hub must not enqueue a new turn.
          const early = await call('tasks_reply',{message:'too soon'});
          if (early.isError !== true) process.exit(8);
          console.log('[ORCH_SESSION_ID] sess_live_e2e_77');
        } else {
          if (resumeSid !== 'sess_live_e2e_77') process.exit(3);
          if (fs.readFileSync('turn0.txt', 'utf8') !== 'preserved-across-turns') process.exit(4);
          if (!prompt.includes('Ship it')) process.exit(5);
          console.log('TURN_1_COMPLETE');
        }
      })();
    "#;

    let parent: TaskRecord = http
        .post(format!("{hub}/v1/tasks"))
        .bearer_auth(admin)
        .json(&json!({
            "title": "Interactive Lead Task",
            "pinned_node_id": "lead-pc",
            "payload": {
                "kind": "agent_dispatch",
                "agent": "custom_cli",
                "prompt": "Start turn 0",
                "extra_args": ["node", "-e", agent_js]
            }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();

    // Wait for parent to enter AwaitingInput
    let mut paused = None;
    for _ in 0..80 {
        let cur: TaskRecord = http
            .get(format!("{hub}/v1/tasks/{}", parent.task_id))
            .bearer_auth(admin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if cur.state == TaskState::AwaitingInput {
            paused = Some(cur);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let paused = paused.expect("parent task should pause in AwaitingInput");
    assert_eq!(
        paused.session.as_ref().unwrap().session_id.as_deref(),
        Some("sess_live_e2e_77")
    );
    assert_eq!(
        paused.session.as_ref().unwrap().pending_question.as_deref(),
        Some("Proceed with deployment?")
    );

    // Verify Inbox surfaces awaiting_input at the top
    let inbox: serde_json::Value = http
        .get(format!("{hub}/v1/task-inbox?view=attention"))
        .bearer_auth(admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(inbox["tasks"][0]["id"], parent.task_id);
    assert_eq!(inbox["tasks"][0]["state"], "awaiting_input");

    // Verify cross-node child task succeeded on helper-pc
    let mut child_ok = false;
    for _ in 0..60 {
        let children: Vec<ChildTaskSummary> = http
            .get(format!("{hub}/v1/tasks/{}/children", parent.task_id))
            .bearer_auth(admin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if children.len() == 1 && children[0].state == TaskState::Succeeded {
            assert_eq!(children[0].assigned_node_id.as_deref(), Some("helper-pc"));
            child_ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(child_ok, "delegated child task must succeed on helper-pc");

    // Pull on-demand terminal snapshot from lead-pc
    let with_screen: TaskRecord = http
        .post(format!("{hub}/v1/tasks/{}/terminal", parent.task_id))
        .bearer_auth(admin)
        .json(&json!({ "lines": 50 }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        with_screen
            .session
            .as_ref()
            .and_then(|s| s.last_screen.as_deref())
            .unwrap_or("")
            .contains("SCREEN_BANNER_TURN_0"),
        "on-demand terminal snapshot must return buffered worker output"
    );

    // Two tabs saw the same question before the terminal capture. A screen
    // refresh must not invalidate either target, but exactly one reply wins.
    let url = format!("{hub}/v1/tasks/{}/turn-action", parent.task_id);
    let target = TurnTarget::from(&paused);
    let reply = || {
        http.post(&url)
            .bearer_auth(admin)
            .json(&TurnActionRequest {
                expected: target.clone(),
                action: TurnAction::Reply {
                    message: "Ship it now".into(),
                },
            })
            .send()
    };
    let (first, second) = tokio::join!(reply(), reply());
    let mut responses = [first.unwrap(), second.unwrap()];
    responses.sort_by_key(|r| r.status().as_u16());
    let [ok, stale] = responses;
    assert_eq!(stale.status(), 409);
    assert_eq!(ok.status(), 200);
    let receipt: serde_json::Value = ok.json().await.unwrap();
    assert_eq!(receipt["action"], "reply");
    assert_eq!(receipt["target"]["attempt"]["turn_count"], 1);
    assert!(receipt.get("granted_leases").is_none());

    let mut finished = None;
    for _ in 0..80 {
        let cur: TaskRecord = http
            .get(format!("{hub}/v1/tasks/{}", parent.task_id))
            .bearer_auth(admin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if cur.state.is_terminal() {
            finished = Some(cur);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let finished = finished.expect("resumed turn 1 should complete");
    assert_eq!(
        finished.state,
        TaskState::Succeeded,
        "summary: {:?}",
        finished.summary
    );
    assert_eq!(finished.session.as_ref().unwrap().turn_count, 1);
    // A finished agent is also replyable. Replaying the old answer now
    // would otherwise silently create a third turn.
    assert_eq!(reply().await.unwrap().status(), 409);

    for h in handles {
        h.abort();
    }
    let _ = std::fs::remove_dir_all(&tmp);
}
