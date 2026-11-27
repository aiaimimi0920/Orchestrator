use super::*;

pub(super) async fn handle_node_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| run_node_ws_session(socket, state))
}

async fn run_node_ws_session(socket: WebSocket, state: AppState) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (hub_tx, mut hub_rx) = mpsc::unbounded_channel::<HubToNodeFrame>();

    let Ok(Some(Ok(Message::Text(first)))) =
        tokio::time::timeout(Duration::from_secs(10), ws_rx.next()).await
    else {
        return;
    };
    let Ok(NodeToHubFrame::Authenticate {
        node_id,
        node_token,
        profile,
    }) = serde_json::from_str(&first)
    else {
        return;
    };
    let (revoke, mut revoked) = tokio::sync::oneshot::channel();
    {
        let _mutation = state.ws_registry.mutation();
        if state
            .engine
            .validate_node_credentials(&node_id, &node_token, &profile)
            .is_err()
        {
            return;
        }
        state.ws_registry.revoke(&node_id, true);
        // Recover orphaned in-flight rows too (e.g. a daemon process restart).
        if state.engine.handle_node_disconnect(&node_id).is_err()
            || state.engine.mark_node_connected(*profile).is_err()
        {
            return;
        }
        hub_tx
            .send(HubToNodeFrame::Welcome {
                node_id: node_id.clone(),
                server_time_ms: now_ms(),
            })
            .expect("local receiver is alive");
        state
            .ws_registry
            .insert(node_id.clone(), hub_tx.clone(), revoke);
        if let Err(e) = state.engine.flush_queued_tasks_for_node(&node_id) {
            eprintln!("flush queued tasks for {node_id}: {e}");
        }
    }

    loop {
        let msg = tokio::select! {
            reason = &mut revoked => {
                let superseded = reason.unwrap_or(false);
                let close = axum::extract::ws::CloseFrame {
                    code: if superseded { NODE_SESSION_REPLACED } else { 4000 },
                    reason: "node session ended".into(),
                };
                // Complete the close handshake rather than resetting the TCP stream
                // while a late application frame is still buffered (notably on Windows).
                let _ = tokio::time::timeout(Duration::from_secs(2), async {
                    ws_tx.send(Message::Close(Some(close))).await?;
                    while let Some(Ok(frame)) = ws_rx.next().await {
                        if matches!(frame, Message::Close(_)) { break; }
                    }
                    Ok::<_, axum::Error>(())
                }).await;
                break;
            },
            Some(frame) = hub_rx.recv() => {
                if !state.ws_registry.owns(&node_id, &hub_tx) { continue; }
                let Ok(txt) = serde_json::to_string(&frame) else { break };
                if !matches!(tokio::time::timeout(Duration::from_secs(5), ws_tx.send(Message::Text(txt))).await, Ok(Ok(()))) { break; }
                continue;
            },
            msg = ws_rx.next() => msg,
        };
        let text = match msg {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
            _ => continue,
        };
        let Ok(frame) = serde_json::from_str::<NodeToHubFrame>(&text) else {
            continue;
        };
        let _mutation = state.ws_registry.mutation();
        if !state.ws_registry.owns(&node_id, &hub_tx) {
            continue;
        }
        if state.engine.handle_node_frame(&node_id, frame).is_err() {
            break;
        }
    }

    let _mutation = state.ws_registry.mutation();
    if state.ws_registry.owns(&node_id, &hub_tx) {
        state.ws_registry.remove(&node_id);
        if let Err(e) = state.engine.handle_node_disconnect(&node_id) {
            eprintln!("recover disconnected node {node_id}: {e}");
        }
    }
}
