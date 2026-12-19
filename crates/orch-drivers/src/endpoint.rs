//! Resolve the destination before attaching an authority-bearing header or
//! using a signed URL. Do not include the input in errors.
use anyhow::{ensure, Context, Result};
use reqwest::Url;
use std::net::IpAddr;

pub fn control_endpoint(raw: &str) -> Result<Url> {
    let url = transfer_endpoint(raw)?;
    ensure!(
        url.query().is_none(),
        "unexpected query in service endpoint"
    );
    Ok(url)
}

/// Only snapshot transfers have signed query parameters.
pub(crate) fn transfer_endpoint(raw: &str) -> Result<Url> {
    let rest = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
        .context("expected an absolute HTTP(S) endpoint")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    ensure!(
        !authority.is_empty()
            && !authority.contains('@')
            && !raw.contains('\\')
            && !raw.chars().any(|c| c.is_control() || c.is_whitespace()),
        "invalid service endpoint or embedded credentials"
    );
    let url = Url::parse(raw).context("invalid service endpoint")?;
    let host = url.host_str().context("missing service host")?;
    ensure!(
        url.username().is_empty() && url.password().is_none() && url.fragment().is_none(),
        "unexpected credentials or fragment in endpoint"
    );
    let ip = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    ensure!(
        url.scheme() == "https"
            || host == "localhost"
            || ip.parse::<IpAddr>().is_ok_and(|v| v.is_loopback()),
        "HTTPS required for non-loopback endpoints"
    );
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_and_signed_transfers_require_tls_off_loopback() {
        for raw in [
            "http://127.0.0.1:4890",
            "http://[::1]:4780",
            "http://localhost:1234/mcp",
            "https://app.example.invalid/w/demo",
        ] {
            assert!(control_endpoint(raw).is_ok());
        }
        for raw in [
            "http://localhost.example.invalid",
            "http://10.0.0.1:4890",
            "http://0.0.0.0",
            "http://[::]",
            "http://127.0.0.1@elsewhere.invalid",
            "https://secret@example.invalid",
            "https:////example.invalid",
            "https://example.invalid/#secret",
            "https://example.invalid\\secret",
            "http://example.invalid/path?signature=secret",
        ] {
            assert!(!format!("{:#}", transfer_endpoint(raw).unwrap_err()).contains("secret"));
        }
        let signed = "https://bucket.example.invalid/object?signature=secret%2Bvalue";
        assert!(control_endpoint(signed).is_err());
        assert_eq!(transfer_endpoint(signed).unwrap().as_str(), signed);
    }
}
