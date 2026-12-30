use super::*;
use tokio::{task::JoinSet, time::Instant};

#[derive(Default)]
pub(super) struct Drain {
    deadline: Option<Instant>,
    pipe: Option<otter::Writer>,
}

fn idle(tasks: &JoinSet<()>, _pool: &Option<Arc<ResidentPool>>) -> bool {
    #[cfg(windows)]
    if _pool.as_ref().is_some_and(|p| p.has_owners()) {
        return false;
    }
    tasks.is_empty()
}

impl Drain {
    pub fn otter(pipe: otter::Writer) -> Self {
        Self {
            deadline: None,
            pipe: Some(pipe),
        }
    }

    async fn report(&self, idle: bool) -> Result<()> {
        let event = serde_json::json!({"event":"node_drain","idle":idle});
        if let Some(pipe) = &self.pipe {
            return pipe.send(&event).await;
        }
        println!("{event}");
        Ok(())
    }

    pub fn pending(&self) -> bool {
        self.deadline.is_some()
    }

    pub async fn expired(&self) {
        match self.deadline {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => std::future::pending().await,
        }
    }

    pub async fn request(
        &mut self,
        tasks: &JoinSet<()>,
        pool: &Option<Arc<ResidentPool>>,
        tx: &outbound::Outbound,
    ) -> Result<()> {
        if !idle(tasks, pool) {
            return self.report(false).await;
        }
        self.deadline = Some(Instant::now() + Duration::from_secs(10));
        tx.send(NodeToHubFrame::LoomDrain).await
    }

    pub async fn ack(
        &mut self,
        granted: bool,
        tasks: &JoinSet<()>,
        pool: &Option<Arc<ResidentPool>>,
    ) -> Result<bool> {
        if self.deadline.take().is_none() {
            return Ok(false);
        }
        let ready = granted && idle(tasks, pool);
        self.report(ready).await?;
        Ok(ready)
    }
}
