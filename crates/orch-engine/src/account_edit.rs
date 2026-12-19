//! Interactive administration must use the credential generation the user saw.
//! A lease may consume quota during confirmation. Retain the current counters
//! when rotating, then compare the entire record again at the commit point.
use crate::{
    account_change::AccountChange, EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine,
};
use orch_protocol::{AccountEdit, AccountEditReceipt, RegisterAccountRequest};
use orch_vault::EncryptedAccountRecord;

pub enum AccountEditError {
    Invalid,
    Conflict,
    Storage,
}

impl AccountEditError {
    pub fn response(&self) -> (u16, &'static str) {
        match self {
            Self::Invalid => (400, "invalid account operation or credential"),
            Self::Conflict => (409, "account changed; refresh and confirm again"),
            Self::Storage => (500, "account operation unavailable"),
        }
    }
}

use AccountEditError::{Conflict, Invalid, Storage};

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    fn observed_account(
        &self,
        id: &str,
        revision: &str,
    ) -> Result<EncryptedAccountRecord, AccountEditError> {
        if id.trim().is_empty()
            || revision.len() != 64
            || !revision
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Err(Invalid);
        }
        let acc = self
            .storage
            .get_account(id)
            .map_err(|_| Storage)?
            .ok_or(Conflict)?;
        if acc.account_id != id {
            return Err(Storage);
        }
        if acc.credential_revision() != revision {
            return Err(Conflict);
        }
        Ok(acc)
    }

    pub fn edit_account(&self, edit: AccountEdit) -> Result<AccountEditReceipt, AccountEditError> {
        let now = self.clock.now_ms();
        match edit {
            AccountEdit::Create { account } => {
                let sealed = self.prepare_account(account, now).map_err(|_| Invalid)?;
                if !self
                    .storage
                    .write_account(&sealed, now, true)
                    .map_err(|_| Storage)?
                {
                    return Err(Conflict);
                }
                Ok(AccountEditReceipt::Create(sealed.to_summary()))
            }
            AccountEdit::Rotate {
                account_id,
                provider,
                expected_revision,
                secret_payload,
            } => {
                let acc = self.observed_account(&account_id, &expected_revision)?;
                if acc.provider != provider {
                    return Err(Invalid);
                }
                let sealed = self
                    .prepare_account(
                        RegisterAccountRequest {
                            account_id,
                            provider,
                            secret_payload,
                            label: acc.label.clone(),
                            scopes: acc.scopes.clone(),
                            quota_limit: acc.quota_limit,
                            quota_window_secs: acc.quota_window_secs,
                            priority: acc.priority,
                        },
                        now,
                    )
                    .map_err(|_| Invalid)?;
                let mut change = AccountChange::new(&acc, now);
                let next = &mut change.replacement;
                next.wrapped_dek_b64 = sealed.wrapped_dek_b64;
                next.dek_nonce_b64 = sealed.dek_nonce_b64;
                next.secret_ciphertext_b64 = sealed.secret_ciphertext_b64;
                next.secret_nonce_b64 = sealed.secret_nonce_b64;
                next.healthy = true;
                let receipt = AccountEditReceipt::Rotate(next.to_summary());
                if !self
                    .storage
                    .compare_account_change(change)
                    .map_err(|_| Storage)?
                {
                    return Err(Conflict);
                }
                Ok(receipt)
            }
            AccountEdit::Remove {
                account_id,
                expected_revision,
            } => {
                let acc = self.observed_account(&account_id, &expected_revision)?;
                let removed = self
                    .storage
                    .delete_account(&account_id, Some(&acc.wrapped_dek_b64))
                    .map_err(|_| Storage)?;
                if !removed {
                    return Err(Conflict);
                }
                Ok(AccountEditReceipt::Remove {
                    account_id,
                    credential_revision: expected_revision,
                    removed,
                })
            }
            AccountEdit::Cooldown {
                account_id,
                expected_revision,
                cooldown_secs,
            } => {
                if !(1..=86_400).contains(&cooldown_secs) {
                    return Err(Invalid);
                }
                let acc = self.observed_account(&account_id, &expected_revision)?;
                let mut change = AccountChange::new(&acc, now);
                change.replacement.apply_cooldown(cooldown_secs, false, now);
                let receipt = AccountEditReceipt::Cooldown(change.replacement.to_summary());
                if !self
                    .storage
                    .compare_account_change(change)
                    .map_err(|_| Storage)?
                {
                    return Err(Conflict);
                }
                Ok(receipt)
            }
        }
    }
}
