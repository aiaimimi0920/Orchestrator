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
use orch_protocol::MAX_SNAPSHOT_BYTES;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;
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
    // Count the JSON envelope, including the final 64-byte hex digest.
    // Each file is accounted for before allocating its base64 content.
    let mut wire_bytes = serde_json::to_vec(&WorkspaceSnapshotBundle {
        format_version: 1,
        project_id: project_id.into(),
        files: Vec::new(),
        bundle_sha256: "0".repeat(64),
    })?
    .len();
    tree::check_root(workspace_root)?;
    let mut raw = Vec::with_capacity(65_536);
    tree::walk(workspace_root, "", false, &mut |path, rel| {
        raw.clear();
        std::fs::File::open(path)?
            .take(MAX_SINGLE_FILE_BYTES + 1)
            .read_to_end(&mut raw)?;
        ensure!(
            raw.len() as u64 <= MAX_SINGLE_FILE_BYTES,
            "file grew during snapshot: {rel}"
        );
        let sha256 = hex::encode(Sha256::digest(&raw));
        let unchanged = baseline_digests.get(rel) == Some(&sha256);
        let mut entry = SnapshotFileEntry {
            rel_path: rel.into(),
            size_bytes: raw.len() as u64,
            sha256,
            content_b64: String::new(),
            unchanged,
        };
        struct ByteCounter(usize);
        impl std::io::Write for ByteCounter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0 += buf.len();
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut entry_len = ByteCounter(0);
        serde_json::to_writer(&mut entry_len, &entry)?;
        wire_bytes += usize::from(!files.is_empty()) + entry_len.0;
        if !unchanged {
            wire_bytes += raw.len().div_ceil(3) * 4;
        }
        ensure!(
            wire_bytes <= MAX_SNAPSHOT_BYTES,
            "snapshot exceeds 32 MiB encoded limit"
        );
        if !unchanged {
            entry.content_b64 = B64.encode(&raw);
        }
        files.push(entry);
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
        // Build no quadratic prefix index for a single untrusted, deeply nested path.
        ensure!(
            rel.len() <= 4096 && rel.split('/').count() <= 64,
            "snapshot path exceeds limits"
        );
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
    unpack(bundle, dest_root, true)
}

/// Operator downloads are not mirrors. Never prune or replace local contents,
/// even if another process creates a file after the empty-directory check.
pub fn restore_new_workspace(bundle: &WorkspaceSnapshotBundle, dest_root: &Path) -> Result<usize> {
    unpack(bundle, dest_root, false)
}

fn unpack(bundle: &WorkspaceSnapshotBundle, dest_root: &Path, mirror: bool) -> Result<usize> {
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
    if !mirror {
        tree::require_empty(dest_root)?;
    }
    let paths = manifest_paths(&bundle.files)?;
    let mut pending = Vec::new();
    let mut raw_buf = Vec::new();
    let mut read_buf = [0u8; 65_536];
    let mut hex_buf = [0u8; 64];
    for (idx, f) in bundle.files.iter().enumerate() {
        let path = tree::target(dest_root, &f.rel_path)?;
        ensure!(
            f.size_bytes <= MAX_SINGLE_FILE_BYTES,
            "oversized snapshot entry: {}",
            f.rel_path
        );
        let matches = match std::fs::metadata(&path) {
            Ok(meta) if meta.len() == f.size_bytes => {
                let mut file = std::fs::File::open(&path)?;
                let mut hasher = Sha256::new();
                loop {
                    let n = file.read(&mut read_buf)?;
                    if n == 0 {
                        break;
                    }
                    hasher.update(&read_buf[..n]);
                }
                hex::encode_to_slice(hasher.finalize(), &mut hex_buf).expect("sha256 hex");
                hex_buf.as_slice() == f.sha256.as_bytes()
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
            raw_buf.clear();
            B64.decode_vec(&f.content_b64, &mut raw_buf)
                .with_context(|| format!("invalid base64 for {}", f.rel_path))?;
            hex::encode_to_slice(Sha256::digest(&raw_buf), &mut hex_buf).expect("sha256 hex");
            ensure!(
                raw_buf.len() as u64 == f.size_bytes && hex_buf.as_slice() == f.sha256.as_bytes(),
                "snapshot size or SHA-256 mismatch: {}",
                f.rel_path
            );
            if !matches {
                pending.push((path, idx));
            }
        }
    }
    std::fs::create_dir_all(dest_root)?;
    let count = pending.len();
    if !mirror {
        tree::require_empty(dest_root)?;
        for (path, idx) in pending {
            raw_buf.clear();
            B64.decode_vec(&bundle.files[idx].content_b64, &mut raw_buf)
                .expect("validated base64");
            tree::create_file(&path, &raw_buf)?;
        }
        return Ok(count);
    }
    for (path, idx) in pending {
        raw_buf.clear();
        B64.decode_vec(&bundle.files[idx].content_b64, &mut raw_buf)
            .expect("validated base64");
        tree::write_file(&path, &raw_buf)?;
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

pub fn encode_bundle(bundle: &WorkspaceSnapshotBundle) -> Result<Vec<u8>> {
    let est = (bundle.transmitted_payload_bytes() + bundle.files.len() * 144 + 128)
        .min(MAX_SNAPSHOT_BYTES + 4096);
    let mut body = Vec::with_capacity(est);
    serde_json::to_writer(&mut body, bundle)?;
    ensure!(
        body.len() <= MAX_SNAPSHOT_BYTES,
        "snapshot exceeds 32 MiB encoded limit"
    );
    Ok(body)
}

pub async fn upload_snapshot_to_presigned_url(
    presigned_put_url: &str,
    bundle: &WorkspaceSnapshotBundle,
) -> Result<()> {
    let body = encode_bundle(bundle)?;
    upload_encoded_snapshot_to_presigned_url(presigned_put_url, body).await
}

pub async fn upload_encoded_snapshot_to_presigned_url(
    presigned_put_url: &str,
    body: impl Into<reqwest::Body>,
) -> Result<()> {
    let target = crate::endpoint::transfer_endpoint(presigned_put_url)?;
    let resp = crate::shared_http_client()?
        .put(target)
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

#[cfg(test)]
mod tests;
