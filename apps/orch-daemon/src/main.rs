use anyhow::{ensure, Context, Result};
use orch_daemon::{
    build_router_for_hub,
    store::{backup, inspect},
    DaemonConfig,
};
use orch_protocol::RuntimeEdition;
use std::net::SocketAddr;

#[tokio::main]
async fn main() -> Result<()> {
    let mut edition = RuntimeEdition::Local;
    let mut bind = "127.0.0.1:4890".to_string();
    let mut db_path = None;
    let mut expected = None;
    let mut backup_to = None;
    let mut verify_backup = None;
    let mut inspect_db = None;
    let mut seen = std::collections::HashSet::new();
    let mut args = std::env::args_os()
        .skip(1)
        .map(|s| {
            s.into_string()
                .map_err(|_| anyhow::anyhow!("invalid argument encoding"))
        })
        .collect::<Result<Vec<_>>>()?
        .into_iter();
    while let Some(flag) = args.next() {
        ensure!(
            matches!(
                flag.as_str(),
                "--edition"
                    | "--bind"
                    | "--db"
                    | "--expect-hub"
                    | "--backup-to"
                    | "--verify-backup"
                    | "--inspect-db"
            ),
            "expected --edition, --bind, --db, --expect-hub, --backup-to, --verify-backup or --inspect-db"
        );
        ensure!(seen.insert(flag.clone()), "duplicate option {flag}");
        let value = args
            .next()
            .filter(|v| !v.trim().is_empty() && !v.starts_with("--"))
            .with_context(|| format!("missing value for {flag}"))?;
        match flag.as_str() {
            "--edition" => {
                edition = match value.as_str() {
                    "local" => RuntimeEdition::Local,
                    "api" => RuntimeEdition::Api,
                    "web" => RuntimeEdition::Web,
                    _ => anyhow::bail!("--edition must be local, api or web"),
                }
            }
            "--bind" => bind = value,
            "--db" => db_path = Some(value),
            "--expect-hub" => expected = Some(value),
            "--backup-to" => backup_to = Some(value),
            "--verify-backup" => verify_backup = Some(value),
            "--inspect-db" => inspect_db = Some(value),
            _ => unreachable!(),
        }
    }
    let master_secret = std::env::var("ORCH_MASTER_SECRET")
        .map_err(|_| anyhow::anyhow!("set ORCH_MASTER_SECRET"))?;
    if let Some(target_db) = inspect_db {
        ensure!(
            !seen.contains("--bind")
                && !seen.contains("--edition")
                && backup_to.is_none()
                && verify_backup.is_none()
                && db_path.is_none(),
            "usage: orch-daemon [--expect-hub <id>] --inspect-db <absolute-db-path>"
        );
        let receipt = inspect::inspect_db(target_db.as_ref(), expected.as_deref(), &master_secret)?;
        println!(
            "{}",
            serde_json::json!({"event":"orch_db_inspected","receipt":receipt})
        );
        return Ok(());
    }
    if backup_to.is_some() || verify_backup.is_some() {
        ensure!(
            !seen.contains("--bind") && !seen.contains("--edition"),
            "offline backup mode does not start a server"
        );
        let id = expected
            .as_deref()
            .context("offline backup requires --expect-hub")?;
        let (event, receipt) = match (backup_to, verify_backup, db_path) {
            (Some(dir), None, Some(db)) => (
                "orch_backup_created",
                backup::create(db.as_ref(), dir.as_ref(), id, &master_secret)?,
            ),
            (None, Some(dir), None) => (
                "orch_backup_verified",
                backup::verify(dir.as_ref(), id, &master_secret)?,
            ),
            _ => anyhow::bail!(
                "choose --db <absolute> --backup-to <new-directory> or --verify-backup <directory>"
            ),
        };
        println!("{}", serde_json::json!({"event":event,"receipt":receipt}));
        return Ok(());
    }
    let addr: SocketAddr = bind.parse()?;
    let cfg = DaemonConfig {
        edition,
        admin_token: std::env::var("ORCH_ADMIN_TOKEN")
            .map_err(|_| anyhow::anyhow!("set ORCH_ADMIN_TOKEN"))?,
        master_secret,
        db_path: match db_path {
            Some(path) => path,
            None => match std::env::var("ORCH_DB_PATH") {
                Ok(path) => path,
                Err(std::env::VarError::NotPresent) => ".tmp/orchestrator-hub.sqlite3".into(),
                Err(_) => anyhow::bail!("invalid ORCH_DB_PATH"),
            },
        },
    };
    cfg.validate_bind(addr)?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let addr = listener.local_addr()?;
    let (router, hub_id) = build_router_for_hub(cfg, expected.as_deref())?;

    println!(
        "{{\"event\":\"orch_daemon_listening\",\"hub_id\":\"{hub_id}\",\"addr\":\"http://{addr}\",\"edition\":\"{edition:?}\",\"mcp\":\"http://{addr}/mcp\"}}"
    );
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
            eprintln!("orch-daemon received Ctrl+C; draining connections (preserve WAL sidecars until verified backup)");
        })
        .await?;
    Ok(())
}
