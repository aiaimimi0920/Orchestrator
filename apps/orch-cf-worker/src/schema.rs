use worker::State;

pub(super) fn initialize(state: &State) {
    let sql = state.storage().sql();
    for &ddl in orch_engine::sql_core::CORE_SCHEMA.iter().chain(&[
        "CREATE TABLE IF NOT EXISTS node_sessions (node_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)",
        orch_engine::submission::SCHEMA,
        orch_engine::submission::VIEW,
        orch_engine::submission::TRIGGER,
        orch_engine::workflow_submission::SCHEMA,
        orch_engine::workflow_submission::VIEW,
        orch_engine::workflow_submission::TRIGGER,
        orch_engine::workflow_submission::CHECK_VIEW,
        "CREATE TABLE IF NOT EXISTS orch_loom_registry (
            loom_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            binding_version INTEGER NOT NULL,
            enrollment_generation INTEGER NOT NULL,
            last_enrolled_at INTEGER NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS orch_loom_catalog (
            loom_id TEXT PRIMARY KEY,
            catalog_revision INTEGER NOT NULL,
            published_at_ms INTEGER NOT NULL,
            catalog_json TEXT NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS orch_loom_catalog_access (
            loom_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS orch_loom_receipt (
            loom_id TEXT PRIMARY KEY,
            binding_version INTEGER NOT NULL,
            generation INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            digest TEXT NOT NULL
        )",
    ]) {
        sql.exec(ddl, None).expect("initialize hub SQLite schema");
    }
}
