use super::*;

pub(super) fn query_u64(url: &Url, key: &str, default: u64) -> Option<u64> {
    let mut values = url.query_pairs().filter(|(k, _)| k == key);
    let Some((_, v)) = values.next() else {
        return Some(default);
    };
    if values.next().is_some() {
        return None;
    }
    v.parse().ok()
}

pub(super) fn client_error(e: orch_engine::mcp_clients::ClientError) -> Result<Response> {
    let (status, message) = e.response();
    Response::error(message, status)
}

async fn refresh_google(
    form: String,
) -> std::result::Result<orch_engine::oauth::GoogleToken, String> {
    use futures_util::StreamExt;
    use orch_engine::oauth::{GoogleReply, INVALID_REPLY};
    use wasm_bindgen::JsCast;
    let headers = Headers::new();
    headers
        .set("Content-Type", "application/x-www-form-urlencoded")
        .map_err(|_| "cannot prepare OAuth headers")?;
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        // workerd rejects the browser-only "error" mode at construction.
        // Never follow a redirect carrying the account refresh credential.
        .with_redirect(RequestRedirect::Manual)
        .with_headers(headers)
        .with_body(Some(form.into()));
    let request = Request::new_with_init(orch_engine::oauth::GOOGLE_ENDPOINT, &init)
        .map_err(|_| "cannot prepare OAuth request")?;
    let signal = AbortSignal::from(web_sys::AbortSignal::timeout_with_u32(10_000));
    let resp = Fetch::Request(request)
        .send_with_signal(&signal)
        .await
        .map_err(|_| "Google OAuth refresh unavailable")?;
    if resp.status_code() != 200 {
        return Err(format!(
            "Google OAuth refresh rejected (HTTP {})",
            resp.status_code()
        ));
    }
    let mime = resp
        .headers()
        .get("Content-Type")
        .map_err(|_| INVALID_REPLY)?;
    let length = resp
        .headers()
        .get("Content-Length")
        .map_err(|_| INVALID_REPLY)?
        .map(|s| s.parse::<u64>().map_err(|_| INVALID_REPLY))
        .transpose()?;
    let mut body = GoogleReply::new(mime.as_deref(), length)?;
    // worker 0.7 ByteStream maps "Error: aborted" to EOF and copies a
    // whole chunk to WASM before the consumer can check its size.
    let ResponseBody::Stream(raw) = resp.body() else {
        return Err(INVALID_REPLY.into());
    };
    let mut stream = wasm_streams::ReadableStream::from_raw(raw.clone())
        .try_into_stream()
        .map_err(|_| INVALID_REPLY)?;
    while let Some(item) = stream.next().await {
        let bytes = item
            .map_err(|_| INVALID_REPLY)?
            .dyn_into::<js_sys::Uint8Array>()
            .map_err(|_| INVALID_REPLY)?;
        bytes.copy_to(body.append(bytes.length() as usize)?);
    }
    if signal.aborted() {
        return Err(INVALID_REPLY.into());
    }
    body.finish()
}

impl HubCoordinatorDo {
    pub(super) async fn handle_task_subroute<'a>(
        &'a self,
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        method: &Method,
        rest: &str,
    ) -> Option<Result<Response>> {
        if let Some(id) = rest.strip_suffix("/turn-action") {
            if *method == Method::Post && !id.is_empty() && !id.contains('/') {
                return Some(self.handle_turn_action(engine, req, id).await);
            }
        }
        if let Some(id) = rest.strip_suffix("/review") {
            if *method == Method::Get || *method == Method::Post {
                return Some(self.handle_review(req, method, id).await);
            }
        }
        if let Some(task_id) = rest.strip_suffix("/approve") {
            if *method == Method::Post {
                return Some(self.handle_approve(engine, req, task_id).await);
            }
        }
        if let Some(task_id) = rest.strip_suffix("/request-input") {
            if *method == Method::Post {
                return Some(Self::handle_request_input(engine, req, task_id).await);
            }
        }
        if let Some(task_id) = rest.strip_suffix("/reply") {
            if *method == Method::Post {
                return Some(Self::handle_reply(engine, req, task_id).await);
            }
        }
        if let Some(task_id) = rest.strip_suffix("/terminal") {
            if *method == Method::Post {
                return Some(Self::handle_terminal(engine, req, task_id).await);
            }
        }
        if let Some(task_id) = rest.strip_suffix("/interrupt") {
            if *method == Method::Post {
                return Some(match engine.interrupt_task_turn_internal(task_id) {
                    Ok(rec) => Response::from_json(&rec),
                    Err(e) => Response::error(e, 400),
                });
            }
        }
        if let Some(task_id) = rest.strip_suffix("/children") {
            if *method == Method::Get {
                return Some(match engine.list_child_tasks(task_id) {
                    Ok(children) => Response::from_json(&children),
                    Err(e) => Response::error(e, 500),
                });
            }
        }
        if let Some(task_id) = rest.strip_suffix("/cancel") {
            if *method == Method::Post {
                return Some(self.handle_cancel(engine, task_id).await);
            }
        }
        if let Some(task_id) = rest.strip_suffix("/events") {
            if *method == Method::Get {
                return Some(
                    req.url()
                        .and_then(|url| events::page(engine, &url, task_id)),
                );
            }
        }
        if *method == Method::Get && !rest.contains('/') {
            return Some(match engine.get_task(rest) {
                Ok(Some(t)) => Response::from_json(&t),
                Ok(None) => Response::error("not found", 404),
                Err(e) => Response::error(e, 500),
            });
        }
        None
    }

    async fn handle_turn_action<'a>(
        &'a self,
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        id: &str,
    ) -> Result<Response> {
        let body: TurnActionRequest = request_json!(req);
        self.arm_cascade().await?;
        inbox::turn_result(engine.apply_turn_action(id, body))
    }

    async fn handle_review(
        &self,
        req: &mut Request,
        method: &Method,
        id: &str,
    ) -> Result<Response> {
        let change = if *method == Method::Post {
            let body: orch_engine::inbox::Review = request_json!(req);
            Some(body.reviewed)
        } else {
            None
        };
        inbox::review(&self.state, id, change)
    }

    async fn handle_approve<'a>(
        &'a self,
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        task_id: &str,
    ) -> Result<Response> {
        let body: ApproveTaskRequest = request_json!(req);
        self.arm_cascade().await?;
        match engine.approve_action(task_id, body) {
            Ok(rec) => Response::from_json(&rec),
            Err(e) => Response::error(e.message(), e.status()),
        }
    }

    async fn handle_request_input<'a>(
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        task_id: &str,
    ) -> Result<Response> {
        let body: RequestTaskInputRequest = request_json!(req);
        match engine.request_task_input_internal(task_id, body) {
            Ok(rec) => Response::from_json(&rec),
            Err(e) => Response::error(e, 400),
        }
    }

    async fn handle_reply<'a>(
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        task_id: &str,
    ) -> Result<Response> {
        let body: ContinueTaskRequest = request_json!(req);
        match engine.continue_task_internal(task_id, body) {
            Ok(rec) => Response::from_json(&rec),
            Err(e) => Response::error(e, 400),
        }
    }

    async fn handle_terminal<'a>(
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        task_id: &str,
    ) -> Result<Response> {
        let lines = match orch_engine::terminal_lines(&req.bytes().await?) {
            Ok(lines) => lines,
            Err(e) => return Response::error(e, 400),
        };
        match engine.request_terminal_snapshot_internal(task_id, lines) {
            Ok(rec) => Response::from_json(&rec),
            Err(e) => Response::error(e, 400),
        }
    }

    async fn handle_cancel<'a>(
        &'a self,
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        task_id: &str,
    ) -> Result<Response> {
        self.arm_cascade().await?;
        match engine.cancel_action(task_id) {
            Ok(c) => Response::from_json(&json!({ "task_id": task_id, "cancelled": c })),
            Err(e) => Response::error(e.message(), e.status()),
        }
    }

    pub(super) async fn handle_collection_route<'a>(
        &'a self,
        engine: &OrchestratorEngine<DoSqlStorage<'a>, DoHibernatedSignals<'a>, EdgeClock>,
        req: &mut Request,
        method: Method,
        path: &str,
    ) -> Result<Response> {
        match (method, path) {
            (verb @ (Method::Get | Method::Post), "/v1/builds") => {
                let body: Option<serde_json::Value> = if verb == Method::Post {
                    Some(request_json!(req))
                } else {
                    None
                };
                if body.as_ref().is_some_and(|v| v["action"] == "pair_cloud") {
                    self.wake_by(engine.clock.now_ms() + orch_engine::builds::CLOUD_PAIR_TTL_MS)
                        .await?;
                }
                match engine.build_service().and_then(|b| match body {
                    Some(data) => b.manage(data),
                    None => b.dashboard(),
                }) {
                    Ok(value) => Response::from_json(&value),
                    Err(e) => Ok(Response::from_json(&json!({"error":e}))?.with_status(400)),
                }
            }
            (Method::Get, "/v1/task-inbox") => {
                let url = req.url()?;
                inbox::handle(&self.state, &url)
            }
            (Method::Get, "/v1/mcp/tokens") => match engine.mcp_clients() {
                Ok(entries) => Response::from_json(&entries),
                Err(e) => client_error(e),
            },
            (Method::Post, "/v1/mcp/tokens") => {
                let body: CreateMcpShareTokenRequest = request_json!(req);
                if (60..=30 * 86_400).contains(&body.ttl_secs)
                    && !body.label.trim().is_empty()
                    && !body.scopes.is_empty()
                {
                    self.wake_by(engine.clock.now_ms() + body.ttl_secs * 1000)
                        .await?;
                }
                match engine.create_mcp_share_token(body) {
                    Ok(token) => Ok(Response::from_json(&token)?.with_status(201)),
                    Err(e) => client_error(e),
                }
            }
            (Method::Post, "/v1/pairing/codes") => {
                let body: CreatePairingCodeRequest = request_json!(req);
                self.wake_by(engine.clock.now_ms() + body.lifetime_ms())
                    .await?;
                match engine.create_pairing_code(body) {
                    Ok(res) => Response::from_json(&res),
                    Err(e) => Response::error(e, 400),
                }
            }
            (Method::Get, "/v1/nodes") => match engine.list_nodes() {
                Ok(list) => Response::from_json(&list),
                Err(e) => Response::error(e, 500),
            },
            (Method::Get, "/v1/tasks") => {
                let url = req.url()?;
                let Some(limit) = query_u64(&url, "limit", 50) else {
                    return Response::error("expected one unsigned limit", 400);
                };
                let limit = limit.clamp(1, 200) as usize;
                match engine.list_tasks(limit) {
                    Ok(list) => Response::from_json(&list),
                    Err(e) => Response::error(e, 500),
                }
            }
            (Method::Post, "/v1/task-submissions") => {
                let cmd = request_json!(req);
                match engine.task_submission(cmd) {
                    Ok(receipt) => Ok(Response::from_json(&receipt)?
                        .with_status(if receipt.created { 201 } else { 200 })),
                    Err(e) => {
                        let (status, message) = e.response();
                        Ok(Response::from_json(&json!({"error":message}))?.with_status(status))
                    }
                }
            }
            (Method::Post, "/v1/tasks") => {
                let body: SubmitTaskRequest = request_json!(req);
                match engine.dispatch_task(body) {
                    Ok(rec) => Ok(Response::from_json(&rec)?.with_status(201)),
                    Err(e) => Response::error(e, 422),
                }
            }
            (Method::Post, "/v1/workflow-submissions") => {
                let cmd = request_json!(req);
                match engine.workflow_submission(cmd) {
                    Ok(receipt) => Ok(Response::from_json(&receipt)?
                        .with_status(if receipt.created { 201 } else { 200 })),
                    Err(e) => {
                        let (status, message) = e.response();
                        Ok(Response::from_json(&json!({"error":message}))?.with_status(status))
                    }
                }
            }
            (Method::Post, "/v1/workflows") => {
                let body: SubmitWorkflowDagRequest = request_json!(req);
                match engine.unkeyed_workflow(body) {
                    Ok(res) => Ok(Response::from_json(&res)?.with_status(201)),
                    Err(e) => {
                        let (status, message) = e.response();
                        Response::error(message, status)
                    }
                }
            }
            (Method::Get, "/v1/accounts") => match engine.list_accounts() {
                Ok(list) => Response::from_json(&list),
                Err(e) => Response::error(e, 500),
            },
            (Method::Post, "/v1/accounts") => {
                let body: RegisterAccountRequest = request_json!(req);
                match engine.register_account(body) {
                    Ok(summary) => Ok(Response::from_json(&summary)?.with_status(201)),
                    Err(e) => Response::error(e, 400),
                }
            }
            (Method::Post, "/v1/account-changes") => {
                let body: AccountEdit = request_json!(req);
                match engine.edit_account(body) {
                    Ok(receipt) => Response::from_json(&receipt),
                    Err(err) => {
                        let (status, message) = err.response();
                        Response::error(message, status)
                    }
                }
            }
            (Method::Post, "/v1/accounts/lease") => {
                let body: AcquireLeaseRequest = request_json!(req);
                self.arm_audit().await?;
                let refresh = |form| async move {
                    let token = refresh_google(form).await?;
                    // A nearer alarm could have fired while awaiting Google.
                    self.arm_audit()
                        .await
                        .map_err(|_| "audit scheduling unavailable")?;
                    Ok(token)
                };
                match engine.acquire_http_lease(body, refresh).await {
                    Ok(grant) => Response::from_json(&grant),
                    Err(e) => Response::error(e, 422),
                }
            }
            (Method::Post, "/v1/accounts/cooldown") => {
                let body: ReportAccountCooldownRequest = request_json!(req);
                match engine.report_cooldown(body) {
                    Ok(s) => Response::from_json(&s),
                    Err(e) => Response::error(e, 400),
                }
            }
            (Method::Get, "/v1/settings") => match engine.get_settings() {
                Ok(s) => Response::from_json(&s),
                Err(e) => Response::error(e, 500),
            },
            (Method::Put, "/v1/settings") => {
                let body: WorkspaceSettings = request_json!(req);
                match engine.update_settings(body) {
                    Ok(s) => Response::from_json(&s),
                    Err(e) => Response::error(e, 400),
                }
            }
            (Method::Post, "/v1/internal/cloud-app-complete") => {
                let body: CloudAppCompletionRequest = request_json!(req);
                match engine.complete_cloud_app_task(body) {
                    Ok(rec) => Response::from_json(&rec),
                    Err(e) => Response::error(e, 422),
                }
            }
            _ => Response::error("not found", 404),
        }
    }
}
