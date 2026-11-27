use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_vault::{
    constant_time_token_eq, format_amz_date_utc, generate_r2_presigned_url, R2CredentialConfig,
};

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn create_mcp_share_token(
        &self,
        req: CreateMcpShareTokenRequest,
    ) -> CreateMcpShareTokenResponse {
        let tid = format!("mcp_{}", self.clock.random_hex(8));
        self.vault
            .mint_mcp_share_token(&tid, &req, self.clock.now_ms())
    }

    pub fn verify_mcp_bearer(
        &self,
        provided_token: &str,
        admin_token: &str,
    ) -> Option<Vec<McpTokenScope>> {
        if constant_time_token_eq(provided_token, admin_token) {
            return Some(vec![McpTokenScope::Admin]);
        }
        self.vault
            .verify_mcp_share_token(provided_token, self.clock.now_ms())
    }

    pub fn remove_account(&self, account_id: &str) -> Result<bool, String> {
        self.storage.delete_account(account_id)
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
        (
            format!("/v1/snapshots/{clean_key}?method={m}&exp={exp}&sig={sig}"),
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

    pub fn commit_oauth_access_token_lease(
        &self,
        account_id: &str,
        req: AcquireLeaseRequest,
        access_token: String,
        expires_in_secs: u64,
    ) -> Result<ShortLivedLeaseGrant, String> {
        let now = self.clock.now_ms();
        let Some(mut acc) = self.storage.get_account(account_id)? else {
            return Err(format!("account '{account_id}' not found"));
        };
        acc.refresh_time_windows(now);
        acc.quota_used = acc.quota_used.saturating_add(1);
        let grant = ShortLivedLeaseGrant {
            lease_id: format!("lease_{}", self.clock.random_hex(8)),
            account_id: account_id.to_string(),
            provider: req.provider,
            scopes: req.scopes,
            credential_kind: IssuedCredentialKind::OAuthAccessToken,
            credential_value: access_token,
            expires_at_ms: now + expires_in_secs.clamp(60, 7200) * 1000,
        };
        self.storage.upsert_account(&acc, now)?;
        self.storage
            .record_lease_audit(&grant, req.task_id.as_deref(), now)?;
        Ok(grant)
    }

    pub fn register_account(&self, req: RegisterAccountRequest) -> Result<AccountSummary, String> {
        let now = self.clock.now_ms();
        let mut dek = [0u8; 32];
        let mut dek_nonce = [0u8; 12];
        let mut sec_nonce = [0u8; 12];
        self.clock.fill_entropy(&mut dek);
        self.clock.fill_entropy(&mut dek_nonce);
        self.clock.fill_entropy(&mut sec_nonce);

        let sealed = self
            .vault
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
            .map_err(|e| e.to_string())?;
        let summary = sealed.to_summary();
        self.storage.upsert_account(&sealed, now)?;
        Ok(summary)
    }

    pub fn report_cooldown(
        &self,
        req: ReportAccountCooldownRequest,
    ) -> Result<AccountSummary, String> {
        let now = self.clock.now_ms();
        let Some(mut acc) = self.storage.get_account(&req.account_id)? else {
            return Err(format!("account '{}' not found", req.account_id));
        };
        acc.refresh_time_windows(now);
        acc.apply_cooldown(req.cooldown_secs, req.mark_unhealthy, now);
        let summary = acc.to_summary();
        self.storage.upsert_account(&acc, now)?;
        Ok(summary)
    }

    pub fn acquire_lease_sync(
        &self,
        req: AcquireLeaseRequest,
    ) -> Result<ShortLivedLeaseGrant, String> {
        self.acquire_lease_for_account(req, None)
    }

    pub(super) fn acquire_lease_for_account(
        &self,
        req: AcquireLeaseRequest,
        account_id: Option<&str>,
    ) -> Result<ShortLivedLeaseGrant, String> {
        let now = self.clock.now_ms();
        let mut pool = match account_id {
            Some(id) => self.storage.get_account(id)?.into_iter().collect(),
            None => self.storage.list_accounts(Some(&req.provider))?,
        };
        for acc in &mut pool {
            acc.refresh_time_windows(now);
        }
        let selected_id = self
            .vault
            .select_pool_account(&pool, &req, now)
            .map_err(|e| e.to_string())?
            .account_id
            .clone();

        let idx = pool
            .iter()
            .position(|a| a.account_id == selected_id)
            .expect("selected exists");
        let lease_id = format!("lease_{}", self.clock.random_hex(8));

        let grant = if req.provider == AccountProvider::Cloudflare && req.object_key.is_some() {
            let secret_raw = self
                .vault
                .open_secret(&pool[idx])
                .map_err(|e| e.to_string())?;
            if let Ok(r2_cfg) = serde_json::from_str::<R2CredentialConfig>(&secret_raw) {
                let method = if req
                    .scopes
                    .iter()
                    .any(|s| s.contains("write") || s.contains("put"))
                {
                    "PUT"
                } else {
                    "GET"
                };
                // Dynamic live UTC `X-Amz-Date` derived from `now`!
                let amz_date = format_amz_date_utc(now);
                let url = generate_r2_presigned_url(
                    &r2_cfg,
                    method,
                    req.object_key.as_deref().unwrap_or("snapshots/blob.json"),
                    &amz_date,
                    req.ttl_secs,
                )
                .map_err(|e| e.to_string())?;
                ShortLivedLeaseGrant {
                    lease_id,
                    account_id: pool[idx].account_id.clone(),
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
                    .mint_scoped_lease_token(&lease_id, &pool[idx], &req, now)
            }
        } else {
            self.vault
                .mint_scoped_lease_token(&lease_id, &pool[idx], &req, now)
        };

        pool[idx].quota_used = pool[idx].quota_used.saturating_add(1);
        self.storage.upsert_account(&pool[idx], now)?;
        self.storage
            .record_lease_audit(&grant, req.task_id.as_deref(), now)?;
        Ok(grant)
    }

    /// No R2 account is a supported zero-config deployment; a vault/storage failure is not.
    pub(super) fn auto_snapshot_reader(
        &self,
        req: AcquireLeaseRequest,
        live: bool,
    ) -> Result<Option<ShortLivedLeaseGrant>, String> {
        let mut pool = self.storage.list_accounts(Some(&req.provider))?;
        let now = self.clock.now_ms();
        let mut selection = req.clone();
        if live {
            selection.scopes.push("snapshot:write".into());
        }
        for acc in &mut pool {
            acc.refresh_time_windows(now);
        }
        loop {
            let Ok(chosen) = self.vault.select_pool_account(&pool, &selection, now) else {
                return Ok(None);
            };
            let id = chosen.account_id.clone();
            let raw = self.vault.open_secret(chosen).map_err(|e| e.to_string())?;
            if serde_json::from_str::<R2CredentialConfig>(&raw).is_ok() {
                return self.acquire_lease_for_account(req, Some(&id)).map(Some);
            }
            // A generic Cloudflare token is not a snapshot URL; do not charge a lease for it.
            pool.retain(|acc| acc.account_id != id);
        }
    }
}
