use super::*;
use anyhow::ensure;
use std::io::Read;
#[cfg(test)]
mod tests;

pub fn app_endpoint(base: &str, action: &str) -> Result<reqwest::Url> {
    let mut url = control_endpoint(base)?;
    let action = action.strip_prefix('/').unwrap_or(action);
    ensure!(
        action.len() <= 1024
            && action
                .split('/')
                .all(|segment| !matches!(segment, "" | "." | "..")
                    && segment.bytes().all(
                        |c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_' | b'~')
                    )),
        "invalid application action path"
    );
    url.path_segments_mut()
        .map_err(|_| anyhow::anyhow!("invalid application base"))?
        .pop_if_empty()
        .extend(action.split('/'));
    Ok(url)
}

pub(super) fn bearer(name: &str) -> Result<String> {
    ensure!(
        valid_env_name(name),
        "expected a dedicated webhook bearer variable"
    );
    let token = std::env::var(name)
        .map_err(|_| anyhow::anyhow!("configured webhook bearer unavailable"))?;
    ensure!(
        !token.is_empty() && token.len() <= 8192 && token.bytes().all(|b| b.is_ascii_graphic()),
        "invalid configured webhook bearer"
    );
    Ok(token)
}

fn valid_env_name(name: &str) -> bool {
    // payload_command strips the entire supervisor namespace, including
    // these names, before spawning jobs and workspace helpers.
    name.starts_with("ORCH_WEBHOOK_")
        && name.len() > "ORCH_WEBHOOK_".len()
        && name.len() <= 128
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

impl GenericAppManifest {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.app_id.is_empty()
                && self.app_id.len() <= 128
                && self
                    .app_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')),
            "invalid app_id"
        );
        ensure!(
            !self.display_name.trim().is_empty()
                && !self.display_name.chars().any(char::is_control)
                && self.display_name.len() <= 512,
            "invalid display_name"
        );
        match &self.trigger {
            GenericTriggerSpec::HttpWebhook {
                base_url,
                health_path,
                bearer_env,
            } => {
                app_endpoint(base_url, health_path.as_deref().unwrap_or("health"))?;
                if let Some(name) = bearer_env {
                    bearer(name)?;
                }
            }
            GenericTriggerSpec::LocalIpc {
                pipe_or_socket_path,
            } => ipc::validate(pipe_or_socket_path)?,
            GenericTriggerSpec::ManagedCli {
                executable,
                working_dir,
                default_args,
            } => {
                ensure!(
                    !executable.trim().is_empty()
                        && !executable.chars().any(char::is_control)
                        && default_args.iter().all(|a| !a.contains('\0')),
                    "invalid managed CLI"
                );
                if let Some(dir) = working_dir {
                    checked_directory(Path::new(dir))?;
                }
            }
        }
        Ok(())
    }

    /// Without an explicit health route this describes static registration,
    /// not a guarantee of application availability.
    pub async fn startup_health(&self) -> Result<bool> {
        let GenericTriggerSpec::HttpWebhook {
            base_url,
            health_path: Some(path),
            bearer_env,
        } = &self.trigger
        else {
            return Ok(true);
        };
        let mut req = shared_http_client()?
            .get(app_endpoint(base_url, path)?)
            .timeout(Duration::from_secs(2));
        if let Some(name) = bearer_env {
            req = req.bearer_auth(bearer(name)?);
        }
        Ok(req.send().await.is_ok_and(|r| r.status().is_success()))
    }
}

pub fn try_load_generic_app_manifests(dir: &Path) -> Result<Vec<GenericAppManifest>> {
    let mut names = std::collections::BTreeSet::from(["loom".to_owned(), "beaver".to_owned()]);
    let mut out = Vec::new();
    for entry in std::fs::read_dir(checked_directory(dir)?)? {
        let p = entry?.path();
        if !p
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("toml"))
        {
            continue;
        }
        ensure!(out.len() < 64, "too many application manifests");
        ensure!(
            metadata_without_link(&p)?.is_some_and(|m| m.is_file() && m.len() <= 65536),
            "invalid application manifest file: {}",
            p.display()
        );
        let mut raw = String::new();
        std::fs::File::open(&p)?
            .take(65537)
            .read_to_string(&mut raw)?;
        ensure!(raw.len() <= 65536, "application manifest too large");
        let m: GenericAppManifest = toml::from_str(&raw)
            .map_err(|_| anyhow::anyhow!("invalid application manifest: {}", p.display()))?;
        m.validate()
            .with_context(|| format!("invalid application manifest: {}", p.display()))?;
        ensure!(
            names.insert(m.app_id.to_ascii_lowercase()),
            "duplicate or reserved app_id: {}",
            m.app_id
        );
        out.push(m);
    }
    out.sort_by(|a, b| a.app_id.cmp(&b.app_id));
    Ok(out)
}

/// Compatibility: never publish a partially loaded application directory.
pub fn load_generic_app_manifests(dir: &Path) -> Vec<GenericAppManifest> {
    try_load_generic_app_manifests(dir).unwrap_or_else(|e| {
        eprintln!("application registration disabled: {e:#}");
        Vec::new()
    })
}
