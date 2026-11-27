//! Content-Addressed Incremental Workspace Snapshot Archiver & WAN Transfer.
//!
//! - Excludes heavy build caches & local runtime state (`target/`, `node_modules/`, `.git/`, `.wrangler/`, `.tmp/`, `Release/`, `*.sqlite3*`)
//! - Supports **Delta Packing (`pack_workspace_snapshot_delta`)**: omits `content_b64` payload for files
//!   whose `(rel_path, sha256)` already exist in the baseline manifest, cutting WAN upload/download bytes dramatically!
//! - Skips redundant disk writes during `unpack_workspace_snapshot` when target files already match `size_bytes` + `sha256`
//! - Removes stale files in `dest_root` that were deleted from the new snapshot manifest.

mod tree;
use anyhow::{ensure, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

const MAX_SINGLE_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotFileEntry {
    pub rel_path: String,
    pub size_bytes: u64,
    pub sha256: String,
    /// Empty when `unchanged == true` in a delta snapshot bundle.
    #[serde(default)]
    pub content_b64: String,
    #[serde(default)]
    pub unchanged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSnapshotBundle {
    pub format_version: u32,
    pub project_id: String,
    pub files: Vec<SnapshotFileEntry>,
    pub bundle_sha256: String,
}

impl WorkspaceSnapshotBundle {
    /// Builds a `(rel_path -> sha256)` index suitable for generating subsequent delta snapshots.
    pub fn digest_index(&self) -> BTreeMap<String, String> {
        self.files
            .iter()
            .map(|f| (f.rel_path.clone(), f.sha256.clone()))
            .collect()
    }

    /// Total encoded payload bytes carried in `content_b64` across this bundle.
    pub fn transmitted_payload_bytes(&self) -> usize {
        self.files.iter().map(|f| f.content_b64.len()).sum()
    }
}

pub fn pack_workspace_snapshot(
    workspace_root: &Path,
    project_id: &str,
) -> Result<WorkspaceSnapshotBundle> {
    pack_workspace_snapshot_delta(workspace_root, project_id, &BTreeMap::new())
}

/// Packs a workspace snapshot while omitting `content_b64` for any file whose SHA-256 matches `baseline_digests`.
pub fn pack_workspace_snapshot_delta(
    workspace_root: &Path,
    project_id: &str,
    baseline_digests: &BTreeMap<String, String>,
) -> Result<WorkspaceSnapshotBundle> {
    let mut files = Vec::new();
    tree::check_root(workspace_root)?;
    tree::walk(workspace_root, "", false, &mut |path, rel| {
        let raw = std::fs::read(path)?;
        ensure!(
            raw.len() as u64 <= MAX_SINGLE_FILE_BYTES,
            "file grew during snapshot: {rel}"
        );
        let sha256 = hex::encode(Sha256::digest(&raw));
        let unchanged = baseline_digests.get(rel) == Some(&sha256);
        files.push(SnapshotFileEntry {
            rel_path: rel.into(),
            size_bytes: raw.len() as u64,
            sha256,
            content_b64: if unchanged {
                String::new()
            } else {
                B64.encode(&raw)
            },
            unchanged,
        });
        Ok(())
    })?;
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    manifest_paths(&files)?;
    let bundle_sha256 = compute_manifest_digest(&files);

    Ok(WorkspaceSnapshotBundle {
        format_version: 1,
        project_id: project_id.to_string(),
        files,
        bundle_sha256,
    })
}

fn compute_manifest_digest(files: &[SnapshotFileEntry]) -> String {
    let mut hasher = Sha256::new();
    for f in files {
        hasher.update(f.rel_path.as_bytes());
        hasher.update(b":");
        hasher.update(f.sha256.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

/// Detect duplicates, conflicting directory spellings, and file/directory collisions
/// before writing. A bundle packed on Linux must also have unambiguous Windows paths.
fn manifest_paths(files: &[SnapshotFileEntry]) -> Result<BTreeMap<String, (&str, bool)>> {
    let mut paths = BTreeMap::new();
    for f in files {
        let rel = f.rel_path.as_str();
        for (end, is_dir) in rel
            .match_indices('/')
            .map(|(i, _)| (i, true))
            .chain(std::iter::once((rel.len(), false)))
        {
            let spelling = &rel[..end];
            if let Some(previous) = paths.insert(spelling.to_lowercase(), (spelling, is_dir)) {
                ensure!(
                    is_dir && previous == (spelling, true),
                    "duplicate or conflicting snapshot path: {rel}"
                );
            }
        }
    }
    Ok(paths)
}

/// Extracts `WorkspaceSnapshotBundle` into `dest_root`, skipping disk writes for files whose
/// on-disk content already matches `sha256`, and returning the number of newly written files.
pub fn unpack_workspace_snapshot(
    bundle: &WorkspaceSnapshotBundle,
    dest_root: &Path,
) -> Result<usize> {
    if bundle.format_version != 1 {
        anyhow::bail!(
            "unsupported snapshot format_version {}",
            bundle.format_version
        );
    }

    let computed_bundle = compute_manifest_digest(&bundle.files);
    if computed_bundle != bundle.bundle_sha256 {
        anyhow::bail!("snapshot bundle manifest SHA-256 mismatch");
    }

    tree::check_root(dest_root)?;
    let paths = manifest_paths(&bundle.files)?;
    let mut pending = Vec::new();
    for f in &bundle.files {
        let path = tree::target(dest_root, &f.rel_path)?;
        ensure!(
            f.size_bytes <= MAX_SINGLE_FILE_BYTES,
            "oversized snapshot entry: {}",
            f.rel_path
        );
        let matches = match std::fs::metadata(&path) {
            Ok(meta) if meta.len() == f.size_bytes => {
                hex::encode(Sha256::digest(std::fs::read(&path)?)) == f.sha256
            }
            Ok(_) => false,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        if f.unchanged {
            ensure!(
                matches && f.content_b64.is_empty(),
                "delta entry '{}' has no matching baseline or carries unexpected data",
                f.rel_path
            );
        } else {
            ensure!(
                f.content_b64.len() as u64 == 4 * f.size_bytes.div_ceil(3),
                "encoded size mismatch: {}",
                f.rel_path
            );
            let raw = B64
                .decode(&f.content_b64)
                .with_context(|| format!("invalid base64 for {}", f.rel_path))?;
            ensure!(
                raw.len() as u64 == f.size_bytes && hex::encode(Sha256::digest(&raw)) == f.sha256,
                "snapshot size or SHA-256 mismatch: {}",
                f.rel_path
            );
            if !matches {
                pending.push((path, raw));
            }
        }
    }
    std::fs::create_dir_all(dest_root)?;
    let count = pending.len();
    for (path, raw) in pending {
        tree::write_file(&path, &raw)?;
    }
    tree::walk(dest_root, "", true, &mut |path, rel| {
        let retained = paths
            .get(&rel.to_lowercase())
            .is_some_and(|&(spelling, is_dir)| !is_dir && (cfg!(windows) || spelling == rel));
        if !retained {
            std::fs::remove_file(path)?;
        }
        Ok(())
    })?;
    Ok(count)
}

pub async fn upload_snapshot_to_presigned_url(
    presigned_put_url: &str,
    bundle: &WorkspaceSnapshotBundle,
) -> Result<()> {
    let body = serde_json::to_vec(bundle)?;
    let resp = crate::shared_http_client()
        .put(presigned_put_url)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    if !resp.status().is_success() {
        anyhow::bail!("R2 presigned PUT failed with HTTP {}", resp.status());
    }
    Ok(())
}

pub async fn upload_snapshot_to_google_drive(
    access_token: &str,
    object_name: &str,
    bundle: &WorkspaceSnapshotBundle,
) -> Result<String> {
    let boundary = "orch_gdrive_snapshot_boundary_v1";
    let metadata = serde_json::json!({
        "name": object_name,
        "mimeType": "application/json"
    });
    let bundle_json = serde_json::to_string(bundle)?;
    let multipart_body = format!(
        "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n--{boundary}\r\nContent-Type: application/json\r\n\r\n{bundle_json}\r\n--{boundary}--"
    );

    let resp = crate::shared_http_client()
        .post("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart")
        .bearer_auth(access_token)
        .header(
            "Content-Type",
            format!("multipart/related; boundary={boundary}"),
        )
        .body(multipart_body)
        .send()
        .await?;
    if !resp.status().is_success() {
        anyhow::bail!("Google Drive upload failed with HTTP {}", resp.status());
    }
    let v: serde_json::Value = resp.json().await?;
    Ok(v.get("id")
        .and_then(|s| s.as_str())
        .unwrap_or_default()
        .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prune_preserves_excluded_and_oversized_local_files() {
        let root = std::env::temp_dir().join(format!("snap-retention-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let empty = pack_workspace_snapshot(&root, "sample").unwrap();
        for rel in [
            "cache.sqlite3",
            "cache.sqlite3-wal",
            "a.tmp",
            "target-fast/bin",
            "tmp-test/data",
            ".git",
        ] {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"local").unwrap();
        }
        let large = root.join("large.dat");
        std::fs::File::create(&large)
            .unwrap()
            .set_len(MAX_SINGLE_FILE_BYTES + 1)
            .unwrap();
        std::fs::write(root.join("old.rs"), "stale").unwrap();
        assert_eq!(
            pack_workspace_snapshot(&root, "sample")
                .unwrap()
                .files
                .len(),
            1
        );
        assert_eq!(unpack_workspace_snapshot(&empty, &root).unwrap(), 0);
        assert!(!root.join("old.rs").exists());
        for rel in [
            "cache.sqlite3",
            "cache.sqlite3-wal",
            "a.tmp",
            "target-fast/bin",
            "tmp-test/data",
            ".git",
        ] {
            assert_eq!(std::fs::read(root.join(rel)).unwrap(), b"local");
        }
        assert_eq!(
            std::fs::metadata(large).unwrap().len(),
            MAX_SINGLE_FILE_BYTES + 1
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn invalid_later_entry_is_rejected_before_writing_or_pruning() {
        let root = std::env::temp_dir().join(format!("snap-validation-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("old"), "original").unwrap();
        let mut bundle = pack_workspace_snapshot(&root, "sample").unwrap();
        bundle.files[0].rel_path = "new".into();
        let first = bundle.files[0].clone();
        for kind in ["size", "duplicate", "alias", "delta", "conflict"] {
            let mut last = first.clone();
            last.rel_path = "last".into();
            match kind {
                "size" => last.size_bytes += 1,
                "duplicate" => last.rel_path = "NEW".into(),
                "alias" => last.rel_path = "dir/./file".into(),
                "delta" => {
                    last.unchanged = true;
                    last.content_b64.clear();
                }
                _ => last.rel_path = "new/file".into(),
            }
            bundle.files = vec![first.clone(), last];
            bundle.bundle_sha256 = compute_manifest_digest(&bundle.files);
            assert!(unpack_workspace_snapshot(&bundle, &root).is_err(), "{kind}");
            assert!(!root.join("new").exists());
            assert_eq!(std::fs::read(root.join("old")).unwrap(), b"original");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshot_delta_skips_unchanged_payloads_and_blocks_path_traversal() {
        let tmp = std::env::temp_dir().join(format!(
            "orch_snap_delta_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let src = tmp.join("src_proj");
        let dst = tmp.join("dst_proj");
        std::fs::create_dir_all(src.join("src")).unwrap();
        std::fs::create_dir_all(src.join("target").join("debug")).unwrap();

        std::fs::write(src.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        std::fs::write(
            src.join("src").join("lib.rs"),
            "pub fn answer() -> i32 { 42 }\n".repeat(50),
        )
        .unwrap();
        std::fs::write(src.join("target").join("debug").join("demo.exe"), b"binary").unwrap();

        let full_bundle = pack_workspace_snapshot(&src, "demo").unwrap();
        assert_eq!(full_bundle.files.len(), 2);
        let full_bytes = full_bundle.transmitted_payload_bytes();
        assert!(full_bytes > 1000);

        let written_initial = unpack_workspace_snapshot(&full_bundle, &dst).unwrap();
        assert_eq!(written_initial, 2);

        // Modify ONLY Cargo.toml; keep large src/lib.rs unchanged -> delta snapshot transmits tiny payload!
        let baseline = full_bundle.digest_index();
        std::fs::write(
            src.join("Cargo.toml"),
            "[package]\nname = \"demo\"\nversion = \"0.2.0\"\n",
        )
        .unwrap();
        let delta_bundle = pack_workspace_snapshot_delta(&src, "demo", &baseline).unwrap();
        let delta_bytes = delta_bundle.transmitted_payload_bytes();
        assert!(
            delta_bytes < full_bytes / 5,
            "delta payload ({delta_bytes}B) should be much smaller than full payload ({full_bytes}B)"
        );

        let written_delta = unpack_workspace_snapshot(&delta_bundle, &dst).unwrap();
        assert_eq!(
            written_delta, 1,
            "only the 1 modified file should be rewritten"
        );

        // Stale deleted files in dst must be pruned upon subsequent unpack!
        std::fs::write(dst.join("src").join("stale_orphan.rs"), "// orphan\n").unwrap();
        assert!(dst.join("src").join("stale_orphan.rs").exists());
        let written_prune = unpack_workspace_snapshot(&delta_bundle, &dst).unwrap();
        assert_eq!(written_prune, 0);
        assert!(
            !dst.join("src").join("stale_orphan.rs").exists(),
            "stale deleted file must be pruned from warm destination"
        );

        // Path traversal must fail closed
        let mut evil = full_bundle;
        evil.files[0].rel_path = "../escaped.txt".into();
        evil.bundle_sha256 = compute_manifest_digest(&evil.files);
        assert!(unpack_workspace_snapshot(&evil, &dst).is_err());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
