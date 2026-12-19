use super::*;
use orch_protocol::{CreateMcpShareTokenRequest, McpTokenScope};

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
    let payload = share
        .mcp_token
        .strip_prefix("orch_mcp_client2_")
        .unwrap()
        .split_once('.')
        .unwrap()
        .0;
    let old_mac = vault.sign_domain_tag(b"orch.mcp.share.v1:", payload.as_bytes());
    for prefix in ["orch_mcp_", "orch_mcp_client2_"] {
        let old = format!("{prefix}{payload}.{old_mac}");
        assert!(vault.verify_mcp_share_token(&old, 20_000).is_none());
    }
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
