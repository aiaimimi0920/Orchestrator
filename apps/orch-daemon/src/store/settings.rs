use super::*;
use orch_engine::sql_core;

impl SqliteHubStorage {
    pub(super) fn get_workspace_settings_impl(
        &self,
    ) -> std::result::Result<WorkspaceSettings, String> {
        let conn = self.pick_reader();
        let mut stmt = conn
            .prepare_cached(sql_core::GET_WORKSPACE_SETTINGS)
            .map_err(|e| e.to_string())?;
        let flag = stmt
            .query_row([], |row| row.get::<_, i64>(0))
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(WorkspaceSettings {
            require_send_approval: flag.is_some_and(|v| v != 0),
        })
    }

    pub(super) fn set_workspace_settings_impl(
        &self,
        settings: &WorkspaceSettings,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        let conn = self.writer.lock().expect("sqlite writer lock");
        let mut stmt = conn
            .prepare_cached(sql_core::UPSERT_WORKSPACE_SETTINGS)
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            i64::from(settings.require_send_approval),
            updated_at_ms as i64
        ])
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}
