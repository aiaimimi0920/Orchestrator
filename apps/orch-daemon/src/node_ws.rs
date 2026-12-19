use super::*;

pub(super) async fn handle_node_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| run_node_ws_session(socket, state))
}

async fn send_close(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    code: u16,
    reason: &'static str,
) {
    let close = axum::extract::ws::CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        ws_tx.send(Message::Close(Some(close))),
    )
    .await;
}

async fn run_node_ws_session(socket: WebSocket, state: AppState) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (hub_tx, mut hub_rx) = mpsc::channel::<HubToNodeFrame>(32);

    let first = match tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match ws_rx.next().await {
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                other => break other,
            }
        }
    })
    .await
    {
        Ok(Some(Ok(Message::Text(first)))) => first,
        Ok(Some(Ok(Message::Close(_))) | None | Some(Err(_))) => return,
        Ok(Some(Ok(_))) => {
            send_close(&mut ws_tx, NODE_FRAME_REJECTED, "invalid node frame").await;
            return;
        }
        Err(_) => {
            send_close(&mut ws_tx, 4000, "authentication timeout").await;
            return;
        }
    };
    let frame = match serde_json::from_str::<NodeToHubFrame>(&first) {
        Ok(f) => f,
        Err(_) => {
            send_close(&mut ws_tx, NODE_FRAME_REJECTED, "invalid node frame").await;
            return;
        }
    };
    let NodeToHubFrame::Authenticate {
        attempt_version,
        node_id,
        node_token,
        profile,
    } = frame
    else {
        send_close(&mut ws_tx, NODE_FRAME_REJECTED, "authentication required").await;
        return;
    };
    // Refuse the new socket before touching an existing owner, its reservations
    // or its in-flight work. Pairing is deliberately independent of this gate.
    if attempt_version != TASK_ATTEMPT_VERSION {
        send_close(&mut ws_tx, NODE_FRAME_REJECTED, NODE_UPGRADE_REASON).await;
        return;
    }
    let (revoke, mut revoked) = tokio::sync::oneshot::channel();
    let accepted = {
        let _mutation = state.ws_registry.mutation();
        match state
            .engine
            .node_credentials_match(&node_id, &node_token, &profile)
        {
            Err(e) => {
                eprintln!("node verification unavailable: {e}");
                None
            }
            Ok(false) => Some(false),
            Ok(true) => {
                state.ws_registry.revoke(&node_id, true);
                // Recover orphaned in-flight rows too (e.g. a daemon process restart).
                if let Err(e) = state
                    .engine
                    .handle_node_disconnect(&node_id)
                    .and_then(|_| state.engine.mark_node_connected(*profile))
                {
                    eprintln!("failed to register node {node_id}: {e}");
                    None
                } else {
                    hub_tx
                        .try_send(HubToNodeFrame::Welcome {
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
                    Some(true)
                }
            }
        }
    };
    match accepted {
        Some(true) => {}
        Some(false) => {
            send_close(&mut ws_tx, NODE_FRAME_REJECTED, "invalid node credentials").await;
            return;
        }
        None => {
            send_close(&mut ws_tx, 4000, "node verification unavailable").await;
            return;
        }
    }

    let mut reject_reason = None;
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
                // A cancelled write may have partially reached the peer. Never
                // reuse that sink or classify the task as known-undelivered.
                let sent=tokio::select! {
                    biased;
                    _ = &mut revoked => false,
                    result=tokio::time::timeout(Duration::from_secs(5), ws_tx.send(Message::Text(txt)))=>matches!(result,Ok(Ok(()))),
                };
                if !sent {break;}
                continue;
            },
            msg = ws_rx.next() => msg,
        };
        let text = match msg {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
            Some(Ok(_)) => {
                reject_reason = Some("invalid node frame");
                break;
            }
        };
        let Ok(frame) = serde_json::from_str::<NodeToHubFrame>(&text) else {
            reject_reason = Some("invalid node frame");
            break;
        };
        if matches!(frame, NodeToHubFrame::Pong { .. }) {
            continue;
        }
        let _mutation = state.ws_registry.mutation();
        if !state.ws_registry.owns(&node_id, &hub_tx) {
            continue;
        }
        if state.engine.handle_node_frame(&node_id, frame).is_err() {
            reject_reason = Some("node frame rejected");
            break;
        }
    }

    {
        let _mutation = state.ws_registry.mutation();
        if state.ws_registry.owns(&node_id, &hub_tx) {
            state.ws_registry.remove(&node_id);
            if let Err(e) = state.engine.handle_node_disconnect(&node_id) {
                eprintln!("recover disconnected node {node_id}: {e}");
            }
        }
    }
    if let Some(reason) = reject_reason {
        send_close(&mut ws_tx, NODE_FRAME_REJECTED, reason).await;
    }
}
