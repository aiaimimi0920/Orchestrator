//! Explicit close of a completed task. A missing owner or a closed pipe is
//! not proof of exit. Hold the original process handle until the Hub acks.
use super::*;

impl Owner {
    fn confirmed_exit(&self) -> Option<&ResidentIdentity> {
        self.releasing
            .get()
            .filter(|_| self.terminal.get().is_some_and(placement::Terminal::exited))
    }
}

impl ResidentPool {
    /// Only the first matching request starts a watcher. A duplicate or a
    /// stale request cannot tear down a new turn or grow the set of watchers.
    pub fn release(&self, target: &ResidentIdentity) -> bool {
        let owners = self.owners.lock().expect("resident owners");
        let Some(owner) = owners.get(&target.task_id) else {
            return false;
        };
        if target.attempt.retry_count != 0
            || owner.created != target.created_at_ms
            || owner.handle != target.session_id
            || owner.terminal.get().is_none()
        {
            return false;
        }
        let Ok(mut slot) = owner.session.try_lock() else {
            return false;
        };
        if slot.as_ref().and_then(|s| s.next.checked_sub(1)) != Some(target.attempt.turn_count)
            || owner.releasing.set(target.clone()).is_err()
        {
            return false;
        }
        // Drop the dedicated pipe and job, never target a process by PID/name.
        *slot = None;
        true
    }

    pub async fn wait_for_exit(&self, target: &ResidentIdentity) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            {
                let owners = self.owners.lock().expect("resident owners");
                let Some(owner) = owners.get(&target.task_id) else {
                    return false;
                };
                if owner.confirmed_exit() == Some(target) {
                    return true;
                }
            }
            if tokio::time::Instant::now() >= deadline {
                return false; // A later inventory still checks the same handle.
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub fn confirmed_exits(&self) -> Vec<ResidentIdentity> {
        self.owners
            .lock()
            .expect("resident owners")
            .values()
            .filter_map(|owner| owner.confirmed_exit().cloned())
            .collect()
    }

    pub fn forget_exit(&self, target: &ResidentIdentity) {
        let mut owners = self.owners.lock().expect("resident owners");
        if owners.get(&target.task_id).and_then(|o| o.confirmed_exit()) == Some(target) {
            owners.remove(&target.task_id);
        }
    }
}
