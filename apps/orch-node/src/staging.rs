use super::NodeAgentConfig;
use orch_drivers::snapshot::{
    encode_bundle, pack_workspace_snapshot, upload_encoded_snapshot_to_presigned_url,
};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Weak},
};
use tokio::{
    sync::{watch, Mutex},
    task::JoinSet,
};

#[cfg(test)]
mod tests;

struct Mirror {
    url: String,
    sequence: u64,
    published: Arc<Mutex<u64>>,
}

pub(super) struct Publisher {
    sequence: u64,
    mirrors: HashMap<String, Weak<Mutex<u64>>>,
    tasks: JoinSet<()>,
    stop: watch::Sender<bool>,
}

impl Publisher {
    pub fn new() -> Self {
        Self {
            sequence: 0,
            mirrors: HashMap::new(),
            tasks: JoinSet::new(),
            stop: watch::channel(false).0,
        }
    }

    pub fn start(
        &mut self,
        cfg: Arc<NodeAgentConfig>,
        project: String,
        key: String,
        url: String,
        mirror: Option<String>,
    ) {
        while let Some(done) = self.tasks.try_join_next() {
            if let Err(e) = done {
                eprintln!("snapshot staging task ended: {e}");
            }
        }
        self.mirrors.retain(|_, slot| slot.strong_count() > 0);
        let absolute = |url: String| {
            if url.starts_with('/') {
                format!("{}{url}", cfg.hub_http_url.trim_end_matches('/'))
            } else {
                url
            }
        };
        let url = absolute(url);
        let mirror = mirror.and_then(|relative| {
            let url = absolute(relative);
            let Ok(mut target) = reqwest::Url::parse(&url) else {
                eprintln!("invalid offline mirror URL for {key}");
                return None;
            };
            target.set_query(None);
            target.set_fragment(None);
            let slot = self.mirrors.entry(target.to_string()).or_default();
            let published = slot.upgrade().unwrap_or_default();
            *slot = Arc::downgrade(&published);
            self.sequence += 1;
            Some(Mirror {
                url,
                sequence: self.sequence,
                published,
            })
        });
        self.tasks.spawn(upload(
            cfg,
            project,
            key,
            url,
            mirror,
            self.stop.subscribe(),
        ));
    }

    pub async fn close(mut self) {
        self.stop.send_replace(true);
        while let Some(done) = self.tasks.join_next().await {
            if let Err(e) = done {
                eprintln!("snapshot staging task ended: {e}");
            }
        }
    }
}

async fn upload(
    cfg: Arc<NodeAgentConfig>,
    project: String,
    key: String,
    url: String,
    mirror: Option<Mirror>,
    mut stop: watch::Receiver<bool>,
) {
    if *stop.borrow() {
        return;
    }
    let Some(ws) = cfg
        .profile
        .workspaces
        .iter()
        .find(|w| w.project_id == project)
    else {
        eprintln!("snapshot source unavailable for {key}");
        return;
    };
    let root = ws.root_path.clone();
    let Ok(Ok(encoded)) = tokio::task::spawn_blocking(move || {
        let path = orch_drivers::checked_directory(Path::new(&root))?;
        let bundle = pack_workspace_snapshot(&path, &project)?;
        encode_bundle(&bundle)
    })
    .await
    else {
        eprintln!("snapshot packing failed for {key}");
        return;
    };
    let shared = bytes::Bytes::from(encoded);
    let mirror_copy = mirror.is_some().then(|| shared.clone());
    // Do not include signed URLs in diagnostics. Only the attempt object gates execution.
    tokio::select! {
        biased;
        _ = stop.wait_for(|v| *v) => return,
        result = upload_encoded_snapshot_to_presigned_url(&url, shared) => {
            if result.is_err() {
                eprintln!("snapshot upload failed for {key}");
                return;
            }
        }
    }
    if let (Some(mirror), Some(body)) = (mirror, mirror_copy) {
        // Only serialize writes to the same mirror, never the independent
        // attempt objects. Keep the lock through the HTTP acknowledgement.
        let mut published = mirror.published.lock().await;
        if *stop.borrow() || *published >= mirror.sequence {
            return;
        }
        *published = mirror.sequence;
        if upload_encoded_snapshot_to_presigned_url(&mirror.url, body)
            .await
            .is_err()
        {
            eprintln!("offline latest mirror failed for {key}");
        }
    }
}
