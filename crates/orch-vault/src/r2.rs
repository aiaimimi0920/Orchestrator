use super::{encode_object_path, percent_encode_component, HmacSha256, VaultError};
use hmac::Mac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Deserialize, Serialize)]
pub struct R2CredentialConfig {
    pub account_id: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

impl R2CredentialConfig {
    /// A JSON-shaped payload declares an R2 account. A malformed one must not
    /// silently become an internal token or switch to the Hub's own bucket.
    pub fn parse(raw: &str) -> Result<Option<Self>, VaultError> {
        if !raw.trim_start().starts_with(['{', '[']) {
            return Ok(None);
        }
        let cfg: Self = serde_json::from_str(raw)
            .map_err(|_| VaultError::MalformedR2Credential("incomplete configuration".into()))?;
        cfg.validate()?;
        Ok(Some(cfg))
    }

    fn validate(&self) -> Result<(), VaultError> {
        let label = |s: &str| {
            !s.is_empty()
                && s.len() <= 63
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        };

        if !label(&self.account_id)
            || !label(&self.bucket)
            || self.access_key_id.is_empty()
            || self.secret_access_key.is_empty()
            || !self.access_key_id.bytes().all(|b| b.is_ascii_graphic())
            || !self.secret_access_key.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(VaultError::MalformedR2Credential(
                "invalid R2 destination or credential".into(),
            ));
        }
        Ok(())
    }
}

pub fn generate_r2_presigned_url(
    cfg: &R2CredentialConfig,
    method: &str,
    object_key: &str,
    amz_date_iso8601: &str,
    expires_secs: u64,
) -> Result<String, VaultError> {
    if amz_date_iso8601.len() != 16
        || !amz_date_iso8601.bytes().enumerate().all(|(i, b)| match i {
            8 => b == b'T',
            15 => b == b'Z',
            _ => b.is_ascii_digit(),
        })
    {
        return Err(VaultError::MalformedR2Credential(
            "amz_date_iso8601 must be YYYYMMDDTHHMMSSZ".into(),
        ));
    }

    cfg.validate()?;
    if !matches!(method, "GET" | "PUT") || !orch_protocol::valid_snapshot_key(object_key) {
        return Err(VaultError::MalformedR2Credential(
            "invalid R2 method or object key".into(),
        ));
    }
    let date_stamp = &amz_date_iso8601[..8];
    let clean_key = encode_object_path(object_key);
    let ttl = expires_secs.clamp(60, 3600);
    let mut ttl_buf = [0u8; 4];
    let mut ttl_pos = ttl_buf.len();
    let mut rem = ttl;
    loop {
        ttl_pos -= 1;
        ttl_buf[ttl_pos] = b'0' + (rem % 10) as u8;
        rem /= 10;
        if rem == 0 {
            break;
        }
    }
    let ttl_str = core::str::from_utf8(&ttl_buf[ttl_pos..]).expect("ASCII digits");
    let encoded_akid = percent_encode_component(&cfg.access_key_id);
    // Slash `/` percent-encodes to `%2F`, and date_stamp + `/auto/s3/aws4_request` are pure unreserved ASCII.
    let encoded_scope_suffix = "%2Fauto%2Fs3%2Faws4_request";

    // Stream CanonicalRequest directly into SHA-256 without allocating a multi-line intermediate String.
    let mut req_hasher = Sha256::new();
    for part in [
        method,
        "\n/",
        &cfg.bucket,
        "/",
        &clean_key,
        "\nX-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=",
        &encoded_akid,
        "%2F",
        date_stamp,
        encoded_scope_suffix,
        "&X-Amz-Date=",
        amz_date_iso8601,
        "&X-Amz-Expires=",
        ttl_str,
        "&X-Amz-SignedHeaders=host\nhost:",
        &cfg.account_id,
        ".r2.cloudflarestorage.com\n\nhost\nUNSIGNED-PAYLOAD",
    ] {
        req_hasher.update(part.as_bytes());
    }
    let mut hashed_req_hex = [0u8; 64];
    hex::encode_to_slice(req_hasher.finalize(), &mut hashed_req_hex)
        .expect("SHA-256 digest encodes to 64 hex bytes");

    let secret_bytes = cfg.secret_access_key.as_bytes();
    let mut k_date = if 4 + secret_bytes.len() <= 128 {
        let mut stack_key = [0u8; 128];
        stack_key[..4].copy_from_slice(b"AWS4");
        stack_key[4..4 + secret_bytes.len()].copy_from_slice(secret_bytes);
        let derived = hmac_sha256(&stack_key[..4 + secret_bytes.len()], date_stamp.as_bytes());
        stack_key.fill(0);
        core::hint::black_box(&stack_key);
        derived
    } else {
        let mut k_secret = Vec::with_capacity(4 + secret_bytes.len());
        k_secret.extend_from_slice(b"AWS4");
        k_secret.extend_from_slice(secret_bytes);
        let derived = hmac_sha256(&k_secret, date_stamp.as_bytes());
        k_secret.fill(0);
        core::hint::black_box(&k_secret);
        derived
    };
    let mut k_region = hmac_sha256(&k_date, b"auto");
    k_date.fill(0);
    let mut k_service = hmac_sha256(&k_region, b"s3");
    k_region.fill(0);
    let mut k_signing = hmac_sha256(&k_service, b"aws4_request");
    k_service.fill(0);

    // Stream StringToSign directly into the signing HMAC without allocating a String.
    let mut sig_mac =
        <HmacSha256 as Mac>::new_from_slice(&k_signing).expect("HMAC accepts 32-byte key");
    k_signing.fill(0);
    core::hint::black_box((&k_date, &k_region, &k_service, &k_signing));
    sig_mac.update(b"AWS4-HMAC-SHA256\n");
    sig_mac.update(amz_date_iso8601.as_bytes());
    sig_mac.update(b"\n");
    sig_mac.update(date_stamp.as_bytes());
    sig_mac.update(b"/auto/s3/aws4_request\n");
    sig_mac.update(&hashed_req_hex);

    let mut sig_hex = [0u8; 64];
    hex::encode_to_slice(sig_mac.finalize().into_bytes(), &mut sig_hex)
        .expect("HMAC-SHA256 encodes to 64 hex bytes");
    let signature = core::str::from_utf8(&sig_hex).expect("hex is ASCII");

    let mut url = String::with_capacity(
        240 + cfg.account_id.len() + cfg.bucket.len() + clean_key.len() + encoded_akid.len(),
    );
    url.push_str("https://");
    url.push_str(&cfg.account_id);
    url.push_str(".r2.cloudflarestorage.com/");
    url.push_str(&cfg.bucket);
    url.push('/');
    url.push_str(&clean_key);
    url.push_str("?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=");
    url.push_str(&encoded_akid);
    url.push_str("%2F");
    url.push_str(date_stamp);
    url.push_str(encoded_scope_suffix);
    url.push_str("&X-Amz-Date=");
    url.push_str(amz_date_iso8601);
    url.push_str("&X-Amz-Expires=");
    url.push_str(ttl_str);
    url.push_str("&X-Amz-SignedHeaders=host&X-Amz-Signature=");
    url.push_str(signature);
    Ok(url)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().into()
}
