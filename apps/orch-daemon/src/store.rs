//! Concurrent Multi-Reader SQLite WAL Storage Adapter (`SqliteHubStorage`) for `orch-daemon`.
//!
//! Concurrency & Storage Hardening:
//! - Dedicated `writer: Mutex<Connection>` + **4-way Round-Robin Read-Only WAL Pool (`readers: [Mutex<Connection>; 4]`)**
//!   so concurrent HTTP & MCP reads execute in parallel across cores without blocking writes!
//! - Shared-memory URI support (`file:orch_mem_<id>?mode=memory&cache=shared`) when `db_path == ":memory:"`
//! - Bounded per-task event log retention (`max_events_per_task`) & automatic expired pairing/audit pruning.

use anyhow::{Context, Result};
use orch_engine::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;
use orch_vault::{EncryptedAccountRecord, EnvelopeVault};
use rand_core::{OsRng, RngCore};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};

const READER_POOL_SIZE: usize = 4;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Default)]
pub struct NativeClock;

impl EntropyClock for NativeClock {
    fn now_ms(&self) -> u64 {
        now_ms()
    }

    fn fill_entropy(&self, dest: &mut [u8]) {
        OsRng.fill_bytes(dest);
    }
}

#[derive(Clone, Default)]
pub struct WsHubRegistry {
    sessions: Arc<RwLock<HashMap<String, NodeSession>>>,
    // Serialize scheduling mutations, not HTTP reads or socket/network waits.
    lifecycle: Arc<Mutex<()>>,
}

struct NodeSession {
    tx: mpsc::UnboundedSender<HubToNodeFrame>,
    revoke: tokio::sync::oneshot::Sender<bool>,
}

impl WsHubRegistry {
    pub(crate) fn mutation(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lifecycle.lock().expect("node lifecycle lock")
    }

    pub(crate) fn insert(
        &self,
        node_id: String,
        tx: mpsc::UnboundedSender<HubToNodeFrame>,
        revoke: tokio::sync::oneshot::Sender<bool>,
    ) {
        self.sessions
            .write()
            .expect("node sessions")
            .insert(node_id, NodeSession { tx, revoke });
    }

    pub(crate) fn owns(&self, node_id: &str, tx: &mpsc::UnboundedSender<HubToNodeFrame>) -> bool {
        self.sessions
            .read()
            .expect("node sessions")
            .get(node_id)
            .is_some_and(|s| s.tx.same_channel(tx))
    }

    pub(crate) fn remove(&self, node_id: &str) -> bool {
        self.revoke(node_id, false)
    }

    pub(crate) fn revoke(&self, node_id: &str, superseded: bool) -> bool {
        self.sessions
            .write()
            .expect("node sessions")
            .remove(node_id)
            .is_some_and(|s| {
                let _ = s.revoke.send(superseded);
                true
            })
    }
}

impl NodeSignalSink for WsHubRegistry {
    fn is_node_connected(&self, node_id: &str) -> bool {
        self.sessions
            .read()
            .map(|m| m.contains_key(node_id))
            .unwrap_or(false)
    }

    fn send_to_node(&self, node_id: &str, frame: &HubToNodeFrame) -> bool {
        if let Ok(map) = self.sessions.read() {
            if let Some(session) = map.get(node_id) {
                return session.tx.send(frame.clone()).is_ok();
            }
        }
        false
    }
}

#[derive(Clone, Default)]
pub struct HealthMetrics {
    pub nodes_total: Arc<AtomicUsize>,
    pub nodes_online: Arc<AtomicUsize>,
}

pub struct SqliteHubStorage {
    writer: Mutex<Connection>,
    readers: [Mutex<Connection>; READER_POOL_SIZE],
    reader_cursor: AtomicUsize,
    pub health: HealthMetrics,
    pub event_tx: broadcast::Sender<TaskEvent>,
}

impl Drop for SqliteHubStorage {
    fn drop(&mut self) {
        if let Ok(conn) = self.writer.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }
}

impl SqliteHubStorage {
    pub fn open(
        db_path: impl AsRef<Path>,
        health: HealthMetrics,
        event_tx: broadcast::Sender<TaskEvent>,
    ) -> Result<Self> {
        let is_mem = db_path.as_ref().as_os_str() == ":memory:";
        let mem_uri = if is_mem {
            let mut rnd = [0u8; 8];
            OsRng.fill_bytes(&mut rnd);
            format!(
                "file:orch_mem_{}?mode=memory&cache=shared",
                hex::encode(rnd)
            )
        } else {
            if let Some(parent) = db_path.as_ref().parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            String::new()
        };

        let open_conn = |read_only: bool| -> Result<Connection> {
            let conn = if is_mem {
                Connection::open_with_flags(
                    &mem_uri,
                    OpenFlags::SQLITE_OPEN_READ_WRITE
                        | OpenFlags::SQLITE_OPEN_CREATE
                        | OpenFlags::SQLITE_OPEN_URI
                        | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?
            } else if read_only {
                Connection::open_with_flags(
                    &db_path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?
            } else {
                Connection::open_with_flags(
                    &db_path,
                    OpenFlags::SQLITE_OPEN_READ_WRITE
                        | OpenFlags::SQLITE_OPEN_CREATE
                        | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?
            };
            conn.execute_batch(
                "
                PRAGMA busy_timeout = 5000;
                PRAGMA temp_store = MEMORY;
                PRAGMA cache_size = -4000;
                ",
            )?;
            if read_only && !is_mem {
                conn.execute_batch("PRAGMA query_only = ON;")?;
            }
            Ok(conn)
        };

        let writer_conn = open_conn(false)?;
        if !is_mem {
            writer_conn.execute_batch(
                "
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                ",
            )?;
        }

        writer_conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS pairing_codes (
                code TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_pairing_exp ON pairing_codes(expires_at_ms);

            CREATE TABLE IF NOT EXISTS nodes (
                node_id TEXT PRIMARY KEY,
                online INTEGER NOT NULL DEFAULT 0,
                token_sha256 TEXT NOT NULL,
                profile_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_nodes_online ON nodes(online);

            CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                state TEXT NOT NULL,
                assigned_node_id TEXT,
                workflow_id TEXT,
                record_json TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_tasks_state_node ON tasks(state, assigned_node_id);
            CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at_ms DESC);

            CREATE TABLE IF NOT EXISTS task_deps (
                upstream_task_id TEXT NOT NULL,
                downstream_task_id TEXT NOT NULL,
                PRIMARY KEY (upstream_task_id, downstream_task_id)
            );
            CREATE INDEX IF NOT EXISTS idx_task_deps_up ON task_deps(upstream_task_id);

            CREATE TABLE IF NOT EXISTS task_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                stream TEXT NOT NULL,
                message TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_task_events_tid ON task_events(task_id, seq);

            CREATE TABLE IF NOT EXISTS accounts (
                account_id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                priority INTEGER NOT NULL,
                encrypted_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_accounts_prov ON accounts(provider, priority DESC);

            CREATE TABLE IF NOT EXISTS lease_audit (
                lease_id TEXT PRIMARY KEY,
                account_id TEXT NOT NULL,
                task_id TEXT,
                scopes_json TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_lease_audit_created ON lease_audit(created_at_ms);
            ",
        )?;

        let readers = [
            Mutex::new(open_conn(true)?),
            Mutex::new(open_conn(true)?),
            Mutex::new(open_conn(true)?),
            Mutex::new(open_conn(true)?),
        ];

        let store = Self {
            writer: Mutex::new(writer_conn),
            readers,
            reader_cursor: AtomicUsize::new(0),
            health,
            event_tx,
        };
        store.refresh_atomic_node_counts_from_reader();
        Ok(store)
    }

    fn pick_reader(&self) -> std::sync::MutexGuard<'_, Connection> {
        let idx = self.reader_cursor.fetch_add(1, Ordering::Relaxed) % READER_POOL_SIZE;
        self.readers[idx].lock().expect("sqlite reader lock")
    }

    fn refresh_atomic_node_counts_on(&self, conn: &Connection) {
        if let Ok(mut stmt) = conn.prepare_cached(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN online = 1 THEN 1 ELSE 0 END), 0) FROM nodes",
        ) {
            if let Ok((tot, on)) =
                stmt.query_row([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
            {
                self.health
                    .nodes_total
                    .store(tot as usize, Ordering::Relaxed);
                self.health
                    .nodes_online
                    .store(on as usize, Ordering::Relaxed);
            }
        }
    }

    fn refresh_atomic_node_counts_from_reader(&self) {
        let conn = self.pick_reader();
        self.refresh_atomic_node_counts_on(&conn);
    }
}

mod sql;

pub type NativeHubEngine = OrchestratorEngine<SqliteHubStorage, WsHubRegistry, NativeClock>;

pub fn open_native_engine(
    db_path: impl AsRef<Path>,
    master_secret: &str,
) -> Result<(
    Arc<NativeHubEngine>,
    WsHubRegistry,
    HealthMetrics,
    broadcast::Sender<TaskEvent>,
)> {
    let health = HealthMetrics::default();
    let (event_tx, _) = broadcast::channel(1024);
    let ws_reg = WsHubRegistry::default();
    let storage = SqliteHubStorage::open(db_path, health.clone(), event_tx.clone())?;
    let vault = EnvelopeVault::from_master_secret(master_secret)
        .context("failed to initialize EnvelopeVault KEK")?;
    let engine = Arc::new(OrchestratorEngine::new(
        storage,
        ws_reg.clone(),
        NativeClock,
        vault,
    ));
    Ok((engine, ws_reg, health, event_tx))
}
