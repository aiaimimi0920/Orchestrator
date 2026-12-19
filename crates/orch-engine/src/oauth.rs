//! Shared lease policy. Hosts only handle the provider HTTP transport.
use crate::{
    account_change::AccountChange,
    resources::{zeroize_str, ZeroizingSecret},
    EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine,
};
use orch_protocol::*;
use orch_vault::percent_encode_component;
use serde::Deserialize;
use std::future::Future;

pub const GOOGLE_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
pub const INVALID_REPLY: &str = "invalid Google OAuth response";
const MAX_REPLY: usize = 64 * 1024;

/// Both hosts must see EOF, not just a parseable prefix. Allocate only
/// after checking the byte count, even for a single large JS chunk.
pub struct GoogleReply(Vec<u8>);

impl GoogleReply {
    pub fn new(content_type: Option<&str>, length: Option<u64>) -> Result<Self, &'static str> {
        let mime = content_type
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim();
        if !mime.eq_ignore_ascii_case("application/json")
            || length.is_some_and(|n| n > MAX_REPLY as u64)
        {
            return Err(INVALID_REPLY);
        }
        Ok(Self(Vec::new()))
    }

    pub fn append(&mut self, len: usize) -> Result<&mut [u8], &'static str> {
        let offset = self.0.len();
        if len > MAX_REPLY - offset {
            return Err(INVALID_REPLY);
        }
        self.0.resize(offset + len, 0);
        Ok(&mut self.0[offset..])
    }

    pub fn finish(self) -> Result<GoogleToken, String> {
        serde_json::from_slice(&self.0).map_err(|_| INVALID_REPLY.into())
    }
}

#[derive(Deserialize)]
struct GoogleOAuthSecret {
    client_id: String,
    client_secret: String,
    refresh_token: String,
}

impl Drop for GoogleOAuthSecret {
    fn drop(&mut self) {
        zeroize_str(&mut self.client_id);
        zeroize_str(&mut self.client_secret);
        zeroize_str(&mut self.refresh_token);
    }
}

#[derive(Deserialize)]
pub struct GoogleToken {
    access_token: String,
    expires_in: u64,
    token_type: String,
    error: Option<serde::de::IgnoredAny>,
}

/// Existing opaque account secrets issue internal scoped tokens. JSON is an
/// explicit OAuth configuration, never a fallback to an internal credential.
pub(super) fn google_form(provider: &AccountProvider, raw: &str) -> Result<Option<String>, String> {
    if !matches!(
        provider,
        AccountProvider::Google | AccountProvider::GoogleDrive
    ) || !raw.trim_start().starts_with(['{', '['])
    {
        return Ok(None);
    }
    let oauth: GoogleOAuthSecret =
        serde_json::from_str(raw).map_err(|_| "invalid Google OAuth configuration")?;
    if [&oauth.client_id, &oauth.client_secret, &oauth.refresh_token]
        .iter()
        .any(|s| s.trim().is_empty())
    {
        return Err("incomplete Google OAuth configuration".into());
    }
    Ok(Some(format!(
        "client_id={}&client_secret={}&refresh_token={}&grant_type=refresh_token",
        percent_encode_component(&oauth.client_id),
        percent_encode_component(&oauth.client_secret),
        percent_encode_component(&oauth.refresh_token),
    )))
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub async fn acquire_http_lease<F: Future<Output = Result<GoogleToken, String>>>(
        &self,
        req: AcquireLeaseRequest,
        refresh: impl FnOnce(String) -> F,
    ) -> Result<ShortLivedLeaseGrant, String> {
        if !matches!(
            req.provider,
            AccountProvider::Google | AccountProvider::GoogleDrive
        ) {
            return self.acquire_lease_sync(req);
        }
        let start = self.clock.now_ms();
        let pool = self.storage.list_accounts(Some(&req.provider))?;
        let selected = self
            .vault
            .select_pool_account(&pool, &req, start)
            .map_err(|e| e.to_string())?;
        let raw = ZeroizingSecret(
            self.vault
                .open_secret(selected)
                .map_err(|e| e.to_string())?,
        );
        let Some(form) = google_form(&req.provider, &raw)? else {
            return self.issue_sync_grant(selected, req, start, &raw);
        };
        drop(raw);
        let token = refresh(form).await?;
        let now = self.clock.now_ms();
        // Never extend a short provider lifetime to meet a local minimum.
        let expires_at_ms = start
            .checked_add(token.expires_in.min(7200) * 1000)
            .ok_or(INVALID_REPLY)?;
        if now < start
            || expires_at_ms <= now
            || !token.token_type.eq_ignore_ascii_case("Bearer")
            || token.error.is_some()
            || token.access_token.is_empty()
            || token.access_token.len() > 8192
            || !token.access_token.bytes().all(|c| c.is_ascii_graphic())
        {
            return Err("invalid or expired Google access token".into());
        }
        // The network await may overlap another grant, revocation, cooldown,
        // or a new secret under the same account id. Never switch accounts.
        let current = self
            .storage
            .get_account(&selected.account_id)?
            .ok_or("account removed during OAuth refresh")?;
        if current.wrapped_dek_b64 != selected.wrapped_dek_b64
            || current.secret_ciphertext_b64 != selected.secret_ciphertext_b64
        {
            return Err("account replaced during OAuth refresh".into());
        }
        self.vault
            .select_pool_account(std::slice::from_ref(&current), &req, now)
            .map_err(|e| e.to_string())?;
        let grant = ShortLivedLeaseGrant {
            lease_id: format!("lease_{}", self.clock.random_hex(8)),
            account_id: current.account_id.clone(),
            provider: req.provider,
            scopes: req.scopes,
            credential_kind: IssuedCredentialKind::OAuthAccessToken,
            credential_value: token.access_token,
            expires_at_ms,
        };
        self.storage.apply_account_change(
            AccountChange::new(&current, now).charge(&grant, req.task_id.as_deref()),
        )?;
        Ok(grant)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_bounds_apply_to_the_whole_stream_and_not_just_json() {
        let new = || GoogleReply::new(Some("application/json; charset=UTF-8"), None).unwrap();
        assert!(GoogleReply::new(None, None).is_err());
        assert!(GoogleReply::new(Some("text/html"), None).is_err());
        assert!(GoogleReply::new(Some("application/json"), Some(MAX_REPLY as u64 + 1)).is_err());
        let valid = br#"{"access_token":"value","token_type":"Bearer","expires_in":60}"#;
        let mut reply = new();
        reply.append(valid.len()).unwrap().copy_from_slice(valid);
        reply.append(MAX_REPLY - valid.len()).unwrap().fill(b' ');
        assert!(reply.append(1).is_err());
        assert!(reply.append(usize::MAX).is_err());
        assert!(reply.finish().is_ok());
        for invalid in [
            b"{\xff}".as_slice(),
            br#"{"access_token":"x","expires_in":60}"#,
            br#"{"access_token":"x","access_token":"y","token_type":"Bearer","expires_in":60}"#,
        ] {
            let mut reply = new();
            reply
                .append(invalid.len())
                .unwrap()
                .copy_from_slice(invalid);
            assert!(reply.finish().is_err());
        }
    }
}
