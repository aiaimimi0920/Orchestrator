use super::*;
use orch_engine::inbox::Query;

#[test]
fn inbox_search_and_disposition_are_independent_of_recent_limit_and_task_outcome() {
    let db = SqliteHubStorage::open(
        ":memory:",
        HealthMetrics::default(),
        broadcast::channel(2).0,
    )
    .unwrap();
    db.writer.lock().unwrap().execute_batch("
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<234)
        INSERT INTO tasks(task_id,state,record_json,created_at_ms,updated_at_ms)
        SELECT printf('task_%03d',n), CASE n WHEN 1 THEN 'awaiting_approval' WHEN 2 THEN 'failed' ELSE 'succeeded' END,
        json_object('req',json_object('title','检查 '||n,'project_id','ALPHA'),
                    'granted_leases',json_array('not-for-list')),n,n FROM ids;").unwrap();
    let query = |view, q, offset| {
        let q = Query {
            view: String::from(view),
            q: String::from(q),
            offset,
        };
        db.inbox(q.sql().unwrap(), &q).unwrap()
    };
    assert_eq!(
        query("attention", "", 0)["tasks"].as_array().unwrap().len(),
        2
    );
    assert_eq!(query("approval", "alpha", 0)["tasks"][0]["id"], "task_001");
    assert_eq!(query("all", "", 30)["tasks"][0]["id"], "task_204");
    assert_eq!(query("all", "", 0)["more"], true);
    db.writer
        .lock()
        .unwrap()
        .execute_batch(
            "UPDATE tasks SET record_json=json_set(record_json,'$.req.payload.kind','build_test',
         '$.req.pinned_node_id','desk','$.exit_code',1) WHERE task_id='task_002'",
        )
        .unwrap();
    let builds = query("compute", "alpha", 0);
    assert_eq!(builds["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(builds["tasks"][0]["pinned"], "desk");
    assert_eq!(builds["tasks"][0]["created"], 2);
    assert_eq!(builds["tasks"][0]["exit_code"], 1);
    assert!(!builds.to_string().contains("not-for-list"));
    assert_eq!(query("all", "%' OR 1=1", 0)["tasks"], serde_json::json!([]));
    assert_eq!(db.failure_review("task_001", Some(true)).unwrap(), None);
    assert_eq!(
        db.failure_review("task_002", Some(true)).unwrap(),
        Some(true)
    );
    assert_eq!(query("failed", "", 0)["tasks"], serde_json::json!([]));
    let history = query("all", "task_002", 0);
    assert_eq!(history["tasks"][0]["state"], "failed");
    assert_eq!(history["tasks"][0]["reviewed"], 1);
    assert!(!history.to_string().contains("not-for-list"));
    assert_eq!(
        db.failure_review("task_002", Some(false)).unwrap(),
        Some(false)
    );
    assert_eq!(query("failed", "", 0)["tasks"][0]["id"], "task_002");
}

#[test]
fn inbox_ranks_awaiting_input_first_and_queries_child_tasks_in_sqlite() {
    let db = SqliteHubStorage::open(
        ":memory:",
        HealthMetrics::default(),
        broadcast::channel(2).0,
    )
    .unwrap();
    db.writer
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO tasks(task_id,state,assigned_node_id,record_json,created_at_ms,updated_at_ms) VALUES
             ('task_gate','awaiting_approval',NULL,'{\"req\":{\"title\":\"Gate\"}}',100,100),
             ('task_ask','awaiting_input','desk-1','{\"req\":{\"title\":\"Ask\"},\"session\":{\"pending_question\":\"Which DB?\"}}',50,120),
             ('task_child_1','succeeded','laptop-1','{\"req\":{\"title\":\"Subtask A\",\"parent_task_id\":\"task_ask\"}}',130,140);",
        )
        .unwrap();

    let att_q = Query {
        view: "attention".into(),
        q: String::new(),
        offset: 0,
    };
    let att = db.inbox(att_q.sql().unwrap(), &att_q).unwrap();
    assert_eq!(att["tasks"][0]["id"], "task_ask");
    assert_eq!(att["tasks"][0]["question"], "Which DB?");
    assert_eq!(att["tasks"][1]["id"], "task_gate");

    let inp_q = Query {
        view: "input".into(),
        q: String::new(),
        offset: 0,
    };
    let inp = db.inbox(inp_q.sql().unwrap(), &inp_q).unwrap();
    assert_eq!(inp["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(inp["tasks"][0]["id"], "task_ask");

    let children = db.list_child_tasks("task_ask").unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0].task_id, "task_child_1");
    assert_eq!(children[0].title, "Subtask A");
    assert_eq!(children[0].assigned_node_id.as_deref(), Some("laptop-1"));

    // Verify empty-search inbox queries use covering B-tree indexes for inner paging.
    let conn = db.writer.lock().unwrap();
    for view in ["input", "approval", "all"] {
        let sql = Query {
            view: view.into(),
            q: String::new(),
            offset: 0,
        }
        .sql()
        .unwrap();
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let plan_lines: Vec<String> = stmt
            .query_map(params!["", 0u32], |r| r.get::<_, String>(3))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert!(
            plan_lines.iter().any(|l| l.contains("COVERING INDEX")),
            "expected COVERING INDEX for view={view}, got: {plan_lines:?}"
        );
    }
}
