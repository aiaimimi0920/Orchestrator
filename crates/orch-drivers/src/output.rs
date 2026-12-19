use orch_protocol::EventStreamKind;
use tokio::sync::mpsc;

pub use orch_protocol::{log_preview, LOG_LINE_BYTES};

fn is_credential_env_key(name: &str) -> bool {
    name.eq_ignore_ascii_case("ORCH_MCP_TOKEN")
        || name.eq_ignore_ascii_case("ORCH_GOOGLE_ACCESS_TOKEN")
        || name.eq_ignore_ascii_case("ORCH_CLOUDFLARE_SCOPED_CREDENTIAL")
        || (name
            .get(..11)
            .is_some_and(|p| p.eq_ignore_ascii_case("ORCH_LEASE_"))
            && name
                .len()
                .checked_sub(6)
                .and_then(|idx| name.get(idx..))
                .is_some_and(|s| s.eq_ignore_ascii_case("_TOKEN")))
}

/// Prevent accidental echo of the credentials we provide. Not a sandbox:
/// trusted commands can still split, transform or transmit their own input.
pub(super) fn child_credentials(env: &std::collections::BTreeMap<String, String>) -> Vec<String> {
    if env.is_empty() {
        return Vec::new();
    }
    credential_forms(env.iter().filter_map(|(name, value)| {
        (!value.is_empty() && is_credential_env_key(name)).then_some(value.as_str())
    }))
}

/// Child events and webhook responses are often JSON; a quoted token must
/// not survive in the raw log even when the parsed question was redacted.
pub(super) fn credential_forms<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut secrets = Vec::new();
    for value in values {
        if value.is_empty() {
            continue;
        }
        if value.bytes().any(|b| b < 0x20 || matches!(b, b'"' | b'\\')) {
            let quoted = serde_json::to_string(value).expect("JSON string");
            let escaped = &quoted[1..quoted.len() - 1];
            if escaped != value {
                secrets.push(escaped.to_owned());
            }
        }
        if value.contains('\n') {
            secrets.extend(value.lines().filter(|s| !s.is_empty()).map(str::to_owned));
        }
        secrets.push(value.to_owned());
    }
    secrets.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    secrets.dedup();
    secrets
}

pub(super) fn mask(mut text: String, secrets: &[String]) -> String {
    let Some(shortest) = secrets.last() else {
        return text;
    };
    if text.len() < shortest.len() {
        return text;
    }
    for secret in secrets {
        if text.len() >= secret.len() && text.contains(secret) {
            if secret.len() < "[redacted]".len() {
                return "[redacted]".into();
            }
            text = text.replace(secret, "[redacted]");
        }
    }
    text
}

/// Never hold up pipe drainage or the cancellation future for a slow
/// consumer. The node records any admission losses separately from output.
pub trait TaskLogSink: Send + Sync {
    fn emit(&self, entry: (EventStreamKind, String));
}

// Keep existing embedders source-compatible; orch-node uses a bounded sink.
impl TaskLogSink for mpsc::UnboundedSender<(EventStreamKind, String)> {
    fn emit(&self, entry: (EventStreamKind, String)) {
        let _ = self.send(entry);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_short_circuits_short_lines_and_redacts_escaped_and_multiline_secrets() {
        let forms = credential_forms([
            "orch_mcp_agent1_0123456789abcdef0123456789abcdef",
            "line1-secret\nline2-\"quoted\"",
        ]);
        // Fast path: lines shorter than shortest secret bypass all substring scans.
        assert_eq!(mask("ok".into(), &forms), "ok");
        assert_eq!(
            mask(
                r#"{"token":"line1-secret\nline2-\"quoted\""}"#.into(),
                &forms
            ),
            r#"{"token":"[redacted]"}"#
        );
        assert_eq!(
            mask("leaked line1-secret here".into(), &forms),
            "leaked [redacted] here"
        );
        // Short secret (< "[redacted]".len()) redacts entire line to prevent length oracle / amplification.
        let short_forms = credential_forms(["tiny"]);
        assert_eq!(mask("val=tiny".into(), &short_forms), "[redacted]");
    }
}
