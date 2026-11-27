//! Ray-inspired Soft-Affinity Task Router, Network-Aware Workspace Sync Planner,
//! and Cycle-Safe DAG Workflow Topological Validator.
//!
//! Optimized hot path:
//! - Zero `String` / `Vec` heap allocations for non-winning candidate nodes during scoring
//! - Deterministic tie-breaking `(score, free_mem_mib, lexicographical node_id)`
//! - Strict `std::net::Ipv4Addr::is_private()` RFC1918 subnet matching (never misclassifying public `172.64.x.x` IPs as LAN).

mod dag;
mod eligibility;
#[cfg(test)]
mod tests;

pub use dag::{plan_workflow_dag, validate_workflow_dag, PlannedWorkflowStep};
use eligibility::{eligible, Availability};
use orch_protocol::{AffinityMode, NodeProfile, SnapshotProvider, SubmitTaskRequest, SyncPlan};
use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;
use thiserror::Error;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SchedulerWeights {
    pub primary_locality_bonus: f64,
    pub warm_checkout_bonus: f64,
    pub same_lan_peer_bonus: f64,
    pub load_headroom_weight: f64,
    pub wan_snapshot_penalty: f64,
    pub overload_cpu_threshold_pct: f32,
}

impl Default for SchedulerWeights {
    fn default() -> Self {
        Self {
            primary_locality_bonus: 120.0,
            warm_checkout_bonus: 45.0,
            same_lan_peer_bonus: 35.0,
            load_headroom_weight: 50.0,
            wan_snapshot_penalty: 30.0,
            overload_cpu_threshold_pct: 92.0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RouteDecision {
    pub target_node_id: String,
    pub score: f64,
    pub sync_plan: SyncPlan,
    pub explanation: String,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum RouteError {
    #[error("no online authenticated worker nodes available")]
    NoOnlineNodes,
    #[error("no online node satisfies hard constraints ({0})")]
    NoCapableNode(String),
    #[error("invalid workflow DAG: {0}")]
    InvalidDag(String),
}

#[derive(Clone, Copy)]
enum LocalityScoreKind {
    None,
    PrimaryLocal(f64),
    PrimaryOverloaded(f64),
    LanGitWorktree(f64),
    WarmCheckout(f64),
    WanSnapshotPenalty(f64),
}

struct WinningCandidate<'a> {
    node: &'a NodeProfile,
    score: f64,
    headroom: f64,
    locality_kind: LocalityScoreKind,
    primary_owner: Option<&'a NodeProfile>,
}

pub struct SoftAffinityRouter {
    pub weights: SchedulerWeights,
    pub default_wan_provider: SnapshotProvider,
}

impl Default for SoftAffinityRouter {
    fn default() -> Self {
        Self {
            weights: SchedulerWeights::default(),
            default_wan_provider: SnapshotProvider::CloudflareR2,
        }
    }
}

impl SoftAffinityRouter {
    pub fn new(weights: SchedulerWeights, default_wan_provider: SnapshotProvider) -> Self {
        Self {
            weights,
            default_wan_provider,
        }
    }

    pub fn select_node(
        &self,
        nodes: &[NodeProfile],
        req: &SubmitTaskRequest,
        task_id: &str,
    ) -> Result<RouteDecision, RouteError> {
        self.select_node_excluding(nodes, req, task_id, &[])
    }

    /// Returns `true` if at least one paired node (even if currently busy or temporarily offline)
    /// satisfies the static OS, tag, affinity, agent, and app constraints of `req`.
    pub fn has_potentially_capable_node(
        &self,
        nodes: &[NodeProfile],
        req: &SubmitTaskRequest,
    ) -> bool {
        nodes
            .iter()
            .any(|node| eligible(node, req, Availability::Potential))
    }

    pub fn select_node_excluding(
        &self,
        nodes: &[NodeProfile],
        req: &SubmitTaskRequest,
        task_id: &str,
        excluded_node_ids: &[String],
    ) -> Result<RouteDecision, RouteError> {
        let mut any_online = false;

        let primary_owner = req.project_id.as_ref().and_then(|proj| {
            nodes.iter().find(|n| {
                n.workspaces
                    .iter()
                    .any(|w| &w.project_id == proj && w.is_primary_worktree)
            })
        });

        let mut best: Option<WinningCandidate<'_>> = None;

        for node in nodes {
            if !node.online || excluded_node_ids.contains(&node.node_id) {
                continue;
            }
            any_online = true;
            if !eligible(node, req, Availability::Now) {
                continue;
            }

            let cpu_free_ratio =
                f64::from((100.0 - node.metrics.cpu_usage_pct).clamp(0.0, 100.0) / 100.0);
            // Eligibility guarantees active_tasks < max_concurrency.
            let slot_free_ratio =
                f64::from(node.metrics.max_concurrency - node.metrics.active_tasks)
                    / f64::from(node.metrics.max_concurrency);
            let headroom =
                (cpu_free_ratio * 0.6 + slot_free_ratio * 0.4) * self.weights.load_headroom_weight;
            let mut score = headroom;

            let locality_kind = if let Some(ref proj) = req.project_id {
                if node
                    .workspaces
                    .iter()
                    .any(|w| &w.project_id == proj && w.is_primary_worktree)
                {
                    if req.affinity != AffinityMode::AnyCapable {
                        if node.metrics.cpu_usage_pct <= self.weights.overload_cpu_threshold_pct {
                            let b = self.weights.primary_locality_bonus;
                            score += b;
                            LocalityScoreKind::PrimaryLocal(b)
                        } else {
                            let reduced = self.weights.primary_locality_bonus * 0.15;
                            score += reduced;
                            LocalityScoreKind::PrimaryOverloaded(reduced)
                        }
                    } else {
                        LocalityScoreKind::None
                    }
                } else if let Some(owner) = primary_owner {
                    if lan_source(owner, node, proj).is_some() {
                        let b = self.weights.same_lan_peer_bonus;
                        score += b;
                        LocalityScoreKind::LanGitWorktree(b)
                    } else {
                        let p = self.weights.wan_snapshot_penalty;
                        score -= p;
                        LocalityScoreKind::WanSnapshotPenalty(p)
                    }
                } else if node.workspaces.iter().any(|w| &w.project_id == proj) {
                    let b = self.weights.warm_checkout_bonus;
                    score += b;
                    LocalityScoreKind::WarmCheckout(b)
                } else {
                    let p = self.weights.wan_snapshot_penalty;
                    score -= p;
                    LocalityScoreKind::WanSnapshotPenalty(p)
                }
            } else {
                LocalityScoreKind::None
            };

            let is_better = match &best {
                None => true,
                Some(cur) => {
                    let diff = score - cur.score;
                    if diff.abs() > 1e-6 {
                        diff > 0.0
                    } else if node.metrics.free_mem_mib != cur.node.metrics.free_mem_mib {
                        node.metrics.free_mem_mib > cur.node.metrics.free_mem_mib
                    } else {
                        node.node_id < cur.node.node_id
                    }
                }
            };

            if is_better {
                best = Some(WinningCandidate {
                    node,
                    score,
                    headroom,
                    locality_kind,
                    primary_owner,
                });
            }
        }

        if let Some(win) = best {
            Ok(self.materialize_winner(win, req, task_id))
        } else if !any_online {
            Err(RouteError::NoOnlineNodes)
        } else {
            // Format rejection diagnostics ONLY on the rare error path!
            Err(RouteError::NoCapableNode(self.collect_rejection_summary(
                nodes,
                req,
                excluded_node_ids,
            )))
        }
    }

    fn materialize_winner(
        &self,
        win: WinningCandidate<'_>,
        req: &SubmitTaskRequest,
        task_id: &str,
    ) -> RouteDecision {
        let sync_plan = if let Some(ref proj) = req.project_id {
            if let Some(ws) = win
                .node
                .workspaces
                .iter()
                .find(|w| &w.project_id == proj && w.is_primary_worktree)
            {
                SyncPlan::LocalClosedLoop {
                    workspace_path: ws.root_path.clone(),
                }
            } else if let Some(owner) = win.primary_owner {
                if let Some(source) = lan_source(owner, win.node, proj) {
                    let peer_probe_addr = owner.lan.peer_probe_port.and_then(|port| {
                        owner.lan.local_ips.first().map(|ip| format!("{ip}:{port}"))
                    });
                    SyncPlan::LanGitWorktree {
                        source_node_id: owner.node_id.clone(),
                        lan_git_url: Some(source.to_owned()),
                        peer_probe_addr,
                        worktree_branch: format!("orch/{proj}/{task_id}"),
                    }
                } else {
                    SyncPlan::WanSnapshot {
                        source_node_id: Some(owner.node_id.clone()),
                        provider: self.pick_snapshot_provider(req),
                        object_key: format!("snapshots/{proj}/latest.bundle.json"),
                    }
                }
            } else if let Some(ws) = win.node.workspaces.iter().find(|w| &w.project_id == proj) {
                SyncPlan::LocalClosedLoop {
                    workspace_path: ws.root_path.clone(),
                }
            } else {
                SyncPlan::WanSnapshot {
                    source_node_id: None,
                    provider: self.pick_snapshot_provider(req),
                    object_key: format!("snapshots/{proj}/latest.bundle.json"),
                }
            }
        } else {
            SyncPlan::StatelessScratch
        };

        let loc_note = match win.locality_kind {
            LocalityScoreKind::None => String::new(),
            LocalityScoreKind::PrimaryLocal(b) => format!(", primary_local=+{b:.0}"),
            LocalityScoreKind::PrimaryOverloaded(b) => format!(", primary_overloaded=+{b:.1}"),
            LocalityScoreKind::LanGitWorktree(b) => format!(", lan_git_worktree=+{b:.0}"),
            LocalityScoreKind::WarmCheckout(b) => format!(", warm_checkout=+{b:.0}"),
            LocalityScoreKind::WanSnapshotPenalty(p) => format!(", wan_snapshot=-{p:.0}"),
        };

        RouteDecision {
            target_node_id: win.node.node_id.clone(),
            score: win.score,
            sync_plan,
            explanation: format!(
                "node={} score={:.1} (headroom=+{:.1}{loc_note})",
                win.node.node_id, win.score, win.headroom
            ),
        }
    }

    fn collect_rejection_summary(
        &self,
        nodes: &[NodeProfile],
        req: &SubmitTaskRequest,
        excluded_node_ids: &[String],
    ) -> String {
        let mut reasons = Vec::new();
        for node in nodes {
            if !node.online || excluded_node_ids.contains(&node.node_id) {
                continue;
            }
            if let Some(ref pinned) = req.pinned_node_id {
                if &node.node_id != pinned {
                    reasons.push(format!("{}: not pinned node {pinned}", node.node_id));
                    continue;
                }
            }
            if let Some(req_os) = req.required_os {
                if node.os != req_os {
                    reasons.push(format!("{}: OS {:?}", node.node_id, node.os));
                    continue;
                }
            }
            if let Some(tag) = req
                .required_tags
                .iter()
                .find(|t| !node.tags.iter().any(|nt| nt.eq_ignore_ascii_case(t)))
            {
                reasons.push(format!("{}: missing tag '{tag}'", node.node_id));
                continue;
            }
            reasons.push(format!("{}: constraint/capacity mismatch", node.node_id));
        }
        reasons.join("; ")
    }

    fn pick_snapshot_provider(&self, req: &SubmitTaskRequest) -> SnapshotProvider {
        for lease in &req.resource_leases {
            if lease.provider == orch_protocol::AccountProvider::GoogleDrive {
                return SnapshotProvider::GoogleDrive;
            }
            if lease.provider == orch_protocol::AccountProvider::Cloudflare {
                return SnapshotProvider::CloudflareR2;
            }
        }
        self.default_wan_provider
    }
}

fn lan_source<'a>(owner: &'a NodeProfile, peer: &NodeProfile, project: &str) -> Option<&'a str> {
    if !is_same_lan(owner, peer) {
        return None;
    }
    owner
        .workspaces
        .iter()
        .find(|w| w.is_primary_worktree && w.project_id == project)?
        .lan_git_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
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
