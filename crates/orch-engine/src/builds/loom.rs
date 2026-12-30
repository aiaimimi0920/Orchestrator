//! Catalog presence permits pairing, never command execution by itself.
//! Keep host names and registry IDs out of persistent records and MCP inventory.
use super::*;
use orch_protocol::{
    LoomCatalogState, LoomHostConnectionKind, LoomHostIdentityScope, LoomRegistrationState,
    NodeProfile, SubmitTaskRequest,
};

#[derive(Serialize)]
pub(super) struct Target {
    id: String,
    epoch: String,
    node_id: String,
    compute_until: u64,
    loom_id: String,
    host_id: String,
    binding_version: u64,
    enrollment_generation: u64,
    catalog_revision: u64,
    expires_at: u64,
    pub available: bool,
    #[serde(skip)]
    local: bool,
    #[serde(skip)]
    pub name: String,
}

impl Target {
    pub fn matches(&self, r: &Resource) -> bool {
        r.provider == Provider::Loom && self.id == r.id && self.epoch == r.environment
    }
    pub fn destination(&self) -> String {
        format!("{} · {} / {}", self.name, self.loom_id, self.host_id)
    }
}

impl Service<'_> {
    pub(super) fn loom_targets(&self) -> Vec<Target> {
        if !self.loom_enabled {
            return vec![];
        }
        let Ok(domains) = self.registry.list_loom_domains() else {
            self.registry.diagnostic_failure();
            return vec![];
        };
        let now = self.now();
        let mut targets = Vec::new();
        for d in domains {
            let expires_at = d.last_enrolled_at.saturating_add(300_000);
            let (Some(rev), Some(published)) = (d.catalog_revision, d.published_at_ms) else {
                continue;
            };
            if d.state != LoomRegistrationState::Registered
                || d.catalog_state != LoomCatalogState::Valid
                || !orch_protocol::is_valid_loom_id(&d.loom_id)
                || rev == 0
                || d.binding_version == 0
                || d.enrollment_generation == 0
                || published < d.last_enrolled_at
                || now < published
                || now >= expires_at
            {
                continue;
            }
            for h in d.hosts {
                let connection = match (h.is_local, h.identity_scope) {
                    (true, LoomHostIdentityScope::LoomInstallation) => {
                        LoomHostConnectionKind::Local
                    }
                    (false, LoomHostIdentityScope::RegistryRecord)
                        if h.apps.iter().any(|a| a.app_id == "otter") =>
                    {
                        LoomHostConnectionKind::DeviceSession
                    }
                    _ => continue,
                };
                let id = format!("loom-{}", sha(format!("{}:{}", d.loom_id, h.host_id)));
                // Re-enabling the same device must not revive approvals or queued
                // work from a withdrawn grant. Refreshes and upgrades keep the grant.
                let scope = format!("{id}:{}:{}", d.binding_version, d.enrollment_generation);
                let epoch = match h.compute_epoch.as_deref() {
                    None => sha(scope), // local and legacy manually paired hosts
                    Some(grant)
                        if !h.is_local
                            && grant.len() == 64
                            && grant
                                .bytes()
                                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
                    {
                        sha(format!("{scope}:{grant}"))
                    }
                    Some(_) => continue,
                };
                let session = h
                    .connections
                    .iter()
                    .any(|c| c.kind == connection && c.online == Some(true) && c.state == "active");
                let idle = h.is_local
                    || h.apps.iter().any(|a| {
                        a.app_id == "otter"
                            && a.connected
                            && a.execution_state.as_deref() == Some("idle")
                    });
                targets.push(Target {
                    local: h.is_local,
                    node_id: format!("orch-loom-{}", sha(format!("{epoch}:{}", h.is_local))),
                    compute_until: expires_at.min(published.saturating_add(60_000)),
                    id,
                    epoch,
                    loom_id: d.loom_id.clone(),
                    host_id: h.host_id,
                    name: h.name,
                    binding_version: d.binding_version,
                    enrollment_generation: d.enrollment_generation,
                    catalog_revision: rev,
                    expires_at,
                    available: h.enabled && h.online == Some(true) && session && idle,
                });
            }
        }
        targets
    }

    pub(super) fn available(&self, r: &Resource) -> bool {
        r.provider != Provider::Loom
            || self.loom_targets().iter().any(|t| {
                t.matches(r)
                    && t.available
                    && matches!(self.registry.get_node_auth_raw(&t.node_id), Ok(None))
            })
    }

    // Public /nodes and MCP inventory must not advertise withdrawn or stale capacity.
    // Preserve raw socket state internally for disconnects and running task receipts.
    pub(crate) fn mask_inactive_loom_nodes(&self, nodes: &mut [orch_protocol::NodeProfile]) {
        let targets = self.loom_targets();
        let now = self.now();
        for n in nodes
            .iter_mut()
            .filter(|n| n.node_id.starts_with("orch-loom-"))
        {
            if !targets
                .iter()
                .any(|t| t.node_id == n.node_id && t.available && now < t.compute_until)
            {
                n.online = false;
                n.metrics.max_concurrency = 0;
                n.workspaces.clear();
            }
        }
    }

    pub(crate) fn require_loom_executor(&self, node_id: &str) -> R<&'static str> {
        let target = self
            .loom_targets()
            .into_iter()
            .find(|t| t.node_id == node_id && t.available && self.now() < t.compute_until)
            .ok_or("Loom device offline, busy or catalog stale")?;
        if self.active()?.iter().any(|j| j.resource_id == target.id) {
            return Err(CONFLICT.into());
        }
        Ok(if target.local { "local" } else { "otter" })
    }

    // Check the original pairing as well as the current catalog on admission,
    // delayed delivery and every new resident turn. Manual nodes stay build-only.
    pub(crate) fn require_loom_task(&self, node: &NodeProfile, req: &SubmitTaskRequest) -> R<()> {
        let target = self.require_loom_executor(&node.node_id)?;
        if (req.is_resident() || req.wants_loom_output())
            && crate::nodes::loom_scope(node) != Some(target)
        {
            return Err("Herdr and output return require a managed Loom host".into());
        }
        Ok(())
    }

    pub(super) fn pair_loom(&self, id: &str, epoch: &str) -> R<Value> {
        let t = self
            .loom_targets()
            .into_iter()
            .find(|t| t.id == id && t.epoch == epoch)
            .ok_or(INVALID)?;
        self.require_loom_executor(&t.node_id)?;
        if self.registry.get_node_auth_raw(&t.node_id)?.is_some() {
            return Err(CONFLICT.into());
        }
        let code = format!("orch_loom_{}", self.clock.random_hex(24));
        let expires_at_ms = self.now().saturating_add(120_000).min(t.expires_at);
        self.registry.insert_pairing_code(
            &crate::nodes::cloud_code_key(&t.node_id, &code),
            "loom",
            expires_at_ms,
        )?;
        Ok(json!({"node_id":t.node_id,"pairing_code":code,"expires_at_ms":expires_at_ms}))
    }

    pub(super) fn probe_loom(&self, id: &str, epoch: &str) -> R<Value> {
        if !self.loom_targets().iter().any(|t| {
            t.id == id
                && t.epoch == epoch
                && t.available
                && matches!(self.registry.get_node_auth_raw(&t.node_id), Ok(None))
        }) {
            return Err("Loom device unavailable; refresh the device catalog".into());
        }
        if self.active()?.iter().any(|j| j.resource_id == id) {
            return Err(CONFLICT.into());
        }
        // One row per scoped device. Re-enrollment invalidates every old approval and probe.
        let r = Resource {
            id: id.into(),
            provider: Provider::Loom,
            name: "Loom".into(),
            environment: epoch.into(),
            enabled: false,
            session: self.clock.random_hex(16),
            policy: None,
        };
        let old = self
            .query::<Resource>(
                "SELECT doc AS json_col FROM build_resources WHERE id=?1",
                &[id],
            )?
            .pop();
        match old {
            None => self.write("INSERT INTO build_resources SELECT ?1,?2 WHERE (SELECT count(*) FROM build_resources WHERE id LIKE 'loom-%')<128 RETURNING id AS json_col",&[id,&encode(&r)?])?,
            Some(prev) if prev.environment != epoch => self.write("UPDATE build_resources SET doc=?3 WHERE id=?1 AND doc=?2 RETURNING id AS json_col",&[id,&encode(&prev)?,&encode(&r)?])?,
            _ => {}
        }
        self.probe(id)
    }
}
