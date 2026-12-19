use super::*;
use orch_engine::inbox::{self, Count};

pub(super) fn review(state: &State, id: &str, change: Option<bool>) -> Result<Response> {
    match review_value(state, id, change)? {
        Some(reviewed) => Response::from_json(&json!({"reviewed": reviewed})),
        None => Response::error("failed task not found", 404),
    }
}

pub(super) fn review_value(state: &State, id: &str, change: Option<bool>) -> Result<Option<bool>> {
    #[derive(Deserialize)]
    struct Disposition {
        reviewed: u8,
    }
    let sql = state.storage().sql();
    let args = || vec![SqlStorageValue::String(id.into())];
    if let Some(value) = change {
        sql.exec(if value { inbox::MARK } else { inbox::REOPEN }, args())?;
    }
    Ok(sql
        .exec(inbox::REVIEW_STATUS, args())?
        .to_array::<Disposition>()?
        .first()
        .map(|row| row.reviewed != 0))
}

pub(super) fn turn_result(
    result: std::result::Result<orch_engine::TurnReceipt, orch_engine::TurnActionError>,
) -> Result<Response> {
    match result {
        Ok(receipt) => Response::from_json(&receipt),
        Err(error) => Ok(
            Response::from_json(&json!({"error": error.message()}))?.with_status(error.status())
        ),
    }
}

pub(super) fn handle(state: &State, url: &Url) -> Result<Response> {
    let mut q = inbox::Query::default();
    for (k, v) in url.query_pairs() {
        match &*k {
            "view" => q.view = v.into_owned(),
            "q" => q.q = v.into_owned(),
            "offset" => match v.parse() {
                Ok(n) => q.offset = n,
                Err(_) => return Response::error("invalid offset", 400),
            },
            _ => (),
        }
    }
    let query = match q.sql() {
        Ok(query) => query,
        Err(e) => return Response::error(e, 400),
    };
    let sql = state.storage().sql();
    let counts = sql.exec(inbox::COUNTS, None)?.to_array::<Count>()?;
    let mut writer = inbox::PageWriter::begin(&counts).map_err(Error::RustError)?;
    let rows = sql
        .exec(
            query,
            vec![
                SqlStorageValue::String(q.q),
                SqlStorageValue::Integer(q.offset.into()),
            ],
        )?
        .to_array::<SqlJsonRow>()?;
    for row in rows {
        writer.push_row(&row.json_col).map_err(Error::RustError)?;
    }
    let headers = Headers::new();
    headers.set("Content-Type", "application/json")?;
    Ok(Response::from_bytes(writer.finish())?.with_headers(headers))
}
