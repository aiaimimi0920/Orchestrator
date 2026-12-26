//! Manual handoff only. A catalog lease is not remote execution permission.
//! Keep host names and registry IDs out of persistent records and MCP inventory.
use super::*;
use orch_protocol::{
    LoomCatalogState, LoomHostConnectionKind, LoomHostIdentityScope, LoomRegistrationState,
};

#[derive(Serialize)]
pub(super) struct Target {
    id: String,
    epoch: String,
    loom_id: String,
    host_id: String,
    binding_version: u64,
    enrollment_generation: u64,
    catalog_revision: u64,
    expires_at: u64,
    pub available: bool,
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
                if h.is_local || h.identity_scope != LoomHostIdentityScope::RegistryRecord {
                    continue;
                }
                let id = format!("loom-{}", sha(format!("{}:{}", d.loom_id, h.host_id)));
                let epoch = sha(format!(
                    "{id}:{}:{}",
                    d.binding_version, d.enrollment_generation
                ));
                let session = h.connections.iter().any(|c| {
                    c.kind == LoomHostConnectionKind::DeviceSession
                        && c.online == Some(true)
                        && c.state == "active"
                });
                let idle = h.apps.iter().any(|a| {
                    a.app_id == "otter"
                        && a.connected
                        && a.execution_state.as_deref() == Some("idle")
                });
                targets.push(Target {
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
            || self
                .loom_targets()
                .iter()
                .any(|t| t.matches(r) && t.available)
    }

    pub(super) fn probe_loom(&self, id: &str, epoch: &str) -> R<Value> {
        if !self
            .loom_targets()
            .iter()
            .any(|t| t.id == id && t.epoch == epoch && t.available)
        {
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
