use orch_protocol::{AffinityMode, NodeProfile, SubmitTaskRequest, TaskPayload};

#[derive(Clone, Copy)]
pub(super) enum Availability {
    Potential,
    Now,
}

/// Queue admission and dispatch must agree on hard constraints. Only immediate
/// dispatch also needs a free slot and a healthy instance of the requested app.
pub(super) fn eligible(node: &NodeProfile, req: &SubmitTaskRequest, when: Availability) -> bool {
    if let Some(id) = &req.pinned_node_id {
        if id != &node.node_id {
            return false;
        }
    } else if req.affinity == AffinityMode::PinLocalOnly {
        if let Some(project) = &req.project_id {
            if !node
                .workspaces
                .iter()
                .any(|w| &w.project_id == project && w.is_primary_worktree)
            {
                return false;
            }
        }
    }
    if req.required_os.is_some_and(|os| os != node.os)
        || req.required_tags.iter().any(|required| {
            !node
                .tags
                .iter()
                .any(|tag| tag.eq_ignore_ascii_case(required))
        })
    {
        return false;
    }
    let immediate = matches!(when, Availability::Now);
    if immediate && node.metrics.active_tasks >= node.metrics.max_concurrency {
        return false;
    }
    match &req.payload {
        TaskPayload::AgentDispatch { agent, .. } => node.agents.contains(agent),
        TaskPayload::AppAction { app_id, .. } => node
            .apps
            .iter()
            .any(|a| a.app_id.eq_ignore_ascii_case(app_id) && (!immediate || a.healthy)),
        TaskPayload::BuildTest { .. } => true,
    }
}
