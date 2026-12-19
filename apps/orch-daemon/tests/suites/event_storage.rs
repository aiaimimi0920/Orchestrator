use orch_mcp::McpBackend;
use orch_protocol::*;

#[tokio::test]
async fn sqlite_batch_event_ingest_concurrent_wal_readers_and_sse_throughput() {
    let (engine, _ws_reg, _health, event_tx) =
        orch_daemon::store::open_native_engine(":memory:", "perf_sqlite_master_secret_2026")
            .expect("open native engine");

    let mut sse_rx = event_tx.subscribe();
    let batch: Vec<LogBatchEntry> = (0..500)
        .map(|i| LogBatchEntry {
            stream: EventStreamKind::Stdout,
            message: format!("compiler line #{i}"),
            ts_ms: 1_000 + i,
        })
        .collect();

    let t0 = std::time::Instant::now();
    engine.append_log_batch("task_perf_1", &batch).unwrap();
    let write_elapsed = t0.elapsed();
    assert!(
        write_elapsed.as_millis() < 250,
        "500 batched SQLite log lines should commit in a single fast transaction ({write_elapsed:?})"
    );

    // Spawn 16 concurrent reader tasks while simultaneously appending another 200 log events!
    let mut reader_handles = Vec::new();
    for r in 0..16 {
        let eng = engine.clone();
        reader_handles.push(tokio::spawn(async move {
            let tail = orch_mcp::McpBackend::get_task_events(&*eng, "task_perf_1", 495).unwrap();
            assert!(tail.len() >= 5, "reader #{r} saw {} events", tail.len());
            assert_eq!(tail[0].seq, 496);
        }));
    }

    let writer_eng = engine.clone();
    let writer_handle = tokio::spawn(async move {
        let more: Vec<LogBatchEntry> = (500..700)
            .map(|i| LogBatchEntry {
                stream: EventStreamKind::Stdout,
                message: format!("concurrent line #{i}"),
                ts_ms: 2_000 + i,
            })
            .collect();
        writer_eng.append_log_batch("task_perf_1", &more).unwrap();
    });

    for h in reader_handles {
        h.await.unwrap();
    }
    writer_handle.await.unwrap();

    let all_tail = orch_mcp::McpBackend::get_task_events(&*engine, "task_perf_1", 698).unwrap();
    assert_eq!(all_tail.len(), 2);
    assert_eq!(all_tail[1].seq, 700);

    let first_live = sse_rx.try_recv().expect("SSE broadcast event");
    assert_eq!(first_live.seq, 1);
    assert_eq!(first_live.task_id, "task_perf_1");
    let size = EventLimit::parse(64).unwrap();
    let mut cursor = 0;
    for page_index in 0..11 {
        let page = engine.task_event_page("task_perf_1", cursor, size).unwrap();
        assert_eq!(page.events[0].seq, cursor + 1);
        assert_eq!(page.more, page_index < 10);
        assert_eq!(page.next, ((page_index + 1) * 64).min(700));
        cursor = page.next;
    }
    let tail = engine
        .task_event_page("task_perf_1", 5, size.latest())
        .unwrap();
    assert!(tail.earlier && !tail.more);
    assert_eq!((tail.events[0].seq, tail.next), (637, 700));
    let end = engine
        .task_event_page("task_perf_1", u64::MAX, size)
        .unwrap();
    assert_eq!(end.next, u64::MAX);
    assert!(end.events.is_empty() && !end.more);
}
