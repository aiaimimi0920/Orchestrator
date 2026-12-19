use super::*;
use std::sync::atomic::AtomicU64;

pub(super) const COUNTS: &str = "SELECT count(*), count(*) FILTER (WHERE online=1)
    FROM nodes HAVING count(*)=count(*) FILTER (WHERE online IN (0,1))";

// Publish both counts in one machine word. Two independent atomic reads can
// mix generations (e.g. report one online node out of zero after removal).
// Zero total with one online node cannot be a legitimate snapshot.
const UNAVAILABLE: u64 = 1;

#[derive(Clone)]
pub struct HealthMetrics(Arc<AtomicU64>);

impl Default for HealthMetrics {
    fn default() -> Self {
        Self(Arc::new(AtomicU64::new(UNAVAILABLE)))
    }
}

impl HealthMetrics {
    pub fn node_counts(&self) -> Option<(u32, u32)> {
        let pair = self.0.load(Ordering::Relaxed);
        (pair != UNAVAILABLE).then_some(((pair >> 32) as u32, pair as u32))
    }
}

impl SqliteHubStorage {
    // Serialize sampling and publication with node writes. A periodic reader
    // must not publish an older snapshot over a freshly committed transition.
    pub(crate) fn sample_node_counts(&self) {
        let conn = self.writer.lock().expect("sqlite writer lock");
        self.refresh_atomic_node_counts_on(&conn);
    }

    pub(super) fn refresh_atomic_node_counts_on(&self, conn: &Connection) {
        let sample = conn.prepare_cached(COUNTS).and_then(|mut stmt| {
            stmt.query_row([], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, u32>(1)?)))
        });
        // The mutation already committed. Invalidate the probe, not the
        // mutation receipt. A later transition or maintenance tick can heal it.
        let pair = match sample {
            Ok((total, online)) => (u64::from(total) << 32) | u64::from(online),
            Err(_) => {
                eprintln!("orch_node_counts_unavailable");
                UNAVAILABLE
            }
        };
        self.health.0.store(pair, Ordering::Relaxed);
    }
}
