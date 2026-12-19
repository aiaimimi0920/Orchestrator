use super::*;
use orch_engine::submission::{self, Binding};
use orch_engine::workflow_submission as dag;
use SqlStorageValue::String as Text;

impl dag::Store for DoSqlStorage<'_> {
    fn workflow_binding(&self, key: &str) -> std::result::Result<Option<dag::Binding>, String> {
        let rows: Vec<dag::Binding> = self
            .state
            .storage()
            .sql()
            .exec(dag::READ, vec![Text(key.into())])
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        Ok(rows.into_iter().next())
    }

    fn accept_workflow(&self, batch: dag::Batch) -> std::result::Result<(), String> {
        let b = batch.binding;
        self.state
            .storage()
            .sql()
            .exec(
                dag::INSERT,
                vec![
                    Text(batch.key),
                    Text(b.request_digest),
                    Text(b.workflow_id),
                    Text(b.workflow_name),
                    Text(b.steps_json),
                    Text(batch.records),
                    Text(batch.edges),
                ],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

impl submission::Store for DoSqlStorage<'_> {
    fn submission(&self, key: &str) -> std::result::Result<Option<Binding>, String> {
        let rows: Vec<Binding> = self
            .state
            .storage()
            .sql()
            .exec(submission::READ, vec![Text(key.into())])
            .and_then(|c| c.to_array())
            .map_err(|e| e.to_string())?;
        Ok(rows.into_iter().next())
    }

    fn accept(
        &self,
        key: &str,
        digest: &str,
        task: &TaskRecord,
    ) -> std::result::Result<(), String> {
        let record = encode_task(task)?;
        self.state
            .storage()
            .sql()
            .exec(
                submission::INSERT,
                vec![Text(key.into()), Text(digest.into()), Text(record)],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
