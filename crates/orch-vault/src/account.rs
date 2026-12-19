use orch_protocol::{AccountProvider, AccountSummary};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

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

pub(super) fn next_reset(now_ms: u64, secs: u64) -> Option<u64> {
    now_ms.checked_add(secs.max(60).checked_mul(1000)?)
}

impl EncryptedAccountRecord {
    // Each seal wraps a fresh random DEK. Never fingerprint the user's secret.
    pub fn credential_revision(&self) -> String {
        hex::encode(Sha256::digest(self.wrapped_dek_b64.as_bytes()))
    }

    pub fn to_summary(&self) -> AccountSummary {
        AccountSummary {
            account_id: self.account_id.clone(),
            credential_revision: self.credential_revision(),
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

    /// Apply the same minimum on every rollover, including legacy zero windows.
    pub fn refresh_time_windows(&mut self, now_ms: u64) -> bool {
        let mut changed = false;
        if self.cooldown_until_ms.is_some_and(|cd| now_ms >= cd) {
            self.cooldown_until_ms = None;
            changed = true;
        }
        if self.quota_reset_at_ms.is_some_and(|at| now_ms >= at) {
            self.quota_used = 0;
            // A window beyond representable time cannot reset again.
            self.quota_reset_at_ms = self.quota_window_secs.and_then(|w| next_reset(now_ms, w));
            changed = true;
        }
        changed
    }

    /// Applies rate-limit cooldown or credential revocation status.
    pub fn apply_cooldown(&mut self, cooldown_secs: u64, mark_unhealthy: bool, now_ms: u64) {
        if mark_unhealthy {
            self.healthy = false;
        }
        if cooldown_secs > 0 {
            let until = now_ms.saturating_add(cooldown_secs.min(86_400) * 1000);
            self.cooldown_until_ms = self.cooldown_until_ms.max(Some(until));
        }
    }
}
