use orch_protocol::AgentKind;
use serde::Deserialize;
use std::borrow::Cow;
use std::collections::BTreeMap;

pub fn build_agent_session_command(
    agent: &AgentKind,
    original_prompt: &str,
    effective_prompt: &str,
    extra_args: &[String],
    existing_session_id: Option<&str>,
    is_resume: bool,
    env_map: &mut BTreeMap<String, String>,
) -> (String, Vec<String>) {
    if !is_resume {
        return build_agent_command(agent, effective_prompt, extra_args);
    }
    if let Some(sid) = existing_session_id {
        match agent {
            AgentKind::Codex => {
                let mut args = vec![
                    "exec".to_string(),
                    "resume".to_string(),
                    sid.to_string(),
                    effective_prompt.to_string(),
                ];
                args.extend_from_slice(extra_args);
                return ("codex".to_string(), args);
            }
            AgentKind::ClaudeCode => {
                let mut args = vec![
                    "-p".to_string(),
                    effective_prompt.to_string(),
                    "--resume".to_string(),
                    sid.to_string(),
                    "--output-format".to_string(),
                    "stream-json".to_string(),
                    "--verbose".to_string(),
                ];
                args.extend_from_slice(extra_args);
                return ("claude".to_string(), args);
            }
            AgentKind::GeminiCli => {
                let mut args = vec![
                    "--resume".to_string(),
                    sid.to_string(),
                    "-p".to_string(),
                    effective_prompt.to_string(),
                ];
                args.extend_from_slice(extra_args);
                return ("gemini".to_string(), args);
            }
            AgentKind::CustomCli => {
                env_map.insert("ORCH_RESUME_SESSION_ID".into(), sid.to_string());
                return build_agent_command(agent, effective_prompt, extra_args);
            }
        }
    }
    let combined = format!(
        "Previous task context:\n{original_prompt}\n\nOperator follow-up instruction:\n{effective_prompt}"
    );
    build_agent_command(agent, &combined, extra_args)
}

fn find_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle))
}

#[derive(Deserialize)]
struct SessionProbe<'a> {
    #[serde(borrow, default)]
    session_id: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    thread_id: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    conversation_id: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct QuestionProbe<'a> {
    #[serde(borrow, default)]
    orch_awaiting_input: Option<Cow<'a, str>>,
}

pub fn extract_agent_session_id(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("[ORCH_SESSION_ID]") {
        let s = rest.trim();
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    if let Some(idx) = find_ascii_case_insensitive(trimmed.as_bytes(), b"session id:") {
        let candidate = trimmed[idx + "session id:".len()..]
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_');
        if candidate.len() >= 6 {
            return Some(candidate.to_string());
        }
    }
    if trimmed.starts_with('{') && (trimmed.contains("_id") || trimmed.contains("\\u")) {
        if let Ok(probe) = serde_json::from_str::<SessionProbe<'_>>(trimmed) {
            for candidate in [probe.session_id, probe.thread_id, probe.conversation_id]
                .into_iter()
                .flatten()
            {
                let s = candidate.trim();
                if !s.is_empty() {
                    return Some(s.to_string());
                }
            }
        }
    }
    None
}

pub fn extract_awaiting_input_question(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("[ORCH_AWAITING_INPUT]") {
        let q = rest.trim();
        if !q.is_empty() {
            return Some(q.to_string());
        }
    }
    if trimmed.starts_with('{')
        && (trimmed.contains("orch_awaiting_input") || trimmed.contains("\\u"))
    {
        if let Ok(probe) = serde_json::from_str::<QuestionProbe<'_>>(trimmed) {
            if let Some(q) = probe.orch_awaiting_input {
                let q = q.trim();
                if !q.is_empty() {
                    return Some(q.to_string());
                }
            }
        }
    }
    None
}

pub fn build_agent_command(
    agent: &AgentKind,
    prompt: &str,
    extra_args: &[String],
) -> (String, Vec<String>) {
    match agent {
        AgentKind::Codex => {
            let mut args = vec!["exec".to_string(), prompt.to_string()];
            args.extend_from_slice(extra_args);
            ("codex".to_string(), args)
        }
        AgentKind::ClaudeCode => {
            let mut args = vec![
                "-p".to_string(),
                prompt.to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--verbose".to_string(),
            ];
            args.extend_from_slice(extra_args);
            ("claude".to_string(), args)
        }
        AgentKind::GeminiCli => {
            let mut args = vec!["-p".to_string(), prompt.to_string()];
            args.extend_from_slice(extra_args);
            ("gemini".to_string(), args)
        }
        AgentKind::CustomCli => {
            let bin = extra_args
                .first()
                .cloned()
                .unwrap_or_else(|| "echo".to_string());
            let mut args: Vec<String> = extra_args.iter().skip(1).cloned().collect();
            args.push(prompt.to_string());
            (bin, args)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_expected_agent_cli_invocations_and_resume_commands() {
        let (bin, args) = build_agent_command(&AgentKind::Codex, "Fix unit tests", &[]);
        assert_eq!(bin, "codex");
        assert_eq!(args, vec!["exec", "Fix unit tests"]);

        let (bin2, args2) = build_agent_command(&AgentKind::ClaudeCode, "Refactor module", &[]);
        assert_eq!(bin2, "claude");
        assert!(args2.contains(&"stream-json".to_string()));

        let (bin3, args3) = build_agent_command(&AgentKind::GeminiCli, "Audit docs", &[]);
        assert_eq!(bin3, "gemini");
        assert_eq!(args3, vec!["-p", "Audit docs"]);

        let mut env_map = BTreeMap::new();
        let (r_bin, r_args) = build_agent_session_command(
            &AgentKind::Codex,
            "Initial prompt",
            "Also add integration tests",
            &[],
            Some("sess_abc_123"),
            true,
            &mut env_map,
        );
        assert_eq!(r_bin, "codex");
        assert_eq!(
            r_args,
            vec![
                "exec",
                "resume",
                "sess_abc_123",
                "Also add integration tests"
            ]
        );

        assert_eq!(
            extract_agent_session_id(r#"{"type":"system","session_id":"claude-sess-42"}"#)
                .as_deref(),
            Some("claude-sess-42")
        );
        assert_eq!(
            extract_agent_session_id("OpenAI Codex — session id: 019a4f8b-9c22").as_deref(),
            Some("019a4f8b-9c22")
        );
        assert_eq!(
            extract_awaiting_input_question("[ORCH_AWAITING_INPUT] Keep legacy v1 endpoint?")
                .as_deref(),
            Some("Keep legacy v1 endpoint?")
        );
        assert_eq!(
            extract_agent_session_id("Codex CLI — Session ID: 019a4f8b_UPPER").as_deref(),
            Some("019a4f8b_UPPER")
        );
        assert_eq!(
            extract_awaiting_input_question(
                r#"{"delta":{"tokens":[1,2,3]},"orch_awaiting\u005finput":"  Proceed with migration?  "}"#
            )
            .as_deref(),
            Some("Proceed with migration?")
        );
        assert_eq!(
            extract_awaiting_input_question(r#"{"type":"assistant","text":"streaming token"}"#),
            None
        );
    }
}
