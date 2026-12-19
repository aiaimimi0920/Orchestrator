use super::*;
use anyhow::{bail, ensure};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};

const STATE_LIMIT: usize = 16 * 1024;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct PersistedNodeCredentials {
    pub hub_url: String,
    pub node_id: String,
    pub node_token: String,
}

impl std::fmt::Debug for PersistedNodeCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersistedNodeCredentials")
            .field("node_id", &self.node_id)
            .finish_non_exhaustive()
    }
}

pub(super) fn check_identity(hub: &str, id: &str) -> Result<reqwest::Url> {
    ensure!(hub.len() <= 4096, "Hub endpoint too long");
    ensure!(orch_protocol::valid_node_id(id), "invalid node ID");
    orch_drivers::control_endpoint(hub)
}

pub(super) fn check_token(value: &str) -> Result<()> {
    ensure!(
        !value.is_empty() && value.len() <= 1024 && value.bytes().all(|b| b.is_ascii_graphic()),
        "invalid node token"
    );
    Ok(())
}

pub fn read_persisted_credentials(path: &Path) -> Result<Option<PersistedNodeCredentials>> {
    let Some(meta) = orch_drivers::metadata_without_link(path)? else {
        return Ok(None);
    };
    ensure!(
        meta.is_file() && meta.len() <= STATE_LIMIT as u64,
        "invalid node credential file"
    );
    let mut bytes = Vec::new();
    File::open(path)?
        .take(STATE_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= STATE_LIMIT, "oversized node credential file");
    let creds: PersistedNodeCredentials = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("invalid node credential JSON"))?;
    check_identity(&creds.hub_url, &creds.node_id)?;
    check_token(&creds.node_token)?;
    Ok(Some(creds))
}

/// Compatibility for callers that cannot return an error. Never use an
/// unreadable state as authorization to overwrite it or to re-pair.
pub fn load_persisted_credentials(path: &Path) -> Option<PersistedNodeCredentials> {
    read_persisted_credentials(path).unwrap_or_else(|e| {
        eprintln!("failed to read node credentials: {e}");
        None
    })
}

fn matches_target(creds: &PersistedNodeCredentials, hub: &str, id: &str) -> Result<()> {
    ensure!(
        creds.node_id == id && creds.hub_url.trim_end_matches('/') == hub.trim_end_matches('/'),
        "state belongs to another Hub or node; use a separate --state-file"
    );
    Ok(())
}

// Claim a sibling with create_new before consuming a one-use code. A second
// pairing process must not rotate the same node into a different local file
// generation. A leftover reservation after a crash requires operator review.
struct Reservation<'a> {
    target: &'a Path,
    temp: PathBuf,
    file: Option<File>,
    published: bool,
    previous_token: Option<String>,
}

impl<'a> Reservation<'a> {
    fn reserve(target: &'a Path, hub: &str, id: &str) -> Result<Self> {
        check_identity(hub, id)?;
        let mut name = target
            .file_name()
            .context("missing credential filename")?
            .to_owned();
        name.push(".pairing.tmp");
        let temp = target.with_file_name(name);
        if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            let mut dir = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dir.mode(0o700);
            }
            dir.recursive(true).create(parent)?;
            orch_drivers::metadata_without_link(parent)?;
        }
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options
            .write(true)
            .create_new(true)
            .open(&temp)
            .context("cannot reserve credential file; check permissions or pending pairing")?;
        let mut reservation = Self {
            target,
            temp,
            file: Some(file),
            published: false,
            previous_token: None,
        };
        if let Some(saved) = read_persisted_credentials(target)? {
            matches_target(&saved, hub, id)?;
            reservation.previous_token = Some(saved.node_token);
        }
        Ok(reservation)
    }

    fn commit(mut self, creds: &PersistedNodeCredentials) -> Result<()> {
        check_token(&creds.node_token)?;
        let json = serde_json::to_vec_pretty(creds)?;
        ensure!(json.len() <= STATE_LIMIT, "oversized node credentials");
        let mut file = self
            .file
            .take()
            .expect("unpublished credential reservation");
        file.write_all(&json)?;
        file.sync_all()?;
        drop(file);
        let current = read_persisted_credentials(self.target)?;
        if let Some(saved) = &current {
            matches_target(saved, &creds.hub_url, &creds.node_id)?;
        }
        ensure!(
            current.map(|c| c.node_token) == self.previous_token,
            "node credentials changed during pairing"
        );
        fs::rename(&self.temp, self.target)?;
        self.published = true;
        Ok(())
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if !self.published {
            drop(self.file.take());
            if let Err(e) = fs::remove_file(&self.temp) {
                eprintln!("credential reservation cleanup failed: {e}");
            }
        }
    }
}

pub fn save_persisted_credentials(path: &Path, creds: &PersistedNodeCredentials) -> Result<()> {
    Reservation::reserve(path, &creds.hub_url, &creds.node_id)?.commit(creds)
}

pub async fn resolve_node_token(
    hub: &str,
    profile: &NodeProfile,
    path: &Path,
    token: Option<String>,
    pair: Option<String>,
) -> Result<String> {
    let id = &profile.node_id;
    check_identity(hub, id)?;
    if let Some(token) = token {
        ensure!(
            pair.is_none(),
            "pass either a node token or --pair-code, not both"
        );
        check_token(&token)?;
        return Ok(token);
    }
    if let Some(code) = pair {
        let slot = Reservation::reserve(path, hub, id)?;
        let paired = pair_node_with_hub(hub, &code, profile.clone()).await?;
        let creds = PersistedNodeCredentials {
            hub_url: hub.into(),
            node_id: paired.node_id,
            node_token: paired.node_token,
        };
        slot.commit(&creds).context(
            "Hub paired but local save failed; verify node ownership and obtain a new pairing code",
        )?;
        return Ok(creds.node_token);
    }
    let Some(saved) = read_persisted_credentials(path)? else {
        bail!("provide --pair-code, --token / ORCH_NODE_TOKEN, or an existing --state-file");
    };
    matches_target(&saved, hub, id)?;
    Ok(saved.node_token)
}
