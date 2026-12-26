//! Canonical SQLite DDL and CRUD statements shared by `orch-daemon` and `orch-cf-worker`.

pub const CORE_SCHEMA: &[&str] = &[
    crate::builds::RESOURCES,
    crate::builds::JOBS,
    crate::builds::ACTIVE_INDEX,
    crate::inbox::REVIEW_SCHEMA,
    crate::mcp_clients::SCHEMA,
    "CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_pairing_exp ON pairing_codes(expires_at_ms)",
    "CREATE TABLE IF NOT EXISTS nodes (
        node_id TEXT PRIMARY KEY,
        online INTEGER NOT NULL DEFAULT 0,
        token_sha256 TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_nodes_online ON nodes(online)",
    "CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        assigned_node_id TEXT,
        workflow_id TEXT,
        record_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
    )",
    crate::task_queries::FIFO_INDEX,
    crate::task_queries::STATE_UPDATED_INDEX,
    crate::task_queries::STATE_CREATED_INDEX,
    crate::task_queries::WORKFLOW_INDEX,
    crate::task_queries::UNROUTED_INDEX,
    crate::task_queries::PARENT_INDEX,
    crate::task_queries::CANCEL_VIEW,
    crate::task_queries::CANCEL_TRIGGER,
    "CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at_ms DESC)",
    "CREATE TABLE IF NOT EXISTS task_deps (
        upstream_task_id TEXT NOT NULL,
        downstream_task_id TEXT NOT NULL,
        PRIMARY KEY (upstream_task_id, downstream_task_id)
    )",
    "CREATE INDEX IF NOT EXISTS idx_task_deps_up ON task_deps(upstream_task_id)",
    crate::task_queries::DEPENDENT_INDEX,
    crate::task_queries::DAG_REPAIR_VIEW,
    "CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        stream TEXT NOT NULL,
        message TEXT NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_task_events_tid ON task_events(task_id, seq)",
    "CREATE TABLE IF NOT EXISTS accounts (
        account_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        priority INTEGER NOT NULL,
        encrypted_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_accounts_prov ON accounts(provider, priority DESC)",
    "CREATE TABLE IF NOT EXISTS lease_audit (
        lease_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        task_id TEXT,
        scopes_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_lease_audit_created ON lease_audit(created_at_ms)",
    crate::account_change::VIEW,
    crate::account_change::TRIGGER,
    "CREATE TABLE IF NOT EXISTS workspace_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        require_send_approval INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
    )",
];

pub const GET_WORKSPACE_SETTINGS: &str =
    "SELECT require_send_approval FROM workspace_settings WHERE id = 1";
pub const UPSERT_WORKSPACE_SETTINGS: &str =
    "INSERT INTO workspace_settings (id, require_send_approval, updated_at_ms)
     VALUES (1, ?1, ?2)
     ON CONFLICT(id) DO UPDATE SET
       require_send_approval = excluded.require_send_approval,
       updated_at_ms = excluded.updated_at_ms";
pub const INSERT_PAIRING_CODE: &str =
    "INSERT INTO pairing_codes (code, label, expires_at_ms) VALUES (?1, ?2, ?3)";
pub const CONSUME_PAIRING_CODE: &str =
    "DELETE FROM pairing_codes WHERE code = ?1 RETURNING expires_at_ms";
pub const UPSERT_NODE: &str =
    "INSERT INTO nodes (node_id, online, token_sha256, profile_json, updated_at_ms)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(node_id) DO UPDATE SET
       online = excluded.online,
       token_sha256 = excluded.token_sha256,
       profile_json = excluded.profile_json,
       updated_at_ms = excluded.updated_at_ms";
pub const GET_TASK: &str = "SELECT record_json AS json_col FROM tasks WHERE task_id = ?1";
pub const GET_TASK_STATE: &str = "SELECT state AS json_col FROM tasks WHERE task_id = ?1";
pub const UPSERT_TASK: &str =
    "INSERT INTO tasks (task_id, state, assigned_node_id, workflow_id, record_json, created_at_ms, updated_at_ms)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(task_id) DO UPDATE SET
       state = excluded.state,
       assigned_node_id = excluded.assigned_node_id,
       workflow_id = excluded.workflow_id,
       record_json = excluded.record_json,
       updated_at_ms = excluded.updated_at_ms";
pub const INSERT_TASK_DEP: &str =
    "INSERT OR IGNORE INTO task_deps (upstream_task_id, downstream_task_id) VALUES (?1, ?2)";
pub const BLOCKED_DEPENDENTS: &str = "SELECT t.record_json AS json_col
     FROM task_deps d
     JOIN tasks t ON t.task_id = d.downstream_task_id
     WHERE d.upstream_task_id = ?1 AND t.state = 'blocked_by_dependencies'";
pub const RECENT_TASKS: &str =
    "SELECT record_json AS json_col FROM tasks ORDER BY created_at_ms DESC LIMIT ?1";
pub const GET_ACCOUNT: &str =
    "SELECT encrypted_json AS json_col FROM accounts WHERE account_id = ?1";
pub const LIST_ACCOUNTS_PROVIDER: &str =
    "SELECT encrypted_json AS json_col FROM accounts WHERE provider = ?1 ORDER BY priority DESC, account_id ASC";
pub const LIST_ACCOUNTS_ALL: &str =
    "SELECT encrypted_json AS json_col FROM accounts ORDER BY priority DESC, account_id ASC";
