use orch_protocol::{AffinityMode, AgentSessionMode, NodeProfile, SubmitTaskRequest, TaskPayload};
use std::net::Ipv4Addr;

#[derive(Clone, Copy)]
pub(super) enum Availability {
    Potential,
    Now,
}

/// Reserved request tag, not a capability advertised by a host. Older routers
/// will not match it. Admission checks syntax; dispatch checks live headroom.
pub(super) fn matches_tag(node: &NodeProfile, tag: &str, when: Availability) -> bool {
    let Some(spec) = tag.strip_prefix("orch:capacity:") else {
        return node.tags.iter().any(|t| t.eq_ignore_ascii_case(tag));
    };
    let mut values = spec.split(':').map(str::parse::<u32>);
    let (Some(Ok(cpu)), Some(Ok(mem)), Some(Ok(disk)), Some(Ok(slots)), None) = (
        values.next(),
        values.next(),
        values.next(),
        values.next(),
        values.next(),
    ) else {
        return false;
    };
    let m = &node.metrics;
    cpu <= 100
        && slots > 0
        && slots <= m.max_concurrency
        && (matches!(when, Availability::Potential)
            || (m.cpu_usage_pct <= cpu as f32
                && m.free_mem_mib >= u64::from(mem)
                && m.free_disk_gib >= u64::from(disk)
                && m.max_concurrency.saturating_sub(m.active_tasks) >= slots))
}

/// Queue admission and dispatch must agree on hard constraints. Only immediate
/// dispatch also needs a free slot, disk headroom, and a healthy requested app.
pub(super) fn eligible(
    node: &NodeProfile,
    req: &SubmitTaskRequest,
    when: Availability,
    min_free_disk_gib: u64,
) -> bool {
    if orch_protocol::is_restricted_node(&node.node_id) && !ssh_request_matches(node, req) {
        return false;
    }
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
        || req
            .required_tags
            .iter()
            .any(|tag| !matches_tag(node, tag, when))
    {
        return false;
    }
    let immediate = matches!(when, Availability::Now);
    if immediate && node.metrics.active_tasks >= node.metrics.max_concurrency {
        return false;
    }
    if immediate
        && !matches!(req.payload, TaskPayload::AppAction { .. })
        && node.metrics.free_disk_gib < min_free_disk_gib
    {
        return false;
    }
    match &req.payload {
        TaskPayload::AgentDispatch {
            agent,
            session_mode,
            ..
        } => {
            if *session_mode == AgentSessionMode::HerdrInteractive {
                req.resident_allowed_on(node)
            } else {
                node.agents.contains(agent)
            }
        }
        TaskPayload::AppAction { app_id, .. } => node
            .apps
            .iter()
            .any(|a| a.app_id.eq_ignore_ascii_case(app_id) && (!immediate || a.healthy)),
        TaskPayload::BuildTest { .. } => true,
    }
}

/// Explicit pin and approval only: never route unrelated work to a newly paired host.
pub fn ssh_request_matches(node: &NodeProfile, req: &SubmitTaskRequest) -> bool {
    req.pinned_node_id.as_ref() == Some(&node.node_id)
        && req.requires_approval
        && req.max_retries == 0
        && req.resource_leases.is_empty()
        && node
            .workspaces
            .iter()
            .any(|w| Some(&w.project_id) == req.project_id.as_ref())
        && matches!(&req.payload, TaskPayload::BuildTest {command,args,env} if env.is_empty()
            && !command.trim().is_empty() && !command.contains('\0') && command.len()<=1024
            && args.len()<=256 && args.iter().all(|s| s.len()<=8192 && !s.contains('\0'))
            && args.iter().map(String::len).sum::<usize>()<=65536)
}

pub(super) fn same_lan_with_cached_prefixes(
    owner: &NodeProfile,
    peer: &NodeProfile,
    cached_owner_prefixes: &mut Option<Vec<[u8; 3]>>,
) -> bool {
    if owner.node_id == peer.node_id {
        return true;
    }
    if !owner.lan.lan_segment_id.is_empty() && owner.lan.lan_segment_id == peer.lan.lan_segment_id {
        return true;
    }
    let owner_prefixes = cached_owner_prefixes.get_or_insert_with(|| {
        owner
            .lan
            .local_ips
            .iter()
            .filter_map(|ip| private_ipv4_24_prefix(ip))
            .collect()
    });
    if owner_prefixes.is_empty() {
        return false;
    }
    peer.lan
        .local_ips
        .iter()
        .filter_map(|ip| private_ipv4_24_prefix(ip))
        .any(|p| owner_prefixes.contains(&p))
}

/// Strictly checks co-located LAN membership via explicit `lan_segment_id` or RFC1918 private `/24` IPv4 subnet.
pub fn is_same_lan(a: &NodeProfile, b: &NodeProfile) -> bool {
    if a.node_id == b.node_id {
        return true;
    }
    if !a.lan.lan_segment_id.is_empty() && a.lan.lan_segment_id == b.lan.lan_segment_id {
        return true;
    }
    for ip_a in &a.lan.local_ips {
        if let Some(prefix_a) = private_ipv4_24_prefix(ip_a) {
            for ip_b in &b.lan.local_ips {
                if private_ipv4_24_prefix(ip_b) == Some(prefix_a) {
                    return true;
                }
            }
        }
    }
    false
}

fn private_ipv4_24_prefix(ip: &str) -> Option<[u8; 3]> {
    let addr: Ipv4Addr = ip.parse().ok()?;
    if !addr.is_private() {
        return None;
    }
    let octets = addr.octets();
    Some([octets[0], octets[1], octets[2]])
}
