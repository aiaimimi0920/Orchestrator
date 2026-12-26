use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct SettingsRow {
    require_send_approval: i64,
}

impl<'a> DoSqlStorage<'a> {
    pub(super) fn get_workspace_settings_impl(
        &self,
    ) -> std::result::Result<WorkspaceSettings, String> {
        let rows: Vec<SettingsRow> = self
            .state
            .storage()
            .sql()
            .exec(sql_core::GET_WORKSPACE_SETTINGS, None)
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        Ok(WorkspaceSettings {
            require_send_approval: rows
                .first()
                .is_some_and(|row| row.require_send_approval != 0),
        })
    }

    pub(super) fn set_workspace_settings_impl(
        &self,
        settings: &WorkspaceSettings,
        updated_at_ms: u64,
    ) -> std::result::Result<(), String> {
        self.state
            .storage()
            .sql()
            .exec(
                sql_core::UPSERT_WORKSPACE_SETTINGS,
                Some(vec![
                    SqlStorageValue::Integer(i64::from(settings.require_send_approval)),
                    SqlStorageValue::Integer(updated_at_ms as i64),
                ]),
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
