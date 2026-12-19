//! Envelope-Encrypted Credential Vault, Cooldown/Quota Pool Router,
//! AWS SigV4 R2 Presigner, and Scoped MCP Share Token Signer.

use aes_gcm::aead::{Aead, AeadInPlace, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use orch_protocol::{AccountProvider, AcquireLeaseRequest};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use thiserror::Error;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("invalid master key material")]
    InvalidMasterKey,
    #[error("quota window exceeds supported time range")]
    InvalidQuotaWindow,
    #[error("expected explicit lease scopes and an unambiguous object operation")]
    InvalidLeaseScopes,
    #[error("envelope encryption failure")]
    EncryptionFailed,
    #[error("envelope decryption failure (tampered ciphertext or wrong KEK/AAD)")]
    DecryptionFailed,
    #[error("no eligible healthy account in pool for provider {0:?}")]
    NoAvailableAccount(AccountProvider),
    #[error("malformed R2 secret json: {0}")]
    MalformedR2Credential(String),
}

mod account;
mod r2;
mod resident;
#[cfg(test)]
mod tests;
mod tokens;

pub use account::EncryptedAccountRecord;
pub use r2::{generate_r2_presigned_url, R2CredentialConfig};
pub use resident::{AttemptGrant, AttemptGrant as ResidentGrant};
pub use tokens::*;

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

    /// Proof for the Native database binding. The persisted proof is never
    /// itself used as a signing key.
    pub fn native_binding_proof(&self, id: &str) -> String {
        self.sign_domain_tag(b"orchestrator.native.binding.v1:", id.as_bytes())
    }

    /// Dedicated offline archive domain; bind the entire canonical manifest.
    pub fn native_backup_proof(&self, manifest: &[u8]) -> String {
        self.sign_domain_tag(b"orchestrator.native.backup.v1:", manifest)
    }

    /// Scope bearer tokens and snapshot tickets to one Hub. Do not change
    /// the envelope KEK: pre-binding encrypted accounts remain readable.
    pub fn scope_native_signatures(&mut self, id: &str) {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.mac_key).expect("fixed HMAC key");
        mac.update(b"orchestrator.native.signatures.v1:");
        mac.update(id.as_bytes());
        self.mac_key.copy_from_slice(&mac.finalize().into_bytes());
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

        let mut wrapped = [0u8; 48];
        wrapped[..32].copy_from_slice(&dek);
        dek.fill(0);
        std::hint::black_box(&dek);
        let tag = self
            .kek_cipher
            .encrypt_in_place_detached(
                Nonce::from_slice(&dek_nonce),
                account_id.as_bytes(),
                &mut wrapped[..32],
            )
            .map_err(|_| {
                wrapped.fill(0);
                std::hint::black_box(&wrapped);
                VaultError::EncryptionFailed
            })?;
        wrapped[32..].copy_from_slice(&tag);

        let quota_reset_at_ms = quota_window_secs
            .map(|w| account::next_reset(now_ms, w).ok_or(VaultError::InvalidQuotaWindow))
            .transpose()?;

        Ok(EncryptedAccountRecord {
            account_id: account_id.to_string(),
            label: label.to_string(),
            provider,
            scopes,
            wrapped_dek_b64: URL_SAFE_NO_PAD.encode(wrapped),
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
        if record.wrapped_dek_b64.len() != 64
            || record.dek_nonce_b64.len() != 16
            || record.secret_nonce_b64.len() != 16
        {
            return Err(VaultError::DecryptionFailed);
        }
        let mut wrapped_dek = [0u8; 52];
        let mut dek_nonce = [0u8; 16];
        let mut secret_nonce = [0u8; 16];
        if URL_SAFE_NO_PAD.decode_slice(&record.wrapped_dek_b64, &mut wrapped_dek) != Ok(48)
            || URL_SAFE_NO_PAD.decode_slice(&record.dek_nonce_b64, &mut dek_nonce) != Ok(12)
            || URL_SAFE_NO_PAD.decode_slice(&record.secret_nonce_b64, &mut secret_nonce) != Ok(12)
        {
            return Err(VaultError::DecryptionFailed);
        }
        let mut secret_buf = URL_SAFE_NO_PAD
            .decode(&record.secret_ciphertext_b64)
            .map_err(|_| VaultError::DecryptionFailed)?;

        let (dek_bytes, dek_tag) = wrapped_dek[..48].split_at_mut(32);
        if self
            .kek_cipher
            .decrypt_in_place_detached(
                Nonce::from_slice(&dek_nonce[..12]),
                record.account_id.as_bytes(),
                dek_bytes,
                Tag::from_slice(dek_tag),
            )
            .is_err()
        {
            dek_bytes.fill(0);
            std::hint::black_box(&dek_bytes);
            return Err(VaultError::DecryptionFailed);
        }

        let data_cipher_res = Aes256Gcm::new_from_slice(dek_bytes);
        dek_bytes.fill(0);
        std::hint::black_box(&dek_bytes);
        let data_cipher = data_cipher_res.map_err(|_| VaultError::DecryptionFailed)?;
        if data_cipher
            .decrypt_in_place(
                Nonce::from_slice(&secret_nonce[..12]),
                record.account_id.as_bytes(),
                &mut secret_buf,
            )
            .is_err()
        {
            secret_buf.fill(0);
            std::hint::black_box(&secret_buf);
            return Err(VaultError::DecryptionFailed);
        }

        String::from_utf8(secret_buf).map_err(|e| {
            let mut bad = e.into_bytes();
            bad.fill(0);
            std::hint::black_box(&bad);
            VaultError::DecryptionFailed
        })
    }

    pub fn select_pool_account<'a>(
        &self,
        pool: &'a [EncryptedAccountRecord],
        req: &AcquireLeaseRequest,
        now_ms: u64,
    ) -> Result<&'a EncryptedAccountRecord, VaultError> {
        if req.scopes.is_empty()
            || req.scopes.iter().any(|s| {
                s.is_empty() || s == "*" || s.trim() != s || s.chars().any(char::is_control)
            })
            || (req.object_key.is_some()
                && (req.provider != AccountProvider::Cloudflare || req.snapshot_method().is_none()))
        {
            return Err(VaultError::InvalidLeaseScopes);
        }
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
}
