use super::DelegatedMcpContext;
use crate::control_endpoint;
use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use tokio::process::Command;

/// Keep the user's ordinary toolchain environment but not the supervisor's
/// authority or an unrelated parent task. Callers add per-task grants afterwards.
pub(super) fn payload_command(program: &str) -> Command {
    Command::from(helper_command(program))
}

fn is_supervisor_secret_env(name: &std::ffi::OsStr) -> bool {
    let raw = name.to_string_lossy();
    raw.get(..5)
        .is_some_and(|p| p.eq_ignore_ascii_case("ORCH_"))
        || raw.eq_ignore_ascii_case("LOOM_DAEMON_TOKEN")
        || raw.eq_ignore_ascii_case("NACCOUNT_ORCH_CLIENT_SECRET")
        || raw.eq_ignore_ascii_case("CLOUDFLARE_API_TOKEN")
}

pub(super) fn helper_command(program: &str) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    for (name, _) in std::env::vars_os() {
        if is_supervisor_secret_env(&name) {
            command.env_remove(name);
        }
    }
    command
}

pub(super) fn inject_mcp(
    env: &mut BTreeMap<String, String>,
    ctx: &DelegatedMcpContext<'_>,
    requested: Option<&str>,
) -> Result<()> {
    let hub = ctx.hub_http_url.trim_end_matches('/');
    let canonical = (!hub.is_empty())
        .then(|| control_endpoint(&format!("{hub}/mcp")))
        .transpose()
        .context("invalid Hub MCP endpoint")?;
    let supplied = requested
        .map(control_endpoint)
        .transpose()
        .context("invalid MCP endpoint")?;
    if let Some(token) = ctx.delegated_mcp_token {
        let expected = canonical.as_ref().context("missing Hub MCP endpoint")?;
        ensure!(
            supplied.as_ref().is_none_or(|url| url == expected),
            "delegated MCP endpoint must match the configured Hub workspace"
        );
        ensure!(
            !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic()),
            "invalid delegated token"
        );
        env.insert("ORCH_MCP_TOKEN".into(), token.into());
    }
    if let Some(url) = supplied.or(canonical) {
        env.insert("ORCH_MCP_URL".into(), url.into());
    }
    Ok(())
}
