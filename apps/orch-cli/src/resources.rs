use crate::transport::{hub_json, print_value, Hub};
use anyhow::{ensure, Context, Result};
use orch_protocol::{
    latest_snapshot_key, valid_node_id, valid_task_id, AccountEdit, AccountEditReceipt,
    AccountSummary, ReportAccountCooldownRequest,
};
use reqwest::Url;
use serde_json::json;

const UNCONFIRMED: &str = "resource change unconfirmed; refresh and verify before retrying";

pub fn check_task_id(id: &str) -> Result<()> {
    ensure!(valid_task_id(id), "invalid task id");
    Ok(())
}

impl Hub {
    pub fn snapshot_url(&self, project: &str) -> Result<(Url, String)> {
        let key = latest_snapshot_key(project).map_err(anyhow::Error::msg)?;
        let mut url = Url::parse(&format!("{}/v1/snapshots", self.base))?;
        url.path_segments_mut()
            .expect("HTTP URL")
            .extend(key.split('/'));
        Ok((url, key))
    }

    pub async fn remove_node(&self, id: &str) -> Result<()> {
        let token = self.rest_token()?;
        ensure!(valid_node_id(id), "invalid node id");
        let mut url = Url::parse(&format!("{}/v1/nodes", self.base))?;
        url.path_segments_mut().expect("HTTP URL").push(id);
        let receipt = hub_json(self.client.delete(url).bearer_auth(token))
            .await
            .context(UNCONFIRMED)?;
        ensure!(
            receipt["node_id"] == id && receipt["removed"].is_boolean(),
            UNCONFIRMED
        );
        ensure!(
            receipt["removed"] == true,
            "node not found; nothing removed"
        );
        print_value(&json!({"node_id":id,"removed":true}))
    }

    pub async fn edit_account(&self, id: &str, cooldown: Option<u64>) -> Result<()> {
        if let Some(secs) = cooldown.filter(|_| self.prefer_mcp) {
            // AccountsLease does not imply AccountsRead. Do not elevate or
            // silently switch to the administrative REST route.
            let result = self
                .call(
                    "accounts_report_cooldown",
                    serde_json::to_value(ReportAccountCooldownRequest {
                        account_id: id.into(),
                        cooldown_secs: secs,
                        mark_unhealthy: false,
                        reason: Some("CLI manual cooldown".into()),
                    })?,
                )
                .await
                .context(UNCONFIRMED)?;
            ensure!(
                result["account_id"] == id
                    && result["cooldown_until_ms"].as_u64().is_some_and(|t| t > 0),
                UNCONFIRMED
            );
            return print_value(&result);
        }
        let token = self.rest_token()?;
        let list = hub_json(
            self.client
                .get(format!("{}/v1/accounts", self.base))
                .bearer_auth(token),
        )
        .await?;
        let rows: Vec<AccountSummary> = serde_json::from_value(list).map_err(|_| {
            anyhow::anyhow!("invalid account list; upgrade or verify Hub before editing")
        })?;
        let mut found = rows.into_iter().filter(|r| r.account_id == id);
        let account = found.next().context("account not found; nothing changed")?;
        let rev = account.credential_revision;
        ensure!(
            found.next().is_none()
                && rev.len() == 64
                && rev
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
            "missing or ambiguous account version"
        );
        let edit = match cooldown {
            Some(secs) => AccountEdit::Cooldown {
                account_id: id.into(),
                expected_revision: rev.clone(),
                cooldown_secs: secs,
            },
            None => AccountEdit::Remove {
                account_id: id.into(),
                expected_revision: rev.clone(),
            },
        };
        let result = hub_json(
            self.client
                .post(format!("{}/v1/account-changes", self.base))
                .bearer_auth(token)
                .json(&edit),
        )
        .await
        .context(UNCONFIRMED)?;
        let receipt: AccountEditReceipt =
            serde_json::from_value(result).map_err(|_| anyhow::anyhow!(UNCONFIRMED))?;
        match &receipt {
            AccountEditReceipt::Cooldown(row)
                if cooldown.is_some()
                    && row.account_id == id
                    && row.credential_revision == rev
                    && row.cooldown_until_ms.is_some_and(|t| t > 0) => {}
            AccountEditReceipt::Remove {
                account_id,
                credential_revision,
                removed: true,
            } if cooldown.is_none() && account_id == id && credential_revision == &rev => (),
            _ => anyhow::bail!(UNCONFIRMED),
        }
        print_value(&serde_json::to_value(receipt)?)
    }
}
