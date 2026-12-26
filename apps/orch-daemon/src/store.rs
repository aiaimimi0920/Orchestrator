//! Concurrent Multi-Reader SQLite WAL Storage Adapter (`SqliteHubStorage`) for `orch-daemon`.
//!
//! Concurrency & Storage Hardening:
//! - File databases have one writer and four round-robin read-only WAL connections.
//! - In-memory databases serialize reads and writes on a private connection.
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
pub mod backup;
mod binding;
mod builds;
mod health;
pub mod inspect;
mod mcp_clients;
mod recovery;
mod settings;
mod sql_accounts;
mod submissions;
pub use health::HealthMetrics;
pub(crate) use recovery::repair_pending;

// For single-row mutations only. A RETURNING row does not mean the implicit
// transaction committed. Step through SQLITE_DONE so late commit failures
// reach the caller instead of disappearing when the statement is reset.
fn returning_one<T: rusqlite::types::FromSql>(
    conn: &Connection,
    sql: &str,
    args: impl rusqlite::Params,
) -> rusqlite::Result<Option<T>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let mut rows = stmt.query(args)?;
    let value = rows.next()?.map(|row| row.get(0)).transpose()?;
    if value.is_some() && rows.next()?.is_some() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(value)
}

fn changed(conn: &Connection, sql: &str, args: impl rusqlite::Params) -> rusqlite::Result<bool> {
    Ok(returning_one::<String>(conn, sql, args)?.is_some())
}

impl SqliteHubStorage {
    pub(crate) fn prune_expired(&self, now: u64) -> Result<(), String> {
        orch_engine::retention::sweep(now, |sql, cutoff| {
            let conn = self.writer.lock().expect("sqlite writer lock");
            conn.prepare_cached(sql)
                .and_then(|mut s| s.execute([cutoff]))
                .map(|_| ())
        })
    }

    pub(crate) fn failure_review(&self, id: &str, change: Option<bool>) -> Result<Option<bool>> {
        use orch_engine::inbox::{MARK, REOPEN, REVIEW_STATUS};
        if let Some(value) = change {
            let conn = self.writer.lock().expect("sqlite writer lock");
            conn.prepare_cached(if value { MARK } else { REOPEN })?
                .execute([id])?;
        }
        let reader = self.pick_reader();
        let mut stmt = reader.prepare_cached(REVIEW_STATUS)?;
        Ok(stmt.query_row([id], |r| r.get(0)).optional()?)
    }

    pub(crate) fn task_screen_timestamp(
        &self,
        task_id: &str,
    ) -> Result<Option<Option<u64>>, String> {
        let reader = self.pick_reader();
        let mut stmt = reader
            .prepare_cached(
                "SELECT json_extract(record_json, '$.session.last_screen_at_ms') FROM tasks WHERE task_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_row([task_id], |r| r.get::<_, Option<u64>>(0))
            .optional()
            .map_err(|e| e.to_string())
    }

    pub(crate) fn inbox_bytes(&self, sql: &str, q: &orch_engine::inbox::Query) -> Result<Vec<u8>> {
        use orch_engine::inbox::{self, Count, PageWriter};
        let mut reader = self.pick_reader();
        let tx = reader.transaction()?;
        let counts = tx
            .prepare_cached(inbox::COUNTS)?
            .query_map([], |r| {
                Ok(Count {
                    state: r.get(0)?,
                    n: r.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut writer = PageWriter::begin(&counts).map_err(anyhow::Error::msg)?;
        let mut stmt = tx.prepare_cached(sql)?;
        let mut rows = stmt.query(params![q.q, q.offset])?;
        while let Some(row) = rows.next()? {
            let raw = row.get_ref(0)?.as_str()?;
            writer.push_row(raw).map_err(anyhow::Error::msg)?;
        }
        Ok(writer.finish())
    }

    #[cfg(test)]
    pub(crate) fn inbox(
        &self,
        sql: &str,
        q: &orch_engine::inbox::Query,
    ) -> Result<serde_json::Value> {
        Ok(serde_json::from_slice(&self.inbox_bytes(sql, q)?)?)
    }
}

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
    tx: mpsc::Sender<HubToNodeFrame>,
    // None fences a congested session but preserves ownership until cleanup.
    revoke: Option<tokio::sync::oneshot::Sender<bool>>,
}

impl WsHubRegistry {
    pub(crate) fn mutation(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lifecycle.lock().expect("node lifecycle lock")
    }

    pub(crate) fn insert(
        &self,
        node_id: String,
        tx: mpsc::Sender<HubToNodeFrame>,
        revoke: tokio::sync::oneshot::Sender<bool>,
    ) {
        self.sessions.write().expect("node sessions").insert(
            node_id,
            NodeSession {
                tx,
                revoke: Some(revoke),
            },
        );
    }

    pub(crate) fn owns(&self, node_id: &str, tx: &mpsc::Sender<HubToNodeFrame>) -> bool {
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
                if let Some(revoke) = s.revoke {
                    let _ = revoke.send(superseded);
                }
                true
            })
    }
}

impl NodeSignalSink for WsHubRegistry {
    fn is_node_connected(&self, node_id: &str) -> bool {
        self.sessions
            .read()
            .expect("node sessions")
            .get(node_id)
            .is_some_and(|s| s.revoke.is_some() && !s.tx.is_closed())
    }

    fn send_to_node(&self, node_id: &str, frame: HubToNodeFrame) -> bool {
        let congested_tx = {
            let map = self.sessions.read().expect("node sessions");
            let Some(session) = map.get(node_id) else {
                return false;
            };
            if session.revoke.is_none() {
                return false;
            }
            // A read-only capture must not crowd out execution or cancellation.
            if matches!(frame, HubToNodeFrame::ReadTerminal { .. }) && session.tx.capacity() <= 16 {
                return false;
            }
            if let Ok(slot) = session.tx.try_reserve() {
                slot.send(frame);
                return true;
            }
            session.tx.clone()
        };
        let mut map = self.sessions.write().expect("node sessions");
        if let Some(stop) = map
            .get_mut(node_id)
            .filter(|s| s.tx.same_channel(&congested_tx))
            .and_then(|s| s.revoke.take())
        {
            let _ = stop.send(false);
            eprintln!("node outbound queue unavailable; closing session for {node_id}");
        }
        false
    }
}

pub struct SqliteHubStorage {
    writer: Mutex<Connection>,
    readers: Option<[Mutex<Connection>; READER_POOL_SIZE]>,
    reader_cursor: AtomicUsize,
    pub health: HealthMetrics,
    pub event_tx: broadcast::Sender<TaskEvent>,
    binding: Option<binding::NativeBinding>,
}

impl Drop for SqliteHubStorage {
    fn drop(&mut self) {
        if let Ok(conn) = self.writer.lock() {
            match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                r.get::<_, i64>(0)
            }) {
                Ok(0) => {}
                Ok(_) => eprintln!("Native WAL checkpoint busy; preserve all database sidecars"),
                Err(e) => {
                    eprintln!("Native WAL checkpoint failed: {e}; preserve all database sidecars")
                }
            }
        }
    }
}

impl SqliteHubStorage {
    pub fn open(
        db_path: impl AsRef<Path>,
        health: HealthMetrics,
        event_tx: broadcast::Sender<TaskEvent>,
    ) -> Result<Self> {
        Self::open_inner(db_path.as_ref(), health, event_tx, None, None)
    }

    fn open_inner(
        db_path: impl AsRef<Path>,
        health: HealthMetrics,
        event_tx: broadcast::Sender<TaskEvent>,
        vault: Option<&mut EnvelopeVault>,
        expected: Option<&str>,
    ) -> Result<Self> {
        if let Some(expected) = expected {
            binding::require_existing(db_path.as_ref(), expected)?;
        }
        let is_mem = db_path.as_ref().as_os_str() == ":memory:";
        if !is_mem {
            if let Some(parent) = db_path.as_ref().parent().filter(|_| expected.is_none()) {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
        }

        let open_conn = |read_only: bool| -> Result<Connection> {
            let conn = if is_mem {
                Connection::open_in_memory()?
            } else if read_only {
                Connection::open_with_flags(
                    &db_path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?
            } else {
                let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                if expected.is_none() {
                    flags |= OpenFlags::SQLITE_OPEN_CREATE;
                }
                Connection::open_with_flags(&db_path, flags)?
            };
            conn.execute_batch(
                "
                PRAGMA busy_timeout = 5000;
                PRAGMA temp_store = MEMORY;
                PRAGMA cache_size = -4000;
                ",
            )?;
            if !is_mem {
                conn.execute_batch("PRAGMA mmap_size = 67108864;")?;
            }
            if read_only {
                conn.execute_batch("PRAGMA query_only = ON;")?;
            }
            Ok(conn)
        };

        let lock = if !is_mem && vault.is_some() {
            Some(binding::claim(db_path.as_ref())?)
        } else {
            None
        };
        let mut writer_conn = open_conn(false)?;
        let binding = vault
            .map(|v| binding::bind(&mut writer_conn, v, db_path.as_ref(), lock, expected))
            .transpose()?;
        if !is_mem {
            writer_conn.execute_batch(
                "
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA journal_size_limit = 67108864;
                ",
            )?;
        }

        for ddl in orch_engine::sql_core::CORE_SCHEMA {
            writer_conn.execute_batch(ddl)?;
        }
        submissions::initialize(&writer_conn)?;

        let readers = if is_mem {
            // No WAL in memory. Shared-cache table locks return SQLITE_LOCKED
            // immediately even with busy_timeout; never expose dirty reads.
            None
        } else {
            Some([
                Mutex::new(open_conn(true)?),
                Mutex::new(open_conn(true)?),
                Mutex::new(open_conn(true)?),
                Mutex::new(open_conn(true)?),
            ])
        };

        let store = Self {
            writer: Mutex::new(writer_conn),
            readers,
            reader_cursor: AtomicUsize::new(0),
            health,
            event_tx,
            binding,
        };
        store.sample_node_counts();
        anyhow::ensure!(
            store.health.node_counts().is_some(),
            "unavailable node counts"
        );
        Ok(store)
    }

    fn pick_reader(&self) -> std::sync::MutexGuard<'_, Connection> {
        let Some(readers) = &self.readers else {
            return self.writer.lock().expect("sqlite writer lock");
        };
        let idx = self.reader_cursor.fetch_add(1, Ordering::Relaxed) % READER_POOL_SIZE;
        readers[idx].lock().expect("sqlite reader lock")
    }
}

#[cfg(test)]
mod inbox_tests;
#[cfg(test)]
mod lease_tests;
#[cfg(test)]
mod scheduling_tests;
mod sql;

pub type NativeHubEngine = OrchestratorEngine<SqliteHubStorage, WsHubRegistry, NativeClock>;

type OpenedHub = (
    Arc<NativeHubEngine>,
    WsHubRegistry,
    HealthMetrics,
    broadcast::Sender<TaskEvent>,
);

pub fn open_native_engine(db_path: impl AsRef<Path>, master_secret: &str) -> Result<OpenedHub> {
    open_bound_engine(db_path, master_secret, None)
}

pub(crate) fn open_bound_engine(
    db_path: impl AsRef<Path>,
    master_secret: &str,
    expected: Option<&str>,
) -> Result<OpenedHub> {
    let health = HealthMetrics::default();
    let (event_tx, _) = broadcast::channel(1024);
    let ws_reg = WsHubRegistry::default();
    let mut vault = EnvelopeVault::from_master_secret(master_secret)
        .context("failed to initialize EnvelopeVault KEK")?;
    let storage = SqliteHubStorage::open_inner(
        db_path,
        health.clone(),
        event_tx.clone(),
        Some(&mut vault),
        expected,
    )?;
    let engine = Arc::new(OrchestratorEngine::new(
        storage,
        ws_reg.clone(),
        NativeClock,
        vault,
    ));
    recovery::reconcile(&engine).context("recovering previous Native Hub session")?;
    Ok((engine, ws_reg, health, event_tx))
}
