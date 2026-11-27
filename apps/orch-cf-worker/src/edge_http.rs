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
    Ok(resp.with_headers(h))
}

pub(super) async fn route_request(mut req: Request, env: Env) -> Result<Response> {
    if req.method() == Method::Options {
        return with_cors(Response::empty()?.with_status(204));
    }

    let path = req.path();

    // Stream workspace snapshots directly to/from Cloudflare R2 `SNAPSHOT_BUCKET` at the edge!
    if let Some(raw_key) = path.strip_prefix("/v1/snapshots/") {
        let resp = handle_edge_r2_snapshot(&mut req, &env, raw_key).await?;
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

async fn handle_edge_r2_snapshot(req: &mut Request, env: &Env, raw_key: &str) -> Result<Response> {
    let clean_key = raw_key.trim_start_matches('/');
    if clean_key.is_empty() || clean_key.contains("..") || clean_key.contains('\\') {
        return Response::error("invalid snapshot object key", 400);
    }

    let method = req.method();
    let method_str = match method {
        Method::Get => "GET",
        Method::Put => "PUT",
        _ => return Response::error("method not allowed", 405),
    };

    let admin_secret = env
        .secret("ORCH_ADMIN_TOKEN")
        .map(|s| s.to_string())
        .unwrap_or_default();
    let bearer = HubCoordinatorDo::bearer_from_req(req);
    let admin_ok = !admin_secret.is_empty() && constant_time_token_eq(&bearer, &admin_secret);

    let ticket_ok = if admin_ok {
        true
    } else {
        let url = req.url()?;
        let q_method = query_str(&url, "method").unwrap_or_default();
        let q_exp = query_u64(&url, "exp").unwrap_or(0);
        let q_sig = query_str(&url, "sig").unwrap_or_default();
        if !q_method.eq_ignore_ascii_case(method_str) || q_sig.is_empty() {
            false
        } else if let Ok(master) = env.secret("ORCH_MASTER_SECRET").map(|s| s.to_string()) {
            cached_edge_vault(&master)
                .map(|v| {
                    v.verify_snapshot_ticket(
                        method_str,
                        clean_key,
                        q_exp,
                        &q_sig,
                        Date::now().as_millis(),
                    )
                })
                .unwrap_or(false)
        } else {
            false
        }
    };

    if !ticket_ok {
        return Response::error("unauthorized snapshot access", 401);
    }

    let bucket = env.bucket("SNAPSHOT_BUCKET")?;
    if method == Method::Put {
        let bytes = req.bytes().await?;
        if bytes.len() > MAX_SNAPSHOT_BYTES {
            return Response::error("snapshot exceeds 32 MiB limit", 413);
        }
        let len = bytes.len();
        bucket.put(clean_key, bytes).execute().await?;
        return Response::from_json(&json!({
            "stored": true,
            "object_key": clean_key,
            "bytes": len
        }));
    }

    match bucket.get(clean_key).execute().await? {
        Some(obj) => {
            let Some(body) = obj.body() else {
                return Response::error("empty snapshot body", 404);
            };
            let bytes = body.bytes().await?;
            let headers = Headers::new();
            headers.set("Content-Type", "application/json")?;
            Ok(Response::from_bytes(bytes)?.with_headers(headers))
        }
        None => Response::error("snapshot not found", 404),
    }
}
