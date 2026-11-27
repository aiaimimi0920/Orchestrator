use anyhow::Result;
use orch_daemon::{build_router, DaemonConfig};
use orch_protocol::RuntimeEdition;
use std::net::SocketAddr;

const DEV_ADMIN_DEFAULT: &str = "orch_dev_admin_token_change_me";
const DEV_MASTER_DEFAULT: &str = "orch_dev_master_secret_kek_2026";

#[tokio::main]
async fn main() -> Result<()> {
    let mut edition = RuntimeEdition::Local;
    let mut bind = "127.0.0.1:4890".to_string();
    let mut db_path = std::env::var("ORCH_DB_PATH")
        .unwrap_or_else(|_| ".tmp/orchestrator-hub.sqlite3".to_string());
    let admin_token =
        std::env::var("ORCH_ADMIN_TOKEN").unwrap_or_else(|_| DEV_ADMIN_DEFAULT.to_string());
    let master_secret =
        std::env::var("ORCH_MASTER_SECRET").unwrap_or_else(|_| DEV_MASTER_DEFAULT.to_string());

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--edition" if i + 1 < args.len() => {
                edition = match args[i + 1].as_str() {
                    "api" => RuntimeEdition::Api,
                    "web" => RuntimeEdition::Web,
                    _ => RuntimeEdition::Local,
                };
                i += 2;
            }
            "--bind" if i + 1 < args.len() => {
                bind = args[i + 1].clone();
                i += 2;
            }
            "--db" if i + 1 < args.len() => {
                db_path = args[i + 1].clone();
                i += 2;
            }
            _ => i += 1,
        }
    }

    let addr: SocketAddr = bind.parse()?;

    // Fail-closed security guard: never expose default dev credentials on LAN / 0.0.0.0 interfaces!
    if !addr.ip().is_loopback() {
        if admin_token == DEV_ADMIN_DEFAULT || admin_token.trim().len() < 16 {
            anyhow::bail!(
                "refusing to bind non-loopback address {addr} without a strong ORCH_ADMIN_TOKEN (>= 16 chars)"
            );
        }
        if master_secret == DEV_MASTER_DEFAULT || master_secret.trim().len() < 16 {
            anyhow::bail!(
                "refusing to bind non-loopback address {addr} without a strong ORCH_MASTER_SECRET (>= 16 chars)"
            );
        }
    }

    let router = build_router(DaemonConfig {
        edition,
        admin_token,
        master_secret,
        db_path,
    })?;

    println!(
        "{{\"event\":\"orch_daemon_listening\",\"addr\":\"http://{addr}\",\"edition\":\"{edition:?}\",\"mcp\":\"http://{addr}/mcp\"}}"
    );
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
            eprintln!("orch-daemon received Ctrl+C; draining connections and checkpointing WAL...");
        })
        .await?;
    Ok(())
}
