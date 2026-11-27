use super::*;

pub(super) async fn handle_stream_task_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    // Subscribe BEFORE querying SQLite so zero live events slip between backlog replay and tail!
    let live_rx = state.event_tx.subscribe();
    let after_seq = q.after_seq.unwrap_or(0);
    let backlog = match state.engine.get_task_events(&task_id, after_seq) {
        Ok(events) => events,
        Err(e) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":e}))).into_response()
        }
    };
    let stream = replay_then_live(state.engine, task_id, after_seq, backlog, live_rx).map(|ev| {
        ev.and_then(|ev| {
            SseEvent::default()
                .id(ev.seq.to_string())
                .json_data(ev)
                .map_err(std::io::Error::other)
        })
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

fn replay_then_live(
    engine: Arc<NativeHubEngine>,
    task_id: String,
    initial_after_seq: u64,
    backlog: Vec<TaskEvent>,
    live_rx: broadcast::Receiver<TaskEvent>,
) -> impl futures_util::Stream<Item = std::io::Result<TaskEvent>> {
    let queue: std::collections::VecDeque<TaskEvent> = backlog.into();
    futures_util::stream::try_unfold(
        (task_id, initial_after_seq, queue, live_rx),
        move |(tid, cursor, mut pending, mut sub)| {
            let engine = engine.clone();
            async move {
                loop {
                    if let Some(ev) = pending.pop_front() {
                        let seq = ev.seq;
                        return Ok(Some((ev, (tid, seq, pending, sub))));
                    }
                    match sub.recv().await {
                        Ok(ev) if ev.task_id == tid && ev.seq > cursor => pending.push_back(ev),
                        Ok(_) => continue,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            pending = engine
                                .get_task_events(&tid, cursor)
                                .map_err(std::io::Error::other)?
                                .into();
                        }
                        Err(broadcast::error::RecvError::Closed) => return Ok(None),
                    }
                }
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lagged_subscriber_catches_up_from_retained_sqlite_events_in_order() {
        let (engine, _, _, _) =
            open_native_engine(":memory:", "test-sse-replay-master-secret").unwrap();
        let (tx, rx) = broadcast::channel(1);
        for n in 0..6 {
            for tid in ["a", "b"] {
                engine
                    .storage
                    .append_events_batch(
                        tid,
                        &[LogBatchEntry {
                            ts_ms: n,
                            stream: EventStreamKind::Stdout,
                            message: n.to_string(),
                        }],
                        3,
                    )
                    .unwrap();
            }
        }
        let events = engine.storage.get_events("a", 0).unwrap();
        assert_eq!(
            events.iter().map(|e| e.timestamp_ms).collect::<Vec<_>>(),
            [3, 4, 5]
        );
        assert!(engine.storage.get_events("a", u64::MAX).unwrap().is_empty());
        for ev in &events {
            tx.send(ev.clone()).unwrap();
        }
        drop(tx);
        let replayed: Vec<_> = replay_then_live(engine, "a".into(), events[0].seq, vec![], rx)
            .map(|ev| ev.unwrap().seq)
            .collect()
            .await;
        assert_eq!(replayed, [events[1].seq, events[2].seq]);
    }
}
