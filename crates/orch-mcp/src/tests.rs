use super::*;

struct DummyBackend;

#[test]
fn malformed_envelopes_cannot_execute_tools_and_resources_match_permissions() {
    let call = |version: &str, id: Value, method: &str, params: Value| {
        handle_mcp_request(
            &DummyBackend,
            &[McpScope::TasksWrite],
            JsonRpcRequest {
                jsonrpc: version.into(),
                id: Some(id),
                method: method.into(),
                params,
            },
        )
        .unwrap()
    };
    for (version, id) in [("1.0", json!(1)), ("2.0", json!({})), ("2.0", json!(true))] {
        let result = call(
            version,
            id,
            "tools/call",
            json!({"name":"tasks_cancel","arguments":{"task_id":"t"}}),
        );
        assert_eq!(result.error.unwrap().code, -32600);
    }
    let list = call("2.0", json!("resources"), "resources/list", json!({}))
        .result
        .unwrap();
    assert_eq!(list["resources"].as_array().unwrap().len(), 1);
    assert_eq!(list["resources"][0]["uri"], "orch://templates/roles");
}
impl McpBackend for DummyBackend {
    fn list_nodes(&self) -> Result<Vec<NodeProfile>, String> {
        Ok(vec![])
    }
    fn list_tasks(&self, _limit: usize) -> Result<Vec<TaskRecord>, String> {
        Ok(vec![])
    }
    fn get_task(&self, _task_id: &str) -> Result<Option<TaskRecord>, String> {
        Ok(None)
    }
    fn get_task_events(&self, _task_id: &str, _after_seq: u64) -> Result<Vec<TaskEvent>, String> {
        Ok(vec![])
    }
    fn dispatch_task(&self, _req: SubmitTaskRequest) -> Result<TaskRecord, String> {
        Err("no nodes".into())
    }
    fn submit_workflow_dag(
        &self,
        _req: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String> {
        Err("no nodes".into())
    }
    fn approve_task(&self, _task_id: &str, req: ApproveTaskRequest) -> Result<TaskRecord, String> {
        Err(format!("received approved={}", req.approved))
    }
    fn cancel_task(&self, _task_id: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn list_accounts(&self) -> Result<Vec<AccountSummary>, String> {
        Ok(vec![])
    }
    fn acquire_lease(&self, _req: AcquireLeaseRequest) -> Result<ShortLivedLeaseGrant, String> {
        Err("empty pool".into())
    }
    fn report_account_cooldown(
        &self,
        _req: ReportAccountCooldownRequest,
    ) -> Result<AccountSummary, String> {
        Err("not found".into())
    }
}

#[test]
fn invalid_numeric_arguments_do_not_default_or_wrap() {
    let call =
        |tool, args| dispatch_tool_call(&DummyBackend, &[McpScope::Admin], json!(1), tool, args);
    for invalid in [json!(-1), json!(false), json!("5"), Value::Null, json!(1.5)] {
        assert_eq!(
            call("tasks_status", json!({"task_id":"t","limit":invalid}))
                .error
                .unwrap()
                .code,
            -32602
        );
        assert_eq!(
            call("tasks_status", json!({"task_id":"t","after_seq":invalid}))
                .error
                .unwrap()
                .code,
            -32602
        );
        assert_eq!(
            call(
                "tasks_terminal_read",
                json!({"task_id":"t","lines":invalid})
            )
            .error
            .unwrap()
            .code,
            -32602
        );
    }
    assert_eq!(
        call(
            "tasks_terminal_read",
            json!({"task_id":"t","lines":4294967296u64})
        )
        .error
        .unwrap()
        .code,
        -32602
    );
    assert_eq!(
        call("tasks_status", json!({"task_id":"t","after_seq":u64::MAX}))
            .error
            .unwrap()
            .code,
        -32004
    );
    for bad in [0, 65, u64::MAX] {
        assert_eq!(
            call("tasks_status", json!({"task_id":"t","limit":bad}))
                .error
                .unwrap()
                .code,
            -32602
        );
    }
    assert_eq!(call("tasks_list", json!([])).error.unwrap().code, -32602);
}

#[test]
fn approval_requires_an_explicit_boolean_even_with_scope() {
    let call = |args| {
        dispatch_tool_call(
            &DummyBackend,
            &[McpScope::TasksApprove],
            json!(1),
            "tasks_approve",
            args,
        )
    };
    for args in [
        json!({"task_id":"t"}),
        json!({"task_id":"t","approved":"false"}),
        json!({"task_id":"t","approved":null}),
    ] {
        assert_eq!(call(args).error.unwrap().code, -32602);
    }
    for decision in [true, false] {
        let result = call(json!({"task_id":"t","approved":decision}))
            .result
            .unwrap();
        assert_eq!(
            result["content"][0]["text"],
            format!("received approved={decision}")
        );
    }
}

#[test]
fn mcp_enforces_scopes_and_supports_prompts() {
    let backend = DummyBackend;
    let init_resp = handle_mcp_request(
        &backend,
        &[McpScope::NodesRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(1)),
            method: "tools/list".into(),
            params: json!({ "category": "nodes" }),
        },
    )
    .unwrap();
    let tools = init_resp.result.unwrap()["tools"].as_array().unwrap().len();
    assert_eq!(tools, 1);

    let prompts_resp = handle_mcp_request(
        &backend,
        &[McpScope::NodesRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(2)),
            method: "prompts/list".into(),
            params: json!({}),
        },
    )
    .unwrap();
    assert_eq!(
        prompts_resp.result.unwrap()["prompts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let denied = handle_mcp_request(
        &backend,
        &[McpScope::NodesRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(3)),
            method: "tools/call".into(),
            params: json!({ "name": "tasks_approve", "arguments": { "task_id": "t1", "approved": true } }),
        },
    )
    .unwrap();
    assert_eq!(denied.error.unwrap().code, -32003);
}

struct LoomEnabledBackend(Vec<LoomDomainEntry>);
impl McpBackend for LoomEnabledBackend {
    fn list_nodes(&self) -> Result<Vec<NodeProfile>, String> {
        Ok(vec![])
    }
    fn supports_loom_domains(&self) -> bool {
        true
    }
    fn list_loom_domains(&self) -> Result<Vec<LoomDomainEntry>, String> {
        Ok(self.0.clone())
    }
    fn list_tasks(&self, _limit: usize) -> Result<Vec<TaskRecord>, String> {
        Ok(vec![])
    }
    fn get_task(&self, _task_id: &str) -> Result<Option<TaskRecord>, String> {
        Ok(None)
    }
    fn get_task_events(&self, _task_id: &str, _after_seq: u64) -> Result<Vec<TaskEvent>, String> {
        Ok(vec![])
    }
    fn dispatch_task(&self, _req: SubmitTaskRequest) -> Result<TaskRecord, String> {
        Err("unsupported".into())
    }
    fn submit_workflow_dag(
        &self,
        _req: SubmitWorkflowDagRequest,
    ) -> Result<SubmitWorkflowDagResponse, String> {
        Err("unsupported".into())
    }
    fn approve_task(&self, _task_id: &str, _req: ApproveTaskRequest) -> Result<TaskRecord, String> {
        Err("unsupported".into())
    }
    fn cancel_task(&self, _task_id: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn list_accounts(&self) -> Result<Vec<AccountSummary>, String> {
        Ok(vec![])
    }
    fn acquire_lease(&self, _req: AcquireLeaseRequest) -> Result<ShortLivedLeaseGrant, String> {
        Err("unsupported".into())
    }
    fn report_account_cooldown(
        &self,
        _req: ReportAccountCooldownRequest,
    ) -> Result<AccountSummary, String> {
        Err("unsupported".into())
    }
}

#[test]
fn loom_domains_are_read_only_and_scoped_by_nodes_read_only_when_enabled() {
    let loom_id = format!("loom-{}", "a".repeat(64));
    let backend = LoomEnabledBackend(vec![LoomDomainEntry {
        loom_id: loom_id.clone(),
        label: "Home Loom".into(),
        binding_version: 1,
        enrollment_generation: 2,
        last_enrolled_at: 1_764_300_000_000,
        state: orch_protocol::LoomRegistrationState::Registered,
        uplink_connected: false,
        online: None,
        can_execute: false,
        catalog_state: orch_protocol::LoomCatalogState::Unavailable,
        catalog_revision: None,
        published_at_ms: None,
        hosts: vec![],
    }]);
    // Progressive category "nodes" remains solely nodes_list.
    let nodes_cat = handle_mcp_request(
        &backend,
        &[McpScope::NodesRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(1)),
            method: "tools/list".into(),
            params: json!({ "category": "nodes" }),
        },
    )
    .unwrap();
    assert_eq!(
        nodes_cat.result.unwrap()["tools"].as_array().unwrap().len(),
        1
    );

    let looms_cat = handle_mcp_request(
        &backend,
        &[McpScope::NodesRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(2)),
            method: "tools/list".into(),
            params: json!({ "category": "looms" }),
        },
    )
    .unwrap();
    assert_eq!(looms_cat.result.unwrap()["tools"][0]["name"], "looms_list");
    for (scope, visible) in [(McpScope::TasksRead, false), (McpScope::NodesRead, true)] {
        let listed = handle_mcp_request(
            &backend,
            &[scope],
            JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: Some(json!(5)),
                method: "resources/list".into(),
                params: json!({}),
            },
        )
        .unwrap();
        assert_eq!(
            listed.result.unwrap()["resources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["uri"] == "orch://topology/looms"),
            visible
        );
    }

    let denied = handle_mcp_request(
        &backend,
        &[McpScope::TasksRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(3)),
            method: "resources/read".into(),
            params: json!({ "uri": "orch://topology/looms" }),
        },
    )
    .unwrap();
    assert_eq!(denied.error.unwrap().code, -32003);

    let allowed = handle_mcp_request(
        &backend,
        &[McpScope::NodesRead],
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: Some(json!(4)),
            method: "resources/read".into(),
            params: json!({ "uri": "orch://topology/looms" }),
        },
    )
    .unwrap();
    let text = allowed.result.unwrap()["contents"][0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(text.contains(&loom_id));
    assert!(text.contains("\"canExecute\": false"));
}

#[test]
fn turn_action_enforces_read_plus_action_scopes_and_lease_guard() {
    struct TurnBackend {
        leased: bool,
    }
    impl McpBackend for TurnBackend {
        fn list_nodes(&self) -> Result<Vec<NodeProfile>, String> {
            Ok(vec![])
        }
        fn list_tasks(&self, _limit: usize) -> Result<Vec<TaskRecord>, String> {
            Ok(vec![])
        }
        fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>, String> {
            let mut leases = Vec::new();
            if self.leased {
                leases.push(orch_protocol::ResourceLeaseRequirement {
                    provider: orch_protocol::AccountProvider::Google,
                    scopes: vec!["drive.readonly".into()],
                    preferred_account_label: None,
                });
            }
            Ok(Some(TaskRecord {
                task_id: task_id.into(),
                workflow_id: None,
                req: SubmitTaskRequest {
                    title: "agent".into(),
                    target_kind: Default::default(),
                    project_id: None,
                    pinned_node_id: None,
                    affinity: orch_protocol::AffinityMode::AnyCapable,
                    required_os: None,
                    required_tags: vec![],
                    payload: orch_protocol::TaskPayload::AgentDispatch {
                        agent: orch_protocol::AgentKind::Codex,
                        prompt: "hi".into(),
                        extra_args: vec![],
                        inject_mcp_url: None,
                        session_mode: Default::default(),
                        role_template: None,
                    },
                    resource_leases: leases,
                    depends_on: vec![],
                    parent_task_id: None,
                    requires_approval: false,
                    max_retries: 0,
                    retry_on_disconnect: false,
                    timeout_secs: None,
                },
                state: orch_protocol::TaskState::AwaitingInput,
                assigned_node_id: Some("node-a".into()),
                sync_plan: None,
                score_breakdown: None,
                granted_leases: vec![],
                retry_count: 0,
                session: None,
                created_at_ms: 1000,
                updated_at_ms: 1000,
                exit_code: None,
                summary: None,
            }))
        }
        fn get_task_events(
            &self,
            _task_id: &str,
            _after_seq: u64,
        ) -> Result<Vec<TaskEvent>, String> {
            Ok(vec![])
        }
        fn dispatch_task(&self, _req: SubmitTaskRequest) -> Result<TaskRecord, String> {
            Err("unused".into())
        }
        fn submit_workflow_dag(
            &self,
            _req: SubmitWorkflowDagRequest,
        ) -> Result<SubmitWorkflowDagResponse, String> {
            Err("unused".into())
        }
        fn approve_task(
            &self,
            _task_id: &str,
            _req: ApproveTaskRequest,
        ) -> Result<TaskRecord, String> {
            Err("unused".into())
        }
        fn apply_turn_action(
            &self,
            _task_id: &str,
            req: TurnActionRequest,
        ) -> Result<TurnReceipt, String> {
            Ok(TurnReceipt {
                action: "ok".into(),
                target: req.expected,
                reviewed: Some(true),
            })
        }
        fn cancel_task(&self, _task_id: &str) -> Result<bool, String> {
            Ok(false)
        }
        fn list_accounts(&self) -> Result<Vec<AccountSummary>, String> {
            Ok(vec![])
        }
        fn acquire_lease(&self, _req: AcquireLeaseRequest) -> Result<ShortLivedLeaseGrant, String> {
            Err("unused".into())
        }
        fn report_account_cooldown(
            &self,
            _req: ReportAccountCooldownRequest,
        ) -> Result<AccountSummary, String> {
            Err("unused".into())
        }
    }

    let expected = json!({
        "task_id": "task_1",
        "created_at_ms": 1000,
        "state": "awaiting_input",
        "attempt": { "turn_count": 0, "retry_count": 0 },
        "assigned_node_id": "node-a",
        "session_id": null,
        "pending_question": null
    });

    // Visibility requires TasksRead plus at least one mutating task scope.
    assert!(
        !build_tool_catalog("tasks", &[McpScope::TasksRead], false, false)
            .iter()
            .any(|t| t["name"] == "tasks_turn_action")
    );
    assert!(
        !build_tool_catalog("tasks", &[McpScope::TasksWrite], false, false)
            .iter()
            .any(|t| t["name"] == "tasks_turn_action")
    );
    assert!(build_tool_catalog(
        "tasks",
        &[McpScope::TasksRead, McpScope::TasksApprove],
        false,
        false
    )
    .iter()
    .any(|t| t["name"] == "tasks_turn_action"));

    let backend = TurnBackend { leased: true };
    let call = |scopes: &[McpScope], action: Value| {
        dispatch_tool_call(
            &backend,
            scopes,
            json!(1),
            "tasks_turn_action",
            json!({ "task_id": "task_1", "expected": expected, "action": action }),
        )
    };

    // Write-only token cannot probe TurnTarget without TasksRead.
    assert_eq!(
        call(&[McpScope::TasksWrite], json!({ "kind": "cancel" }))
            .error
            .unwrap()
            .code,
        -32003
    );
    // TasksRead + TasksWrite cannot approve without TasksApprove.
    assert_eq!(
        call(
            &[McpScope::TasksRead, McpScope::TasksWrite],
            json!({ "kind": "approve", "approved": true, "reason": null })
        )
        .error
        .unwrap()
        .code,
        -32003
    );
    // Reply on a leased task requires AccountsLease in addition to agent delegation scopes.
    assert_eq!(
        call(
            AGENT_SCOPES,
            json!({ "kind": "reply", "message": "continue" })
        )
        .error
        .unwrap()
        .code,
        -32003
    );
    let mut leased_scopes = AGENT_SCOPES.to_vec();
    leased_scopes.push(McpScope::AccountsLease);
    let ok = call(
        &leased_scopes,
        json!({ "kind": "reply", "message": "continue" }),
    )
    .result
    .unwrap();
    assert_eq!(ok["isError"], false);

    // Invalid task_id fails closed with -32602.
    assert_eq!(
        dispatch_tool_call(
            &backend,
            &[McpScope::Admin],
            json!(1),
            "tasks_turn_action",
            json!({ "task_id": "../bad", "expected": expected, "action": { "kind": "release" } }),
        )
        .error
        .unwrap()
        .code,
        -32602
    );
}
