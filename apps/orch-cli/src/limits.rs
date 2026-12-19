use anyhow::{ensure, Result};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

// Same maximum as the largest Native/Edge transfer. Check actual bytes too;
// a chunked response need not declare a Content-Length.
const RESPONSE: usize = 32 * 1024 * 1024;
const STDIO: usize = 2 * 1024 * 1024;

pub(super) async fn json<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T> {
    let declared = response.content_length();
    ensure!(
        declared.is_none_or(|n| n <= RESPONSE as u64),
        "response exceeds 32 MiB"
    );
    let mut bytes = Vec::with_capacity(declared.map_or(1024, |n| (n as usize).min(65_536)));
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(reqwest::Error::without_url)?
    {
        ensure!(
            chunk.len() <= RESPONSE - bytes.len(),
            "response exceeds 32 MiB"
        );
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|e| {
        anyhow::anyhow!(
            "invalid JSON response at line {} column {}",
            e.line(),
            e.column()
        )
    })
}

pub(super) enum Frame {
    Eof,
    Oversized,
    Json,
}

/// Drain an entire overlong line. Its suffix must never be interpreted as
/// another command, and the next complete line is still a valid request.
pub(super) async fn frame(
    reader: &mut (impl AsyncBufRead + Unpin),
    buf: &mut Vec<u8>,
) -> Result<Frame> {
    buf.clear();
    loop {
        let src = reader.fill_buf().await?;
        if src.is_empty() {
            if buf.is_empty() {
                return Ok(Frame::Eof);
            }
            break;
        }
        let end = src.iter().position(|b| *b == b'\n');
        let n = end.unwrap_or(src.len());
        let take = n.min(STDIO + 2 - buf.len());
        buf.extend_from_slice(&src[..take]);
        reader.consume(n + usize::from(end.is_some()));
        if end.is_some() {
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            break;
        }
    }
    Ok(if buf.len() > STDIO {
        Frame::Oversized
    } else {
        Frame::Json
    })
}
