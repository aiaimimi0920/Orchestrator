use crate::{
    account_change::AccountChange, EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine,
};
use orch_protocol::*;
use orch_vault::{format_amz_date_utc, generate_r2_presigned_url, R2CredentialConfig};

pub(super) fn zeroize_str(secret: &mut str) {
    // SAFETY: Filling valid UTF-8 bytes with ASCII NUL (0x00) preserves valid UTF-8.
    unsafe {
        secret.as_bytes_mut().fill(0);
    }
    std::hint::black_box(secret);
}

/// Zeroizes decrypted secret plaintext on drop, including on early error returns.
pub(super) struct ZeroizingSecret(pub(super) String);

impl std::ops::Deref for ZeroizingSecret {
    type Target = str;
    fn deref(&self) -> &str {
        &self.0
    }
}

impl Drop for ZeroizingSecret {
    fn drop(&mut self) {
        zeroize_str(&mut self.0);
    }
}

/// Local-only binding between a snapshot read and its subsequent writes.
pub(super) struct AccountGeneration {
    id: String,
    revision: String,
}

impl AccountGeneration {
    fn of(account: &orch_vault::EncryptedAccountRecord) -> Self {
        Self {
            id: account.account_id.clone(),
            revision: account.credential_revision(),
        }
    }
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn remove_account(&self, account_id: &str) -> Result<bool, String> {
        self.storage.delete_account(account_id, None)
    }

    pub fn mint_hub_snapshot_ticket_path(
        &self,
        method: &str,
        object_key: &str,
        ttl_secs: u64,
    ) -> (String, u64) {
        let now = self.clock.now_ms();
        let clean_key = object_key.trim_start_matches('/');
        let exp = now + ttl_secs.clamp(60, 3600) * 1000;
        let m = method.to_ascii_uppercase();
        let sig = self.vault.sign_snapshot_ticket(&m, clean_key, exp);
        let path = orch_vault::encode_object_path(clean_key);
        (
            format!("/v1/snapshots/{path}?method={m}&exp={exp}&sig={sig}"),
            exp,
        )
    }

    pub fn verify_hub_snapshot_ticket(
        &self,
        method: &str,
        object_key: &str,
        exp_ms: u64,
        sig: &str,
    ) -> bool {
        self.vault
            .verify_snapshot_ticket(method, object_key, exp_ms, sig, self.clock.now_ms())
    }

    pub fn register_account(&self, req: RegisterAccountRequest) -> Result<AccountSummary, String> {
        let now = self.clock.now_ms();
        let sealed = self.prepare_account(req, now)?;
        if !self.storage.write_account(&sealed, now, false)? {
            return Err("account registration not applied".into());
        }
        Ok(sealed.to_summary())
    }

    pub(super) fn prepare_account(
        &self,
        req: RegisterAccountRequest,
        now: u64,
    ) -> Result<orch_vault::EncryptedAccountRecord, String> {
        if req.account_id.trim().is_empty() || req.secret_payload.trim().is_empty() {
            return Err("account id and secret are required".into());
        }
        crate::oauth::google_form(&req.provider, &req.secret_payload)?;
        if req.provider == AccountProvider::Cloudflare {
            R2CredentialConfig::parse(&req.secret_payload).map_err(|e| e.to_string())?;
        }
        let mut dek = [0u8; 32];
        let mut dek_nonce = [0u8; 12];
        let mut sec_nonce = [0u8; 12];
        self.clock.fill_entropy(&mut dek);
        self.clock.fill_entropy(&mut dek_nonce);
        self.clock.fill_entropy(&mut sec_nonce);

        self.vault
            .seal_account(
                &req.account_id,
                &req.label,
                req.provider,
                req.scopes,
                &req.secret_payload,
                req.quota_limit,
                req.quota_window_secs,
                req.priority,
                now,
                dek,
                dek_nonce,
                sec_nonce,
            )
            .map_err(|e| e.to_string())
    }

    pub fn report_cooldown(
        &self,
        req: ReportAccountCooldownRequest,
    ) -> Result<AccountSummary, String> {
        let now = self.clock.now_ms();
        let Some(acc) = self.storage.get_account(&req.account_id)? else {
            return Err(format!("account '{}' not found", req.account_id));
        };
        let mut change = AccountChange::new(&acc, now);
        change
            .replacement
            .apply_cooldown(req.cooldown_secs, req.mark_unhealthy, now);
        let summary = change.replacement.to_summary();
        self.storage.apply_account_change(change)?;
        Ok(summary)
    }

    pub fn acquire_lease_sync(
        &self,
        req: AcquireLeaseRequest,
    ) -> Result<ShortLivedLeaseGrant, String> {
        self.acquire_lease_for_account(req, None)
            .map(|(grant, _)| grant)
    }

    pub(super) fn acquire_lease_for_account(
        &self,
        req: AcquireLeaseRequest,
        expected: Option<&AccountGeneration>,
    ) -> Result<(ShortLivedLeaseGrant, AccountGeneration), String> {
        let now = self.clock.now_ms();
        let pool = match expected {
            Some(binding) => self.storage.get_account(&binding.id)?.into_iter().collect(),
            None => self.storage.list_accounts(Some(&req.provider))?,
        };
        let selected = self
            .vault
            .select_pool_account(&pool, &req, now)
            .map_err(|e| e.to_string())?;
        let generation = AccountGeneration::of(selected);
        if expected
            .is_some_and(|old| old.id != generation.id || old.revision != generation.revision)
        {
            return Err("snapshot account changed during delivery".into());
        }
        // Even internal grants must authenticate the stored envelope before
        // signing or charging. An incorrect restore key is not a usable account.
        let raw = ZeroizingSecret(
            self.vault
                .open_secret(selected)
                .map_err(|e| e.to_string())?,
        );
        if crate::oauth::google_form(&req.provider, &raw)?.is_some() {
            return Err("Google OAuth refresh requires the HTTP lease endpoint".into());
        }
        self.issue_sync_grant(selected, req, now, &raw)
            .map(|grant| (grant, generation))
    }

    pub(super) fn issue_sync_grant(
        &self,
        selected: &orch_vault::EncryptedAccountRecord,
        req: AcquireLeaseRequest,
        now: u64,
        secret_raw: &str,
    ) -> Result<ShortLivedLeaseGrant, String> {
        let lease_id = format!("lease_{}", self.clock.random_hex(8));

        let grant = if let (AccountProvider::Cloudflare, Some(key)) =
            (&req.provider, req.object_key.as_deref())
        {
            let r2_cfg = R2CredentialConfig::parse(secret_raw)
                .map_err(|e| e.to_string())?
                .ok_or("object lease requires R2 credentials")?;
            let method = req.snapshot_method().ok_or("expected one snapshot scope")?;
            // Dynamic live UTC `X-Amz-Date` derived from `now`!
            let amz_date = format_amz_date_utc(now);
            let physical = self
                .snapshot_workspace
                .as_deref()
                .map(|ws| crate::workspace_object_key(ws, key))
                .transpose()?;
            let url = generate_r2_presigned_url(
                &r2_cfg,
                method,
                physical.as_deref().unwrap_or(key),
                &amz_date,
                req.ttl_secs,
            )
            .map_err(|e| e.to_string())?;
            ShortLivedLeaseGrant {
                lease_id,
                account_id: selected.account_id.clone(),
                provider: AccountProvider::Cloudflare,
                scopes: req.scopes.clone(),
                credential_kind: if method == "PUT" {
                    IssuedCredentialKind::PresignedUploadUrl
                } else {
                    IssuedCredentialKind::PresignedDownloadUrl
                },
                credential_value: url,
                expires_at_ms: now + req.ttl_secs.clamp(60, 3600) * 1000,
            }
        } else {
            self.vault
                .mint_scoped_lease_token(&lease_id, selected, &req, now)
        };

        self.storage.apply_account_change(
            AccountChange::new(selected, now).charge(&grant, req.task_id.as_deref()),
        )?;
        Ok(grant)
    }

    /// No R2 account is a supported zero-config deployment; a vault/storage failure is not.
    pub(super) fn auto_snapshot_reader(
        &self,
        req: AcquireLeaseRequest,
        live: bool,
    ) -> Result<Option<(ShortLivedLeaseGrant, AccountGeneration)>, String> {
        let mut pool = self.storage.list_accounts(Some(&req.provider))?;
        let now = self.clock.now_ms();
        let mut selection = req.clone();
        // Selection checks the union of permissions. The actual GET and PUT
        // are issued as separate, single-scope grants.
        selection.object_key = None;
        if live {
            selection.scopes.push("snapshot:write".into());
        }
        loop {
            let chosen = match self.vault.select_pool_account(&pool, &selection, now) {
                Ok(chosen) => chosen,
                Err(orch_vault::VaultError::NoAvailableAccount(_)) => return Ok(None),
                Err(err) => return Err(err.to_string()),
            };
            let id = chosen.account_id.clone();
            let raw = ZeroizingSecret(self.vault.open_secret(chosen).map_err(|e| e.to_string())?);
            if R2CredentialConfig::parse(&raw)
                .map_err(|e| e.to_string())?
                .is_some()
            {
                let single = std::slice::from_ref(chosen);
                let verified = self
                    .vault
                    .select_pool_account(single, &req, now)
                    .map_err(|e| e.to_string())?;
                let binding = AccountGeneration::of(verified);
                let grant = self.issue_sync_grant(verified, req, now, &raw)?;
                return Ok(Some((grant, binding)));
            }
            // A generic Cloudflare token is not a snapshot URL; do not charge a lease for it.
            pool.retain(|acc| acc.account_id != id);
        }
    }
}
