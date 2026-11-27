//! Envelope-Encrypted Credential Vault, Cooldown/Quota Pool Router,
//! AWS SigV4 R2 Presigner, and Scoped MCP Share Token Signer.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use orch_protocol::{
    AccountProvider, AccountSummary, AcquireLeaseRequest, CreateMcpShareTokenRequest,
    CreateMcpShareTokenResponse, IssuedCredentialKind, McpTokenScope, ShortLivedLeaseGrant,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("invalid master key material")]
    InvalidMasterKey,
    #[error("envelope encryption failure")]
    EncryptionFailed,
    #[error("envelope decryption failure (tampered ciphertext or wrong KEK/AAD)")]
    DecryptionFailed,
    #[error("no eligible healthy account in pool for provider {0:?}")]
    NoAvailableAccount(AccountProvider),
    #[error("malformed R2 secret json: {0}")]
    MalformedR2Credential(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedAccountRecord {
    pub account_id: String,
    pub label: String,
    pub provider: AccountProvider,
    pub scopes: Vec<String>,
    pub wrapped_dek_b64: String,
    pub dek_nonce_b64: String,
    pub secret_ciphertext_b64: String,
    pub secret_nonce_b64: String,
    pub quota_used: u64,
    pub quota_limit: u64,
    #[serde(default)]
    pub quota_window_secs: Option<u64>,
    #[serde(default)]
    pub quota_reset_at_ms: Option<u64>,
    pub priority: u32,
    pub cooldown_until_ms: Option<u64>,
    pub healthy: bool,
}

impl EncryptedAccountRecord {
    pub fn to_summary(&self) -> AccountSummary {
        AccountSummary {
            account_id: self.account_id.clone(),
            label: self.label.clone(),
            provider: self.provider.clone(),
            scopes: self.scopes.clone(),
            quota_used: self.quota_used,
            quota_limit: self.quota_limit,
            quota_reset_at_ms: self.quota_reset_at_ms,
            priority: self.priority,
            cooldown_until_ms: self.cooldown_until_ms,
            healthy: self.healthy,
        }
    }

    /// Refreshes rolling quota window and clears expired cooldowns in-place if `now_ms` has passed.
    pub fn refresh_time_windows(&mut self, now_ms: u64) -> bool {
        let mut changed = false;
        if let Some(cd) = self.cooldown_until_ms {
            if now_ms >= cd {
                self.cooldown_until_ms = None;
                changed = true;
            }
        }
        if let Some(reset_at) = self.quota_reset_at_ms {
            if now_ms >= reset_at {
                self.quota_used = 0;
                self.quota_reset_at_ms = self.quota_window_secs.map(|w| now_ms + w * 1000);
                changed = true;
            }
        }
        changed
    }

    /// Applies rate-limit cooldown (`429`) or credential revocation (`401`/`403`) status.
    pub fn apply_cooldown(&mut self, cooldown_secs: u64, mark_unhealthy: bool, now_ms: u64) {
        if mark_unhealthy {
            self.healthy = false;
        }
        if cooldown_secs > 0 {
            self.cooldown_until_ms = Some(now_ms + cooldown_secs.clamp(1, 86_400) * 1000);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SignedMcpTokenClaims {
    tid: String,
    lbl: String,
    scp: Vec<McpTokenScope>,
    exp: u64,
}

#[derive(Clone)]
pub struct EnvelopeVault {
    mac_key: [u8; 32],
    kek_cipher: Aes256Gcm,
}

impl Drop for EnvelopeVault {
    fn drop(&mut self) {
        self.mac_key.fill(0);
        std::hint::black_box(&self.mac_key);
    }
}

impl EnvelopeVault {
    pub fn from_master_secret(secret: &str) -> Result<Self, VaultError> {
        if secret.trim().len() < 12 {
            return Err(VaultError::InvalidMasterKey);
        }
        // Cryptographic domain separation (NIST SP 800-108 / HKDF-style):
        // Distinct 256-bit subkeys for AES-256-GCM wrapping vs HMAC-SHA256 token signing.
        let mut kek_mac = <HmacSha256 as Mac>::new_from_slice(b"orchestrator.vault.aes-kek.v1")
            .map_err(|_| VaultError::InvalidMasterKey)?;
        kek_mac.update(secret.as_bytes());
        let kek_bytes = kek_mac.finalize().into_bytes();
        let mut kek = [0u8; 32];
        kek.copy_from_slice(&kek_bytes);
        let kek_cipher_res = Aes256Gcm::new_from_slice(&kek);
        // Zeroize raw KEK material immediately after expanding round keys!
        kek.fill(0);
        std::hint::black_box(&kek);
        let kek_cipher = kek_cipher_res.map_err(|_| VaultError::InvalidMasterKey)?;

        let mut sign_mac = <HmacSha256 as Mac>::new_from_slice(b"orchestrator.vault.hmac-sign.v1")
            .map_err(|_| VaultError::InvalidMasterKey)?;
        sign_mac.update(secret.as_bytes());
        let sign_bytes = sign_mac.finalize().into_bytes();
        let mut mac_key = [0u8; 32];
        mac_key.copy_from_slice(&sign_bytes);

        Ok(Self {
            mac_key,
            kek_cipher,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn seal_account(
        &self,
        account_id: &str,
        label: &str,
        provider: AccountProvider,
        scopes: Vec<String>,
        secret_plaintext: &str,
        quota_limit: u64,
        quota_window_secs: Option<u64>,
        priority: u32,
        now_ms: u64,
        dek: [u8; 32],
        dek_nonce: [u8; 12],
        secret_nonce: [u8; 12],
    ) -> Result<EncryptedAccountRecord, VaultError> {
        let mut dek = dek;
        let data_cipher = Aes256Gcm::new_from_slice(&dek).map_err(|_| {
            dek.fill(0);
            std::hint::black_box(&dek);
            VaultError::EncryptionFailed
        })?;
        let secret_ct = data_cipher
            .encrypt(
                Nonce::from_slice(&secret_nonce),
                Payload {
                    msg: secret_plaintext.as_bytes(),
                    aad: account_id.as_bytes(),
                },
            )
            .map_err(|_| {
                dek.fill(0);
                std::hint::black_box(&dek);
                VaultError::EncryptionFailed
            })?;

        let wrapped_dek_res = self.kek_cipher.encrypt(
            Nonce::from_slice(&dek_nonce),
            Payload {
                msg: &dek,
                aad: account_id.as_bytes(),
            },
        );
        dek.fill(0);
        std::hint::black_box(&dek);
        let wrapped_dek = wrapped_dek_res.map_err(|_| VaultError::EncryptionFailed)?;

        let quota_reset_at_ms = quota_window_secs.map(|w| now_ms + w.max(60) * 1000);

        Ok(EncryptedAccountRecord {
            account_id: account_id.to_string(),
            label: label.to_string(),
            provider,
            scopes,
            wrapped_dek_b64: URL_SAFE_NO_PAD.encode(wrapped_dek),
            dek_nonce_b64: URL_SAFE_NO_PAD.encode(dek_nonce),
            secret_ciphertext_b64: URL_SAFE_NO_PAD.encode(secret_ct),
            secret_nonce_b64: URL_SAFE_NO_PAD.encode(secret_nonce),
            quota_used: 0,
            quota_limit,
            quota_window_secs,
            quota_reset_at_ms,
            priority,
            cooldown_until_ms: None,
            healthy: true,
        })
    }

    pub fn open_secret(&self, record: &EncryptedAccountRecord) -> Result<String, VaultError> {
        let wrapped_dek = URL_SAFE_NO_PAD
            .decode(&record.wrapped_dek_b64)
            .map_err(|_| VaultError::DecryptionFailed)?;
        let dek_nonce = URL_SAFE_NO_PAD
            .decode(&record.dek_nonce_b64)
            .map_err(|_| VaultError::DecryptionFailed)?;
        let secret_ct = URL_SAFE_NO_PAD
            .decode(&record.secret_ciphertext_b64)
            .map_err(|_| VaultError::DecryptionFailed)?;
        let secret_nonce = URL_SAFE_NO_PAD
            .decode(&record.secret_nonce_b64)
            .map_err(|_| VaultError::DecryptionFailed)?;

        if dek_nonce.len() != 12 || secret_nonce.len() != 12 {
            return Err(VaultError::DecryptionFailed);
        }

        let mut dek = self
            .kek_cipher
            .decrypt(
                Nonce::from_slice(&dek_nonce),
                Payload {
                    msg: &wrapped_dek,
                    aad: record.account_id.as_bytes(),
                },
            )
            .map_err(|_| VaultError::DecryptionFailed)?;

        let data_cipher_res = Aes256Gcm::new_from_slice(&dek);
        dek.fill(0);
        std::hint::black_box(&dek);
        let data_cipher = data_cipher_res.map_err(|_| VaultError::DecryptionFailed)?;
        let pt = data_cipher
            .decrypt(
                Nonce::from_slice(&secret_nonce),
                Payload {
                    msg: &secret_ct,
                    aad: record.account_id.as_bytes(),
                },
            )
            .map_err(|_| VaultError::DecryptionFailed)?;

        String::from_utf8(pt).map_err(|_| VaultError::DecryptionFailed)
    }

    pub fn select_pool_account<'a>(
        &self,
        pool: &'a [EncryptedAccountRecord],
        req: &AcquireLeaseRequest,
        now_ms: u64,
    ) -> Result<&'a EncryptedAccountRecord, VaultError> {
        let effective_remaining = |acc: &EncryptedAccountRecord| -> u64 {
            if acc.quota_limit == 0 {
                return u64::MAX; // 0 means unlimited quota
            }
            let effective_used = match acc.quota_reset_at_ms {
                Some(reset_at) if now_ms >= reset_at => 0,
                _ => acc.quota_used,
            };
            acc.quota_limit.saturating_sub(effective_used)
        };

        pool.iter()
            .filter(|acc| {
                if !acc.healthy || acc.provider != req.provider {
                    return false;
                }
                if let Some(until) = acc.cooldown_until_ms {
                    if until > now_ms {
                        return false;
                    }
                }
                if effective_remaining(acc) == 0 {
                    return false;
                }
                req.scopes
                    .iter()
                    .all(|s| acc.scopes.iter().any(|as_| as_ == s || as_ == "*"))
            })
            .max_by(|a, b| {
                let pref_a = req
                    .preferred_account_label
                    .as_ref()
                    .map(|p| &a.label == p)
                    .unwrap_or(false);
                let pref_b = req
                    .preferred_account_label
                    .as_ref()
                    .map(|p| &b.label == p)
                    .unwrap_or(false);
                pref_a
                    .cmp(&pref_b)
                    .then_with(|| a.priority.cmp(&b.priority))
                    .then_with(|| effective_remaining(a).cmp(&effective_remaining(b)))
                    .then_with(|| b.account_id.cmp(&a.account_id))
            })
            .ok_or_else(|| VaultError::NoAvailableAccount(req.provider.clone()))
    }

    pub fn mint_scoped_lease_token(
        &self,
        lease_id: &str,
        account: &EncryptedAccountRecord,
        req: &AcquireLeaseRequest,
        now_ms: u64,
    ) -> ShortLivedLeaseGrant {
        let ttl_secs = req.ttl_secs.clamp(60, 3600);
        let expires_at_ms = now_ms + ttl_secs * 1000;
        let claims = serde_json::json!({
            "lid": lease_id,
            "aid": account.account_id,
            "tid": req.task_id,
            "scp": req.scopes,
            "exp": expires_at_ms,
        });
        let payload_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
        let sig = self.sign_domain_tag(b"orch.sts.v1:", payload_b64.as_bytes());
        let token = format!("orch_sts_{payload_b64}.{sig}");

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
        let expected_sig = self.sign_domain_tag(b"orch.sts.v1:", payload_b64.as_bytes());
        if sig.as_bytes().ct_eq(expected_sig.as_bytes()).unwrap_u8() != 1 {
            return None;
        }
        let raw = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
        let val: serde_json::Value = serde_json::from_slice(&raw).ok()?;
        let exp = val.get("exp")?.as_u64()?;
        if now_ms > exp {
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
        let ttl_secs = req.ttl_secs.clamp(60, 86_400 * 30);
        let expires_at_ms = now_ms + ttl_secs * 1000;
        let claims = SignedMcpTokenClaims {
            tid: token_id.to_string(),
            lbl: req.label.clone(),
            scp: req.scopes.clone(),
            exp: expires_at_ms,
        };
        let payload_b64 = URL_SAFE_NO_PAD.encode(
            serde_json::to_string(&claims)
                .unwrap_or_default()
                .as_bytes(),
        );
        let sig = self.sign_domain_tag(b"orch.mcp.share.v1:", payload_b64.as_bytes());
        CreateMcpShareTokenResponse {
            token_id: token_id.to_string(),
            label: req.label.clone(),
            mcp_token: format!("orch_mcp_{payload_b64}.{sig}"),
            scopes: req.scopes.clone(),
            expires_at_ms,
        }
    }

    /// Verifies an `orch_mcp_...` share token in constant time and returns its granted `McpTokenScope`s.
    pub fn verify_mcp_share_token(&self, token: &str, now_ms: u64) -> Option<Vec<McpTokenScope>> {
        let body = token.strip_prefix("orch_mcp_")?;
        let (payload_b64, sig) = body.split_once('.')?;
        let expected_sig = self.sign_domain_tag(b"orch.mcp.share.v1:", payload_b64.as_bytes());
        if sig.as_bytes().ct_eq(expected_sig.as_bytes()).unwrap_u8() != 1 {
            return None;
        }
        let raw = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
        let claims: SignedMcpTokenClaims = serde_json::from_slice(&raw).ok()?;
        if now_ms > claims.exp {
            return None;
        }
        Some(claims.scp)
    }

    /// Signs a short-lived HMAC ticket for native Hub/Cloudflare R2 `SNAPSHOT_BUCKET` `GET` or `PUT`.
    pub fn sign_snapshot_ticket(
        &self,
        method: &str,
        object_key: &str,
        expires_at_ms: u64,
    ) -> String {
        let clean_key = object_key.trim_start_matches('/');
        let msg = format!(
            "{}:{}:{}",
            method.to_ascii_uppercase(),
            expires_at_ms,
            clean_key
        );
        self.sign_domain_tag(b"orch-snap-v1:", msg.as_bytes())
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
        let expected = self.sign_snapshot_ticket(method, object_key, expires_at_ms);
        expected
            .as_bytes()
            .ct_eq(provided_sig.as_bytes())
            .unwrap_u8()
            == 1
    }

    fn sign_domain_tag(&self, domain: &[u8], data: &[u8]) -> String {
        let mut mac =
            <HmacSha256 as Mac>::new_from_slice(&self.mac_key).expect("32-byte key valid");
        mac.update(domain);
        mac.update(data);
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct R2CredentialConfig {
    pub account_id: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

pub fn generate_r2_presigned_url(
    cfg: &R2CredentialConfig,
    method: &str,
    object_key: &str,
    amz_date_iso8601: &str,
    expires_secs: u64,
) -> Result<String, VaultError> {
    if amz_date_iso8601.len() < 8 {
        return Err(VaultError::MalformedR2Credential(
            "amz_date_iso8601 must be YYYYMMDDTHHMMSSZ".into(),
        ));
    }
    let date_stamp = &amz_date_iso8601[..8];
    let host = format!("{}.r2.cloudflarestorage.com", cfg.account_id);
    let clean_key = object_key.trim_start_matches('/');
    let canonical_uri = format!("/{}/{}", cfg.bucket, clean_key);
    let credential_scope = format!("{date_stamp}/auto/s3/aws4_request");
    let credential = format!("{}/{}", cfg.access_key_id, credential_scope);
    let ttl = expires_secs.clamp(60, 3600);

    let canonical_query = format!(
        "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential={}&X-Amz-Date={}&X-Amz-Expires={}&X-Amz-SignedHeaders=host",
        percent_encode_component(&credential),
        amz_date_iso8601,
        ttl
    );

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD"
    );
    let hashed_req = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let string_to_sign =
        format!("AWS4-HMAC-SHA256\n{amz_date_iso8601}\n{credential_scope}\n{hashed_req}");

    let k_date = hmac_sha256(
        format!("AWS4{}", cfg.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, b"auto");
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    Ok(format!(
        "https://{host}{canonical_uri}?{canonical_query}&X-Amz-Signature={signature}"
    ))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

pub fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn constant_time_token_eq(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).unwrap_u8() == 1
}

/// Converts Unix epoch milliseconds to exact AWS SigV4 UTC `YYYYMMDDTHHMMSSZ` (Howard Hinnant's civil calendar algorithm, zero external dependencies).
pub fn format_amz_date_utc(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };

    let hh = secs_of_day / 3600;
    let mm = (secs_of_day % 3600) / 60;
    let ss = secs_of_day % 60;

    format!("{year:04}{m:02}{d:02}T{hh:02}{mm:02}{ss:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_seal_and_open_roundtrip_and_aad_protection() {
        let vault = EnvelopeVault::from_master_secret("super-secret-cloudflare-kek-2026").unwrap();
        let rec = vault
            .seal_account(
                "acc-google-1",
                "Work Google Drive",
                AccountProvider::GoogleDrive,
                vec!["drive.file".into()],
                r#"{"refresh_token":"1//0g_secret_refresh_token"}"#,
                1000,
                Some(3600),
                10,
                1_000,
                [7u8; 32],
                [1u8; 12],
                [2u8; 12],
            )
            .unwrap();

        assert!(!rec.secret_ciphertext_b64.contains("refresh_token"));
        let opened = vault.open_secret(&rec).unwrap();
        assert_eq!(opened, r#"{"refresh_token":"1//0g_secret_refresh_token"}"#);

        let mut tampered = rec.clone();
        tampered.account_id = "acc-google-2".into();
        assert!(vault.open_secret(&tampered).is_err());
    }

    #[test]
    fn pool_skips_cooldown_resets_rolling_quota_and_verifies_mcp_share_tokens() {
        let vault = EnvelopeVault::from_master_secret("super-secret-cloudflare-kek-2026").unwrap();
        let mut acc_primary = vault
            .seal_account(
                "acc-1",
                "Primary Google",
                AccountProvider::Google,
                vec!["*".into()],
                "root-secret-1",
                1,
                Some(60),
                100,
                1_000,
                [3u8; 32],
                [4u8; 12],
                [5u8; 12],
            )
            .unwrap();
        acc_primary.apply_cooldown(40, false, 10_000); // Cooldown until 50_000

        let acc_backup = vault
            .seal_account(
                "acc-2",
                "Backup Google",
                AccountProvider::Google,
                vec!["*".into()],
                "root-secret-2",
                100,
                None,
                50,
                1_000,
                [6u8; 32],
                [7u8; 12],
                [8u8; 12],
            )
            .unwrap();

        let req = AcquireLeaseRequest {
            provider: AccountProvider::Google,
            scopes: vec!["gemini.generate".into()],
            task_id: Some("task-99".into()),
            object_key: None,
            ttl_secs: 600,
            preferred_account_label: None,
        };

        let pool = vec![acc_primary.clone(), acc_backup];
        let chosen = vault.select_pool_account(&pool, &req, 20_000).unwrap();
        assert_eq!(chosen.account_id, "acc-2");

        // After cooldown and rolling window expire, primary becomes available again!
        acc_primary.quota_used = 1;
        assert!(acc_primary.refresh_time_windows(70_000));
        assert_eq!(acc_primary.quota_used, 0);
        assert_eq!(acc_primary.cooldown_until_ms, None);

        // Scoped MCP Share Token verification
        let share = vault.mint_mcp_share_token(
            "tok-1",
            &CreateMcpShareTokenRequest {
                label: "External Claude Reader".into(),
                scopes: vec![McpTokenScope::NodesRead, McpTokenScope::TasksRead],
                ttl_secs: 300,
            },
            10_000,
        );
        let verified_scopes = vault
            .verify_mcp_share_token(&share.mcp_token, 20_000)
            .unwrap();
        assert_eq!(
            verified_scopes,
            vec![McpTokenScope::NodesRead, McpTokenScope::TasksRead]
        );
        assert!(vault
            .verify_mcp_share_token(&share.mcp_token, 999_999)
            .is_none());

        // Exact epoch conversion verification: 2026-11-27T03:15:42Z == 1795749342000 ms
        assert_eq!(format_amz_date_utc(1_795_749_342_000), "20261127T031542Z");
        assert_eq!(format_amz_date_utc(0), "19700101T000000Z");

        // Native Hub R2 snapshot ticket verification
        let sig = vault.sign_snapshot_ticket("PUT", "snapshots/Otter/latest.bundle.json", 50_000);
        assert!(vault.verify_snapshot_ticket(
            "PUT",
            "snapshots/Otter/latest.bundle.json",
            50_000,
            &sig,
            20_000
        ));
        assert!(!vault.verify_snapshot_ticket(
            "GET",
            "snapshots/Otter/latest.bundle.json",
            50_000,
            &sig,
            20_000
        ));
        assert!(!vault.verify_snapshot_ticket(
            "PUT",
            "snapshots/Otter/latest.bundle.json",
            50_000,
            &sig,
            50_001
        ));
    }
}
