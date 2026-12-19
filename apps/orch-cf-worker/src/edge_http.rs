use super::*;

fn with_cors(resp: Response) -> Result<Response> {
    // WebSocket 101 Switching Protocols responses have immutable headers in workerd
    if resp.status_code() == 101 {
        return Ok(resp);
    }
    // Stub and asset fetches may return immutable Headers. Preserve the body stream.
    let h = resp.headers().clone();
    h.set("Access-Control-Allow-Origin", "*")?;
    h.set(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, DELETE, OPTIONS",
    )?;
    h.set(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-Orch-Hub-Id",
    )?;
    if h.get("Cache-Control")?.is_none() {
        h.set("Cache-Control", "private, no-store")?;
    }
    h.set("Referrer-Policy", "no-referrer")?;
    h.set("X-Content-Type-Options", "nosniff")?;
    h.set("X-Frame-Options", "DENY")?;
    Ok(resp.with_headers(h))
}

pub(super) async fn route_request(mut req: Request, env: Env) -> Result<Response> {
    if req.method() == Method::Options {
        return with_cors(Response::empty()?.with_status(204));
    }

    let path = req.path();
    if path == "/auth/session" && req.method() == Method::Get {
        return Response::from_json(&json!({"mode":"local-admin"}));
    }

    // Stream workspace snapshots directly to/from Cloudflare R2 `SNAPSHOT_BUCKET` at the edge!
    if let Some(raw_key) = path.strip_prefix("/v1/snapshots/") {
        let resp = handle_edge_r2_snapshot(&mut req, &env, raw_key, None, None, None).await?;
        return with_cors(resp);
    }

    if path.starts_with("/v1/") || path == "/mcp" {
        let default_hub = env
            .var("ORCH_DEFAULT_HUB_ID")
            .map(|v| v.to_string())
            .unwrap_or_else(|_| "default".to_string());
        let hub_id = req
            .headers()
            .get("X-Orch-Hub-Id")?
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(default_hub);
        let namespace = env.durable_object("HUB_COORDINATOR")?;
        let stub = namespace.id_from_name(&hub_id)?.get_stub()?;
        let resp = stub.fetch_with_request(req).await?;
        return with_cors(resp);
    }

    // Serve Web Console via Workers Static Assets binding if request reaches Worker script
    if let Ok(fetcher) = env.assets("ASSETS") {
        if let Ok(asset_resp) = fetcher.fetch_request(req).await {
            if asset_resp.status_code() != 404 {
                return with_cors(asset_resp);
            }
        }
    }

    with_cors(Response::from_json(&json!({
        "service": "orchestrator-hub",
        "edition": "cloudflare_edge",
        "mcp_endpoint": "/mcp",
        "api_prefix": "/v1"
    }))?)
}

pub(super) async fn handle_edge_r2_snapshot(
    req: &mut Request,
    env: &Env,
    raw_key: &str,
    workspace: Option<&str>,
    do_vault: Option<&EnvelopeVault>,
    do_admin_secret: Option<&str>,
) -> Result<Response> {
    let Ok(decoded) = js_sys::decode_uri_component(raw_key).map(String::from) else {
        return Response::error("invalid snapshot encoding", 400);
    };
    let clean_key = decoded.as_str();
    if !valid_snapshot_key(clean_key) {
        return Response::error("invalid snapshot object key", 400);
    }

    let method = req.method();
    let method_str = match method {
        Method::Get => "GET",
        Method::Put => "PUT",
        _ => return Response::error("method not allowed", 405),
    };

    let bearer = HubCoordinatorDo::bearer_from_req(req);
    let admin_ok = if bearer.is_empty() {
        false
    } else if let Some(secret) = do_admin_secret {
        !secret.is_empty() && constant_time_token_eq(&bearer, secret)
    } else if let Ok(mut admin_secret) = env.secret("ORCH_ADMIN_TOKEN").map(|s| s.to_string()) {
        let matched = !admin_secret.is_empty() && constant_time_token_eq(&bearer, &admin_secret);
        unsafe {
            admin_secret.as_bytes_mut().fill(0);
        }
        core::hint::black_box(&admin_secret);
        matched
    } else {
        false
    };

    let ticket_ok = if admin_ok {
        true
    } else {
        let url = req.url()?;
        let mut q_method = None;
        let mut q_exp = None;
        let mut q_sig = None;
        let mut duplicate_exp = false;
        for (k, v) in url.query_pairs() {
            match k.as_ref() {
                "method" if q_method.is_none() => q_method = Some(v),
                "exp" => {
                    if q_exp.is_some() {
                        duplicate_exp = true;
                    } else {
                        q_exp = v.parse::<u64>().ok();
                    }
                }
                "sig" if q_sig.is_none() => q_sig = Some(v),
                _ => {}
            }
        }
        let q_method = q_method.as_deref().unwrap_or("");
        let q_exp = if duplicate_exp { 0 } else { q_exp.unwrap_or(0) };
        let q_sig = q_sig.as_deref().unwrap_or("");
        if !q_method.eq_ignore_ascii_case(method_str) || q_sig.is_empty() {
            false
        } else if let Some(v) = do_vault {
            v.verify_snapshot_ticket(method_str, clean_key, q_exp, q_sig, Date::now().as_millis())
        } else if let Ok(mut master) = env.secret("ORCH_MASTER_SECRET").map(|s| s.to_string()) {
            let verified = cached_edge_vault(&master)
                .map(|v| {
                    v.verify_snapshot_ticket(
                        method_str,
                        clean_key,
                        q_exp,
                        q_sig,
                        Date::now().as_millis(),
                    )
                })
                .unwrap_or(false);
            unsafe {
                master.as_bytes_mut().fill(0);
            }
            core::hint::black_box(&master);
            verified
        } else {
            false
        }
    };

    if !ticket_ok {
        return Response::error("unauthorized snapshot access", 401);
    }

    let bucket = env.bucket("SNAPSHOT_BUCKET")?;
    // Keep staged objects under the bucket's existing expiry rule. Never
    // resolve an owner-scoped read against an unowned legacy key.
    let object_key = match workspace {
        None => clean_key.to_owned(),
        Some(id) => match orch_engine::workspace_object_key(id, clean_key) {
            Ok(key) => key,
            Err(reason) => return Response::error(reason, 400),
        },
    };
    if method == Method::Put {
        // Never materialize a caller-sized buffer in WASM. FixedLengthStream
        // aborts the R2 write on a short or overlong body.
        let Some(len) = req
            .headers()
            .get("Content-Length")?
            .and_then(|s| s.parse::<u64>().ok())
        else {
            return Response::error("snapshot requires Content-Length", 411);
        };
        if len > MAX_SNAPSHOT_BYTES as u64 {
            return Response::error("snapshot exceeds 32 MiB limit", 413);
        }
        if len == 0 {
            return Response::error("empty snapshot", 400);
        }
        let stream = FixedLengthStream::wrap(req.stream()?, len);
        bucket.put(object_key, stream).execute().await?;
        return Response::from_json(&json!({
            "stored": true,
            "object_key": clean_key,
            "bytes": len
        }));
    }

    match bucket.get(object_key).execute().await? {
        Some(obj) => {
            if obj.size() > MAX_SNAPSHOT_BYTES as u64 {
                return Response::error("snapshot exceeds 32 MiB limit", 413);
            }
            let Some(body) = obj.body() else {
                return Response::error("empty snapshot body", 404);
            };
            let headers = Headers::new();
            headers.set("Content-Type", "application/json")?;
            Ok(Response::from_stream(body.stream()?)?.with_headers(headers))
        }
        None => Response::error("snapshot not found", 404),
    }
}
