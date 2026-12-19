use super::*;

pub(super) fn arguments(args: &[String]) -> Result<Value> {
    let mut title: Option<String> = None;
    let mut node_id: Option<String> = None;
    let mut project_id: Option<String> = None;
    let mut parent_id = std::env::var("ORCH_PARENT_TASK_ID")
        .ok()
        .or_else(|| std::env::var("ORCH_TASK_ID").ok())
        .filter(|s| !s.trim().is_empty());
    let mut agent_name: Option<String> = None;
    let mut role_name: Option<String> = None;
    let mut use_hc = false;
    let mut rest: Vec<String> = Vec::new();
    let mut i = 1;
    while i < args.len() {
        if matches!(
            args[i].as_str(),
            "--title" | "--node" | "--project" | "--parent" | "--agent" | "--role"
        ) {
            anyhow::ensure!(
                args.get(i + 1).is_some_and(|s| !s.starts_with("--")),
                "missing value for {}",
                args[i]
            );
        }
        match args[i].as_str() {
            "--title" if i + 1 < args.len() => {
                title = Some(args[i + 1].clone());
                i += 2;
            }
            "--node" if i + 1 < args.len() => {
                node_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--project" if i + 1 < args.len() => {
                project_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--parent" if i + 1 < args.len() => {
                parent_id = Some(args[i + 1].clone()).filter(|s| !s.is_empty());
                i += 2;
            }
            "--agent" if i + 1 < args.len() => {
                agent_name = Some(args[i + 1].clone());
                i += 2;
            }
            "--role" if i + 1 < args.len() => {
                role_name = Some(args[i + 1].clone());
                i += 2;
            }
            "--hc" => {
                use_hc = true;
                i += 1;
            }
            "--" => {
                rest.extend(args[i + 1..].iter().cloned());
                break;
            }
            flag if flag.starts_with("--") => anyhow::bail!(
                "unknown or incomplete spawn option '{flag}'; use -- before the command"
            ),
            _ => {
                rest.extend(args[i..].iter().cloned());
                break;
            }
        }
    }
    anyhow::ensure!(
        !rest.is_empty(),
        "usage: orch-cli spawn [--title <t>] [--node <id>] [--project <p>] [--agent codex|claude|gemini] [--role reviewer|investigator|implementer|verifier] [--hc] -- <cmd_or_prompt...>"
    );
    anyhow::ensure!(
        agent_name.is_some() || (!use_hc && role_name.is_none()),
        "--hc and --role require --agent"
    );
    let role_template = match role_name.as_deref() {
        None => None,
        Some("reviewer") => Some(AgentRoleTemplate::Reviewer),
        Some("investigator") => Some(AgentRoleTemplate::Investigator),
        Some("implementer") => Some(AgentRoleTemplate::Implementer),
        Some("verifier") => Some(AgentRoleTemplate::Verifier),
        Some(other) => anyhow::bail!(
            "unsupported --role '{other}' (use reviewer | investigator | implementer | verifier)"
        ),
    };
    let payload = if let Some(ag) = agent_name {
        let agent = match ag.as_str() {
            "codex" => AgentKind::Codex,
            "claude" | "claude_code" => AgentKind::ClaudeCode,
            "gemini" | "gemini_cli" => AgentKind::GeminiCli,
            _ => anyhow::bail!("unsupported --agent '{ag}' (use codex | claude | gemini)"),
        };
        let prompt = rest.join(" ");
        TaskPayload::AgentDispatch {
            agent,
            prompt,
            extra_args: vec![],
            inject_mcp_url: None,
            session_mode: if use_hc {
                AgentSessionMode::HerdrInteractive
            } else {
                AgentSessionMode::HeadlessResume
            },
            role_template,
        }
    } else {
        TaskPayload::BuildTest {
            command: rest[0].clone(),
            args: rest[1..].to_vec(),
            env: BTreeMap::new(),
        }
    };
    let resolved_title = title.unwrap_or_else(|| format!("Subtask: {}", rest[0]));
    let req = SubmitTaskRequest {
        title: resolved_title,
        target_kind: Default::default(),
        project_id,
        pinned_node_id: node_id.clone(),
        affinity: if node_id.is_some() {
            AffinityMode::PinLocalOnly
        } else {
            AffinityMode::PreferLocal
        },
        required_os: None,
        required_tags: vec![],
        payload,
        resource_leases: vec![],
        depends_on: vec![],
        parent_task_id: parent_id,
        requires_approval: use_hc,
        max_retries: 0,
        retry_on_disconnect: false,
        timeout_secs: Some(1800),
    };
    req.validate_resident().map_err(anyhow::Error::msg)?;
    Ok(serde_json::to_value(req)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resident_requires_project_and_always_stops_for_approval() {
        let parse =
            |s: &str| arguments(&s.split_whitespace().map(str::to_owned).collect::<Vec<_>>());
        assert!(parse("spawn --agent codex --hc -- review").is_err());
        assert!(parse("spawn --agent gemini --hc --project P -- review").is_err());
        let r = parse("spawn --agent codex --hc --project P -- review").unwrap();
        assert_eq!(r["requires_approval"], true);
        assert_eq!(r["max_retries"], 0);
    }
    #[test]
    fn spawn_never_silently_switches_an_agent_request_to_a_build_command() {
        for args in [
            "spawn --hc -- echo",
            "spawn --role reviewer -- echo",
            "spawn --agent -- echo",
            "spawn --typo echo",
        ] {
            assert!(arguments(
                &args
                    .split_whitespace()
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            )
            .is_err());
        }
    }
}
