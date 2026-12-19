use super::*;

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

pub(super) fn page(engine: &impl McpBackend, url: &Url, task_id: &str) -> Result<Response> {
    let mut after_seq: Option<u64> = None;
    let mut limit_raw: Option<u64> = None;
    let mut tail_raw: Option<u64> = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "after_seq" => {
                if after_seq.is_some() {
                    return Response::error("expected one unsigned after_seq", 400);
                }
                let Ok(parsed) = v.parse::<u64>() else {
                    return Response::error("expected one unsigned after_seq", 400);
                };
                after_seq = Some(parsed);
            }
            "limit" => {
                if limit_raw.is_some() {
                    return Response::error("expected one unsigned limit", 400);
                }
                let Ok(parsed) = v.parse::<u64>() else {
                    return Response::error("expected one unsigned limit", 400);
                };
                limit_raw = Some(parsed);
            }
            "tail" => {
                if tail_raw.is_some() {
                    return Response::error("expected tail=0 or tail=1", 400);
                }
                let Ok(parsed) = v.parse::<u64>() else {
                    return Response::error("expected tail=0 or tail=1", 400);
                };
                tail_raw = Some(parsed);
            }
            _ => {}
        }
    }
    let after_seq = after_seq.unwrap_or(0);
    let limit = match EventLimit::parse(limit_raw.unwrap_or(EventLimit::MAX)) {
        Ok(limit) => limit,
        Err(e) => return Response::error(e, 400),
    };
    let limit = match tail_raw.unwrap_or(0) {
        0 => limit,
        1 => limit.latest(),
        _ => return Response::error("expected tail=0 or tail=1", 400),
    };
    let page = match engine.task_event_page(task_id, after_seq, limit) {
        Ok(page) => page,
        Err(e) => return Response::error(e, 500),
    };
    let mut response = Response::from_json(&page.events)?;
    let headers = response.headers_mut();
    headers.set(
        "X-Orch-Events-More",
        if page.more { "true" } else { "false" },
    )?;
    headers.set(
        "X-Orch-Events-Earlier",
        if page.earlier { "true" } else { "false" },
    )?;
    let mut seq_buf = [0u8; 20];
    headers.set(
        "X-Orch-Next-After-Seq",
        format_u64_stack(page.next, &mut seq_buf),
    )?;
    headers.set(
        "Access-Control-Expose-Headers",
        "X-Orch-Events-More, X-Orch-Next-After-Seq, X-Orch-Events-Earlier",
    )?;
    Ok(response)
}
