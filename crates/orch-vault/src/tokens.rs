use super::*;
use orch_protocol::{
    CreateMcpShareTokenRequest, CreateMcpShareTokenResponse, IssuedCredentialKind, McpTokenScope,
    ShortLivedLeaseGrant,
};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;

pub(super) fn decode_json_b64<T: serde::de::DeserializeOwned>(payload_b64: &str) -> Option<T> {
    if payload_b64.len() <= 1024 {
        let mut stack_buf = [0u8; 776];
        let n = URL_SAFE_NO_PAD
            .decode_slice(payload_b64, &mut stack_buf)
            .ok()?;
        serde_json::from_slice(&stack_buf[..n]).ok()
    } else {
        let raw = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
        serde_json::from_slice(&raw).ok()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SignedMcpTokenClaims {
    tid: String,
    lbl: String,
    scp: Vec<McpTokenScope>,
    exp: u64,
}

impl EnvelopeVault {
    pub fn mint_scoped_lease_token(
        &self,
        lease_id: &str,
        account: &EncryptedAccountRecord,
        req: &AcquireLeaseRequest,
        now_ms: u64,
    ) -> ShortLivedLeaseGrant {
        #[derive(Serialize)]
        struct ScopedLeaseClaims<'a> {
            lid: &'a str,
            aid: &'a str,
            tid: &'a Option<String>,
            scp: &'a [String],
            exp: u64,
        }
        let ttl_secs = req.ttl_secs.clamp(60, 3600);
        let expires_at_ms = now_ms.saturating_add(ttl_secs * 1000);
        let claims = ScopedLeaseClaims {
            lid: lease_id,
            aid: &account.account_id,
            tid: &req.task_id,
            scp: &req.scopes,
            exp: expires_at_ms,
        };
        let token = self.mint_signed_token("orch_sts_", b"orch.sts.v1:", &claims);

        ShortLivedLeaseGrant {
            lease_id: lease_id.to_string(),
            account_id: account.account_id.clone(),
            provider: account.provider.clone(),
            scopes: req.scopes.clone(),
            credential_kind: IssuedCredentialKind::ScopedBearerToken,
            credential_value: token,
            expires_at_ms,
        }
    }

    pub fn verify_scoped_lease_token(&self, token: &str, now_ms: u64) -> Option<serde_json::Value> {
        let body = token.strip_prefix("orch_sts_")?;
        let (payload_b64, sig) = body.split_once('.')?;
        if payload_b64.len() > 4096
            || !self.verify_domain_tag(b"orch.sts.v1:", payload_b64.as_bytes(), sig)
        {
            return None;
        }
        let val: serde_json::Value = decode_json_b64(payload_b64)?;
        let exp = val.get("exp")?.as_u64()?;
        if now_ms >= exp {
            return None;
        }
        Some(val)
    }

    /// Mints a least-privilege Scoped MCP Share Token (`orch_mcp_<payload>.<hmac>`) for external AI clients!
    pub fn mint_mcp_share_token(
        &self,
        token_id: &str,
        req: &CreateMcpShareTokenRequest,
        now_ms: u64,
    ) -> CreateMcpShareTokenResponse {
        #[derive(Serialize)]
        struct BorrowedMcpClaims<'a> {
            tid: &'a str,
            lbl: &'a str,
            scp: &'a [McpTokenScope],
            exp: u64,
        }
        let ttl_secs = req.ttl_secs.clamp(60, 86_400 * 30);
        let expires_at_ms = now_ms.saturating_add(ttl_secs * 1000);
        let claims = BorrowedMcpClaims {
            tid: token_id,
            lbl: &req.label,
            scp: &req.scopes,
            exp: expires_at_ms,
        };
        CreateMcpShareTokenResponse {
            token_id: token_id.to_string(),
            label: req.label.clone(),
            mcp_token: self.mint_signed_token("orch_mcp_client2_", b"orch.mcp.share.v2:", &claims),
            scopes: req.scopes.clone(),
            expires_at_ms,
        }
    }

    /// Signature and expiry only. This is NOT authorization: the host must
    /// also check the live client registration through authenticate_mcp.
    pub fn verify_mcp_share_token(&self, token: &str, now_ms: u64) -> Option<Vec<McpTokenScope>> {
        self.verify_mcp_share(token, now_ms).map(|c| c.scopes)
    }

    pub fn verify_mcp_share(&self, token: &str, now_ms: u64) -> Option<orch_protocol::McpClient> {
        let body = token.strip_prefix("orch_mcp_client2_")?;
        let (payload_b64, sig) = body.split_once('.')?;
        if payload_b64.len() > 8192
            || !self.verify_domain_tag(b"orch.mcp.share.v2:", payload_b64.as_bytes(), sig)
        {
            return None;
        }
        let claims: SignedMcpTokenClaims = decode_json_b64(payload_b64)?;
        if now_ms >= claims.exp || claims.lbl.starts_with("subagent:") {
            return None;
        }
        Some(orch_protocol::McpClient {
            token_id: claims.tid,
            label: claims.lbl,
            scopes: claims.scp,
            expires_at_ms: claims.exp,
        })
    }

    /// Signs a short-lived HMAC ticket for native Hub/Cloudflare R2 `SNAPSHOT_BUCKET` `GET` or `PUT`.
    pub fn sign_snapshot_ticket(
        &self,
        method: &str,
        object_key: &str,
        expires_at_ms: u64,
    ) -> String {
        let buf = self.snapshot_ticket_buf(method, object_key, expires_at_ms);
        std::str::from_utf8(&buf)
            .expect("base64url is ASCII")
            .to_owned()
    }

    /// Verifies a short-lived HMAC ticket for native Hub/Cloudflare R2 `SNAPSHOT_BUCKET` `GET` or `PUT`.
    pub fn verify_snapshot_ticket(
        &self,
        method: &str,
        object_key: &str,
        expires_at_ms: u64,
        provided_sig: &str,
        now_ms: u64,
    ) -> bool {
        if now_ms > expires_at_ms {
            return false;
        }
        let expected = self.snapshot_ticket_buf(method, object_key, expires_at_ms);
        expected.ct_eq(provided_sig.as_bytes()).unwrap_u8() == 1
    }

    fn snapshot_ticket_buf(&self, method: &str, object_key: &str, expires_at_ms: u64) -> [u8; 43] {
        let clean_key = object_key.trim_start_matches('/');
        let mut mac =
            <HmacSha256 as Mac>::new_from_slice(&self.mac_key).expect("32-byte key valid");
        mac.update(b"orch-snap-v1:");
        for b in method.bytes() {
            mac.update(&[b.to_ascii_uppercase()]);
        }
        let mut dec = [0u8; 20];
        let mut n = expires_at_ms;
        let mut pos = dec.len();
        loop {
            pos -= 1;
            dec[pos] = b'0' + (n % 10) as u8;
            n /= 10;
            if n == 0 {
                break;
            }
        }
        mac.update(b":");
        mac.update(&dec[pos..]);
        mac.update(b":");
        mac.update(clean_key.as_bytes());
        let tag = mac.finalize().into_bytes();
        let mut out = [0u8; 43];
        URL_SAFE_NO_PAD
            .encode_slice(tag, &mut out)
            .expect("32-byte HMAC encodes to 43 chars");
        out
    }

    pub(crate) fn mint_signed_token<T: Serialize>(
        &self,
        prefix: &str,
        domain: &[u8],
        claims: &T,
    ) -> String {
        let mut stack_json = [0u8; 512];
        let mut cursor = std::io::Cursor::new(&mut stack_json[..]);
        if serde_json::to_writer(&mut cursor, claims).is_ok() {
            let len = cursor.position() as usize;
            return self.format_signed_token(prefix, domain, &stack_json[..len]);
        }
        let heap_json = serde_json::to_vec(claims).expect("serializable token claims");
        self.format_signed_token(prefix, domain, &heap_json)
    }

    fn format_signed_token(&self, prefix: &str, domain: &[u8], json_bytes: &[u8]) -> String {
        let b64_len = (json_bytes.len() * 4).div_ceil(3);
        let mut out = String::with_capacity(prefix.len() + b64_len + 1 + 43);
        out.push_str(prefix);
        let b64_start = out.len();
        URL_SAFE_NO_PAD.encode_string(json_bytes, &mut out);
        let sig = self.sign_domain_tag_buf(domain, &out.as_bytes()[b64_start..]);
        out.push('.');
        out.push_str(std::str::from_utf8(&sig).expect("base64url is ASCII"));
        out
    }

    pub(crate) fn sign_domain_tag_buf(&self, domain: &[u8], data: &[u8]) -> [u8; 43] {
        let mut mac =
            <HmacSha256 as Mac>::new_from_slice(&self.mac_key).expect("32-byte key valid");
        mac.update(domain);
        mac.update(data);
        let tag = mac.finalize().into_bytes();
        let mut out = [0u8; 43];
        URL_SAFE_NO_PAD
            .encode_slice(tag, &mut out)
            .expect("32-byte HMAC encodes to 43 chars");
        out
    }

    pub(crate) fn verify_domain_tag(&self, domain: &[u8], data: &[u8], provided_sig: &str) -> bool {
        let expected = self.sign_domain_tag_buf(domain, data);
        provided_sig.as_bytes().ct_eq(&expected).unwrap_u8() == 1
    }

    pub(crate) fn sign_domain_tag(&self, domain: &[u8], data: &[u8]) -> String {
        let buf = self.sign_domain_tag_buf(domain, data);
        std::str::from_utf8(&buf)
            .expect("base64url is ASCII")
            .to_owned()
    }
}

/// Preserve key separators and sign the exact encoded path sent by the client.
pub fn encode_object_path(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 16);
    for (idx, part) in key.split('/').enumerate() {
        if idx > 0 {
            out.push('/');
        }
        append_percent_encoded(&mut out, part);
    }
    out
}

pub fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    append_percent_encoded(&mut out, input);
    out
}

fn append_percent_encoded(out: &mut String, input: &str) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0F) as usize] as char);
            }
        }
    }
}

pub fn constant_time_bytes_eq(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).unwrap_u8() == 1
}

pub fn constant_time_token_eq(a: &str, b: &str) -> bool {
    constant_time_bytes_eq(a.as_bytes(), b.as_bytes())
}

/// Converts Unix epoch milliseconds to exact AWS SigV4 UTC `YYYYMMDDTHHMMSSZ` (Howard Hinnant's civil calendar algorithm, zero external dependencies).
pub fn format_amz_date_utc(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };

    let hh = secs_of_day / 3600;
    let mm = (secs_of_day % 3600) / 60;
    let ss = secs_of_day % 60;

    if (0..=9999).contains(&year) {
        let yr = year as u32;
        let out = [
            b'0' + ((yr / 1000) % 10) as u8,
            b'0' + ((yr / 100) % 10) as u8,
            b'0' + ((yr / 10) % 10) as u8,
            b'0' + (yr % 10) as u8,
            b'0' + (m / 10) as u8,
            b'0' + (m % 10) as u8,
            b'0' + (d / 10) as u8,
            b'0' + (d % 10) as u8,
            b'T',
            b'0' + (hh / 10) as u8,
            b'0' + (hh % 10) as u8,
            b'0' + (mm / 10) as u8,
            b'0' + (mm % 10) as u8,
            b'0' + (ss / 10) as u8,
            b'0' + (ss % 10) as u8,
            b'Z',
        ];
        return std::str::from_utf8(&out).expect("ascii date").to_owned();
    }
    format!("{year:04}{m:02}{d:02}T{hh:02}{mm:02}{ss:02}Z")
}
