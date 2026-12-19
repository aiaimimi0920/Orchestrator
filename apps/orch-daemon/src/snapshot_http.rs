use super::*;

#[derive(Deserialize)]
pub(super) struct SnapshotTicketQuery {
    method: Option<String>,
    exp: Option<u64>,
    sig: Option<String>,
}

impl SnapshotTicketQuery {
    fn path(
        &self,
        state: &AppState,
        headers: &HeaderMap,
        method: &str,
        key: &str,
    ) -> Result<PathBuf, StatusCode> {
        let ticket_ok = self
            .method
            .as_deref()
            .is_some_and(|m| m.eq_ignore_ascii_case(method))
            && self.exp.zip(self.sig.as_deref()).is_some_and(|(exp, sig)| {
                state
                    .engine
                    .verify_hub_snapshot_ticket(method, key, exp, sig)
            });
        if !ticket_ok && !is_admin_authorized(headers, &state.admin_token) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if !valid_snapshot_key(key)
            || !std::path::Path::new(key)
                .components()
                .all(|p| matches!(p, Component::Normal(_)))
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        Ok(state.snapshot_dir.join(key))
    }
}

pub(super) async fn handle_put_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(key): Path<String>,
    Query(q): Query<SnapshotTicketQuery>,
    body: Bytes,
) -> Response {
    let path = match q.path(&state, &headers, "PUT", &key) {
        Ok(p) => p,
        Err(s) => return snapshot_error(s),
    };
    let len = body.len();
    if len == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"empty snapshot"})),
        )
            .into_response();
    }
    let nonce = state.engine.clock.random_hex(12);
    match tokio::task::spawn_blocking(move || {
        snapshot_files::check_object(&state.snapshot_dir, &path)?;
        snapshot_files::publish(&path, &body, &nonce)
    })
    .await
    {
        Ok(Ok(())) => Json(json!({"stored":true, "object_key":key, "bytes":len})).into_response(),
        _ => snapshot_error(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

pub(super) async fn handle_get_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(key): Path<String>,
    Query(q): Query<SnapshotTicketQuery>,
) -> Response {
    let path = match q.path(&state, &headers, "GET", &key) {
        Ok(p) => p,
        Err(s) => return snapshot_error(s),
    };
    match tokio::task::spawn_blocking(move || snapshot_files::read(&state.snapshot_dir, &path))
        .await
    {
        Ok(Ok(bytes)) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            bytes,
        )
            .into_response(),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            snapshot_error(StatusCode::NOT_FOUND)
        }
        _ => snapshot_error(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

fn snapshot_error(status: StatusCode) -> Response {
    let reason = match status {
        StatusCode::UNAUTHORIZED => "unauthorized",
        StatusCode::BAD_REQUEST => "invalid snapshot key",
        StatusCode::NOT_FOUND => "snapshot not found",
        _ => "snapshot storage failed",
    };
    (status, Json(json!({"error": reason}))).into_response()
}
