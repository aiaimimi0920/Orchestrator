use super::*;
#[cfg(test)]
mod tests;

impl orch_engine::builds::Store for SqliteHubStorage {
    fn rows(&self, sql: &'static str, args: &[&str]) -> Result<Vec<String>, String> {
        let run = |conn: &Connection| -> rusqlite::Result<Vec<String>> {
            let mut stmt = conn.prepare_cached(sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(args), |r| r.get(0))?;
            rows.collect()
        };
        if sql.starts_with("SELECT") {
            run(&self.pick_reader())
        } else {
            run(&self.writer.lock().expect("sqlite writer lock"))
        }
        .map_err(|_| "build storage unavailable".into())
    }
}
