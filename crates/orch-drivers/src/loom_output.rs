//! Only a new compiler output or a newly produced, explicitly approved tree.
mod bundle;
use super::*;
use anyhow::ensure;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::io::Read;

const LIMIT: u64 = 16 * 1024 * 1024;
const CHUNK: usize = 384 * 1024;

/// A local ownership namespace, never an HTTP destination.
pub const OTTER_SCOPE: &str = "https://otter.invalid";

pub struct Output {
    root: PathBuf,
    name: String,
    bundle: bool,
}

impl Output {
    pub fn prepare(task: &TaskRecord, dir: &Path) -> Result<Option<Self>> {
        if !task.req.wants_loom_output() {
            return Ok(None);
        }
        let output = task.req.loom_output().context("invalid compiler output")?;
        let bundle = task.req.wants_loom_bundle();
        let name = if bundle { "orch-out" } else { output };
        let root = checked_directory(dir)?;
        ensure!(
            metadata_without_link(&root.join(name))?.is_none(),
            "output already exists; use a fresh destination"
        );
        Ok(Some(Self {
            root,
            name: name.into(),
            bundle,
        }))
    }

    fn capture(&self) -> Result<Vec<u8>> {
        ensure!(
            checked_directory(&self.root)? == self.root,
            "output directory changed"
        );
        let path = self.root.join(&self.name);
        if self.bundle {
            return bundle::archive(&path);
        }
        let (file, size) = Self::open(&path, LIMIT)?;
        ensure!(size > 0, "empty build output");
        let mut bytes = Vec::with_capacity(size as usize);
        file.take(size + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 == size, "output changed");
        Ok(bytes)
    }

    fn open(path: &Path, remaining: u64) -> Result<(std::fs::File, u64)> {
        let meta = metadata_without_link(path)?.context("missing build output")?;
        ensure!(
            meta.is_file() && meta.len() <= remaining,
            "invalid output type or size"
        );
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x00200000).share_mode(1); // open the reparse point itself
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path)?;
        let opened = file.metadata()?;
        ensure!(
            opened.is_file() && !paths::is_link(&opened) && opened.len() == meta.len(),
            "output replaced"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(
                opened.nlink() == 1 && opened.ino() == meta.ino() && opened.dev() == meta.dev(),
                "linked output"
            );
        }
        #[cfg(windows)]
        ensure!(single_link(&file), "linked output");
        Ok((file, meta.len()))
    }

    pub async fn upload(
        self,
        task: &TaskRecord,
        hub: &str,
        node: &str,
        token: &str,
    ) -> Result<String> {
        ensure!(
            hub.trim_end_matches('/') != OTTER_SCOPE && !token.is_empty(),
            "missing output authority"
        );
        let url = control_endpoint(&format!("{}/v1/loom-outputs", hub.trim_end_matches('/')))?;
        self.send_parts(task, node, |_, mut part| {
            let url = url.clone();
            async move {
                part["action"] = "part".into();
                part["token"] = token.into();
                let response = shared_http_client()?
                    .post(url)
                    .json(&part)
                    .send()
                    .await
                    .map_err(|_| anyhow::anyhow!("artifact transport failed"))?;
                ensure!(response.status().as_u16() == 200, "output rejected");
                Ok(())
            }
        })
        .await
    }

    /// Capture once; the chosen transport must confirm each part before the
    /// next is encoded. There is no retry or alternate transport on failure.
    pub async fn send_parts<F, Fut>(
        self,
        task: &TaskRecord,
        node: &str,
        mut send: F,
    ) -> Result<String>
    where
        F: FnMut(usize, serde_json::Value) -> Fut,
        Fut: std::future::Future<Output = Result<()>>,
    {
        let bytes = tokio::task::spawn_blocking(move || self.capture()).await??;
        let hash = hex::encode(Sha256::digest(&bytes));
        for (idx, data) in bytes.chunks(CHUNK).enumerate() {
            send(
                idx,
                serde_json::json!({
                    "node_id":node,"task":task.task_id,"created":task.created_at_ms,
                    "hash":hash,"size":bytes.len(),"idx":idx,"data":STANDARD.encode(data)
                }),
            )
            .await?;
        }
        Ok(hash)
    }
}

#[cfg(windows)]
fn single_link(file: &std::fs::File) -> bool {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct StandardInfo {
        allocation: i64,
        size: i64,
        links: u32,
        delete_pending: u8,
        directory: u8,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            handle: *mut std::ffi::c_void,
            class: i32,
            info: *mut StandardInfo,
            size: u32,
        ) -> i32;
    }
    let mut info = std::mem::MaybeUninit::<StandardInfo>::uninit();
    // SAFETY: the file outlives the call, FileStandardInfo=1, and success
    // initializes the full FILE_STANDARD_INFO buffer.
    unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            1,
            info.as_mut_ptr(),
            std::mem::size_of::<StandardInfo>() as u32,
        ) != 0
            && info.assume_init().links == 1
    }
}
