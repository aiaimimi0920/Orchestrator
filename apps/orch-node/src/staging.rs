use super::NodeAgentConfig;
use orch_drivers::snapshot::{pack_workspace_snapshot, upload_snapshot_to_presigned_url};
use std::{path::Path, sync::Arc};

pub(super) async fn upload(
    cfg: Arc<NodeAgentConfig>,
    project: String,
    key: String,
    url: String,
    mirror: Option<String>,
) {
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
    let Ok(Ok(bundle)) =
        tokio::task::spawn_blocking(move || pack_workspace_snapshot(Path::new(&root), &project))
            .await
    else {
        eprintln!("snapshot packing failed for {key}");
        return;
    };
    let absolute = |url: String| {
        if url.starts_with('/') {
            format!("{}{url}", cfg.hub_http_url.trim_end_matches('/'))
        } else {
            url
        }
    };
    // Do not include signed URLs in diagnostics. Only the attempt object gates execution.
    if upload_snapshot_to_presigned_url(&absolute(url), &bundle)
        .await
        .is_err()
    {
        eprintln!("snapshot upload failed for {key}");
        return;
    }
    if let Some(mirror) = mirror {
        if upload_snapshot_to_presigned_url(&absolute(mirror), &bundle)
            .await
            .is_err()
        {
            eprintln!("offline latest mirror failed for {key}");
        }
    }
}
