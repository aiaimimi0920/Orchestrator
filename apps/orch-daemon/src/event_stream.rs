use super::*;

#[derive(Deserialize)]
pub(super) struct EventsQuery {
    after_seq: Option<u64>,
    limit: Option<u64>,
    tail: Option<u8>,
}

const fn bool_header(flag: bool) -> HeaderValue {
    if flag {
        HeaderValue::from_static("true")
    } else {
        HeaderValue::from_static("false")
    }
}

fn format_u64_stack(mut n: u64, buf: &mut [u8; 20]) -> &str {
    let mut pos = buf.len();
    loop {
        pos -= 1;
        buf[pos] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    std::str::from_utf8(&buf[pos..]).expect("ascii digits")
}

pub(super) async fn handle_get_task_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    let limit = match EventLimit::parse(q.limit.unwrap_or(EventLimit::MAX)) {
        Ok(n) => n,
        Err(e) => return (StatusCode::BAD_REQUEST, e).into_response(),
    };
    let limit = match q.tail.unwrap_or(0) {
        0 => limit,
        1 => limit.latest(),
        _ => return (StatusCode::BAD_REQUEST, "expected tail=0 or tail=1").into_response(),
    };
    match state
        .engine
        .task_event_page(&task_id, q.after_seq.unwrap_or(0), limit)
    {
        Ok(page) => {
            let mut resp = Json(page.events).into_response();
            let h = resp.headers_mut();
            h.insert("x-orch-events-more", bool_header(page.more));
            h.insert("x-orch-events-earlier", bool_header(page.earlier));
            let mut seq_buf = [0u8; 20];
            if let Ok(next_val) = HeaderValue::from_str(format_u64_stack(page.next, &mut seq_buf)) {
                h.insert("x-orch-next-after-seq", next_val);
            }
            h.insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static(
                    "X-Orch-Events-More, X-Orch-Next-After-Seq, X-Orch-Events-Earlier",
                ),
            );
            resp
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":e}))).into_response(),
    }
}

fn resume_cursor(headers: &HeaderMap, after: u64) -> Result<u64, &'static str> {
    let mut ids = headers.get_all("last-event-id").iter();
    let Some(value) = ids.next() else {
        return Ok(after);
    };
    if ids.next().is_some() {
        return Err("duplicate Last-Event-ID");
    }
    let id = value
        .to_str()
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or("invalid Last-Event-ID")?;
    Ok(after.max(id))
}

pub(super) async fn handle_stream_task_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> Response {
    if !is_admin_authorized(&headers, &state.admin_token) {
        return unauthorized_response();
    }
    if q.tail.unwrap_or(0) != 0 {
        return (StatusCode::BAD_REQUEST, "SSE requires forward replay").into_response();
    }
    let after_seq = match resume_cursor(&headers, q.after_seq.unwrap_or(0)) {
        Ok(seq) => seq,
        Err(e) => return (StatusCode::BAD_REQUEST, e).into_response(),
    };
    let limit = match EventLimit::parse(q.limit.unwrap_or(EventLimit::MAX)) {
        Ok(n) => n,
        Err(e) => return (StatusCode::BAD_REQUEST, e).into_response(),
    };
    // Subscribe before querying SQLite. Drain every page before advancing
    // to the live cursor, including when recovering from broadcast lag.
    let live_rx = state.event_tx.subscribe();
    let backlog = match state.engine.task_event_page(&task_id, after_seq, limit) {
        Ok(events) => events,
        Err(e) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":e}))).into_response()
        }
    };
    let stream =
        replay_then_live(state.engine, task_id, after_seq, limit, backlog, live_rx).map(|ev| {
            ev.and_then(|ev| {
                let mut seq_buf = [0u8; 20];
                SseEvent::default()
                    .id(format_u64_stack(ev.seq, &mut seq_buf))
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
    limit: EventLimit,
    backlog: EventPage,
    live_rx: broadcast::Receiver<TaskEvent>,
) -> impl futures_util::Stream<Item = std::io::Result<TaskEvent>> {
    let queue: std::collections::VecDeque<TaskEvent> = backlog.events.into();
    futures_util::stream::try_unfold(
        (task_id, initial_after_seq, queue, backlog.more, live_rx),
        move |(tid, cursor, mut pending, mut replay, mut sub)| {
            let engine = engine.clone();
            async move {
                loop {
                    if let Some(ev) = pending.pop_front() {
                        let seq = ev.seq;
                        return Ok(Some((ev, (tid, seq, pending, replay, sub))));
                    }
                    if replay {
                        let page = engine
                            .task_event_page(&tid, cursor, limit)
                            .map_err(std::io::Error::other)?;
                        pending = page.events.into();
                        replay = page.more;
                        continue;
                    }
                    match sub.recv().await {
                        Ok(ev) if ev.task_id == tid && ev.seq > cursor => pending.push_back(ev),
                        Ok(_) => continue,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            replay = true;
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
    use crate::store::open_native_engine;
    use orch_engine::HubStorage;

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
        let limit = EventLimit::parse(1).unwrap();
        let replayed: Vec<_> = replay_then_live(
            engine.clone(),
            "a".into(),
            events[0].seq,
            limit,
            limit.page(events[0].seq, vec![]),
            rx,
        )
        .map(|ev| ev.unwrap().seq)
        .collect()
        .await;
        assert_eq!(replayed, [events[1].seq, events[2].seq]);
        let (tx, rx) = broadcast::channel(4);
        let first = engine.task_event_page("a", 0, limit).unwrap();
        assert!(first.more && first.events.len() == 1);
        tx.send(events[2].clone()).unwrap();
        drop(tx);
        let seqs: Vec<_> = replay_then_live(engine, "a".into(), 0, limit, first, rx)
            .map(|ev| ev.unwrap().seq)
            .collect()
            .await;
        assert_eq!(seqs, events.iter().map(|ev| ev.seq).collect::<Vec<_>>());
    }

    #[test]
    fn reconnect_respects_newest_explicit_cursor() {
        let mut headers = HeaderMap::new();
        headers.insert("last-event-id", HeaderValue::from_static("50"));
        assert_eq!(resume_cursor(&headers, 11), Ok(50));
        assert_eq!(resume_cursor(&headers, 60), Ok(60));
        headers.append("last-event-id", HeaderValue::from_static("51"));
        assert!(resume_cursor(&headers, 0).is_err());
        headers.insert("last-event-id", HeaderValue::from_static("-2"));
        assert!(resume_cursor(&headers, 0).is_err());
    }
}
