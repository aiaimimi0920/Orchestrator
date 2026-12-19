use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::LoomDomainEntry;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn supports_loom_domains(&self) -> bool {
        self.loom_domains_enabled
    }

    pub fn list_loom_domains(&self) -> Result<Vec<LoomDomainEntry>, String> {
        if !self.loom_domains_enabled {
            return Ok(Vec::new());
        }
        let mut domains = self.storage.list_loom_domains()?;
        for domain in &mut domains {
            // M0/M1 registration and catalog projection never authorize task execution.
            domain.can_execute = false;
            if !domain.uplink_connected {
                domain.online = None;
            }
            for host in &mut domain.hosts {
                host.can_execute = false;
                for app in &mut host.apps {
                    app.can_execute = false;
                }
                for conn in &mut host.connections {
                    conn.can_execute = false;
                }
            }
        }
        Ok(domains)
    }
}
