use super::*;

impl orch_engine::builds::Store for DoSqlStorage<'_> {
    fn rows(&self, sql: &'static str, args: &[&str]) -> std::result::Result<Vec<String>, String> {
        let params: Vec<_> = args
            .iter()
            .map(|s| SqlStorageValue::String((*s).into()))
            .collect();
        let rows: Vec<SqlJsonRow> = self
            .state
            .storage()
            .sql()
            .exec(sql, params)
            .and_then(|cursor| cursor.to_array())
            .map_err(|_| "build storage unavailable".to_string())?;
        Ok(rows.into_iter().map(|r| r.json_col).collect())
    }
}
