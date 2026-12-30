use serde::{Deserialize, Serialize};

const MAX_LOOM_HOSTS: usize = 128;
const MAX_HOST_APPS: usize = 64;
const MAX_HOST_CONNECTIONS: usize = 16;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskTargetKind {
    /// Traditional `orch-node` execution path.
    #[default]
    DirectNode,
    /// Targeted execution via an enrolled Loom and specific device/capability (reserved for M3).
    LoomDirected,
    /// Goal-based execution delegated to an enrolled Loom planner (reserved for M4).
    LoomDelegated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoomResourceRef {
    pub loom_id: String,
    pub resource_id: String,
    pub capability: String,
    pub catalog_revision: u64,
}

impl LoomResourceRef {
    pub fn validate(&self) -> Result<(), &'static str> {
        if !is_valid_loom_id(&self.loom_id)
            || clean_text(&self.resource_id, 128).is_none()
            || clean_text(&self.capability, 128).is_none()
            || self.catalog_revision == 0
        {
            return Err("invalid loom resource reference");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomRegistrationState {
    Registered,
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomCatalogState {
    Unavailable,
    Valid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomHostIdentityScope {
    LoomInstallation,
    RegistryRecord,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomHostConnectionKind {
    Local,
    DeviceSession,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomHostAppDescriptor {
    pub app_id: String,
    pub display_name: String,
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_state: Option<String>,
    #[serde(default)]
    pub can_execute: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomHostConnectionDescriptor {
    pub kind: LoomHostConnectionKind,
    pub state: String,
    #[serde(default)]
    pub online: Option<bool>,
    #[serde(default)]
    pub can_execute: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomHostResource {
    pub host_id: String,
    /// Public fingerprint of this managed Otter grant, not a credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compute_epoch: Option<String>,
    pub identity_scope: LoomHostIdentityScope,
    pub name: String,
    pub kind: String,
    pub is_local: bool,
    pub enabled: bool,
    #[serde(default)]
    pub online: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<u64>,
    #[serde(default)]
    pub apps: Vec<LoomHostAppDescriptor>,
    #[serde(default)]
    pub connections: Vec<LoomHostConnectionDescriptor>,
    #[serde(default)]
    pub can_execute: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomResourceCatalog {
    pub protocol: String,
    pub loom_id: String,
    pub catalog_revision: u64,
    pub published_at_ms: u64,
    pub hosts: Vec<LoomHostResource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomDomainEntry {
    pub loom_id: String,
    pub label: String,
    pub binding_version: u64,
    pub enrollment_generation: u64,
    pub last_enrolled_at: u64,
    pub state: LoomRegistrationState,
    pub uplink_connected: bool,
    pub online: Option<bool>,
    pub can_execute: bool,
    pub catalog_state: LoomCatalogState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at_ms: Option<u64>,
    #[serde(default)]
    pub hosts: Vec<LoomHostResource>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomDevicesHierarchyV3 {
    pub schema_version: u32,
    pub model: String,
    pub hosts: Vec<RawLoomHierarchyHost>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawLoomHierarchyHost {
    pub host_id: String,
    pub identity_scope: String,
    pub name: String,
    pub kind: String,
    pub is_local: bool,
    pub enabled: bool,
    #[serde(default)]
    pub online: Option<bool>,
    #[serde(default)]
    pub last_seen_at: Option<u64>,
    #[serde(default)]
    pub apps: Vec<RawLoomHierarchyApp>,
    #[serde(default)]
    pub connections: Vec<RawLoomHierarchyConnection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawLoomHierarchyApp {
    pub app_id: String,
    pub display_name: String,
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub execution_state: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawLoomHierarchyConnection {
    pub kind: String,
    pub state: String,
    #[serde(default)]
    pub online: Option<bool>,
}

impl LoomDevicesHierarchyV3 {
    pub fn into_read_only_catalog(
        self,
        loom_id: &str,
        catalog_revision: u64,
        published_at_ms: u64,
    ) -> Result<LoomResourceCatalog, &'static str> {
        if !is_valid_loom_id(loom_id) {
            return Err("invalid loom_id");
        }
        if self.schema_version != 3 || self.model != "host_to_apps" {
            return Err("unsupported loom hierarchy schema");
        }
        if catalog_revision == 0 || published_at_ms == 0 || self.hosts.len() > MAX_LOOM_HOSTS {
            return Err("invalid loom catalog bounds");
        }
        let mut hosts = Vec::with_capacity(self.hosts.len());
        for raw_host in self.hosts {
            if raw_host.apps.len() > MAX_HOST_APPS
                || raw_host.connections.len() > MAX_HOST_CONNECTIONS
            {
                return Err("host resource exceeds catalog bounds");
            }
            let identity_scope = match raw_host.identity_scope.as_str() {
                "loom_installation" => LoomHostIdentityScope::LoomInstallation,
                "registry_record" => LoomHostIdentityScope::RegistryRecord,
                _ => return Err("unknown host identity scope"),
            };
            let host_id = clean_text(&raw_host.host_id, 128).ok_or("invalid host_id")?;
            let name = clean_text(&raw_host.name, 100).ok_or("invalid host name")?;
            let kind = clean_text(&raw_host.kind, 40).ok_or("invalid host kind")?;
            let mut apps = Vec::with_capacity(raw_host.apps.len());
            for raw_app in raw_host.apps {
                let app_id = clean_text(&raw_app.app_id, 64).ok_or("invalid app_id")?;
                let display_name =
                    clean_text(&raw_app.display_name, 100).ok_or("invalid app display_name")?;
                let execution_state = match raw_app.execution_state {
                    Some(s) => Some(clean_text(&s, 40).ok_or("invalid execution_state")?),
                    None => None,
                };
                apps.push(LoomHostAppDescriptor {
                    app_id,
                    display_name,
                    connected: raw_app.connected,
                    execution_state,
                    can_execute: false,
                });
            }
            let mut connections = Vec::with_capacity(raw_host.connections.len());
            for raw_conn in raw_host.connections {
                let state = clean_text(&raw_conn.state, 40).ok_or("invalid connection state")?;
                let kind = match raw_conn.kind.as_str() {
                    "local" => LoomHostConnectionKind::Local,
                    "device_session" => LoomHostConnectionKind::DeviceSession,
                    _ => LoomHostConnectionKind::Unknown,
                };
                // Unrecognized connection kinds never claim live online state.
                let online = if kind == LoomHostConnectionKind::Unknown {
                    None
                } else {
                    raw_conn.online
                };
                connections.push(LoomHostConnectionDescriptor {
                    kind,
                    state,
                    online,
                    can_execute: false,
                });
            }
            hosts.push(LoomHostResource {
                host_id,
                compute_epoch: None,
                identity_scope,
                name,
                kind,
                is_local: raw_host.is_local,
                enabled: raw_host.enabled,
                online: raw_host.online,
                last_seen_at: raw_host.last_seen_at,
                apps,
                connections,
                can_execute: false,
            });
        }
        Ok(LoomResourceCatalog {
            protocol: "loom.domain_catalog.v1".to_string(),
            loom_id: loom_id.to_string(),
            catalog_revision,
            published_at_ms,
            hosts,
        })
    }
}

pub fn is_valid_loom_id(value: &str) -> bool {
    value.strip_prefix("loom-").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn clean_text(value: &str, max_len: usize) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > max_len || trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_versioned_fixture_normalizes_to_read_only_catalog() {
        let raw: serde_json::Value = serde_json::from_str(include_str!(
            "../../../.sba/tests/fixtures/loom-naccount-v1.json"
        ))
        .expect("valid json fixture");
        let loom_id = raw["enrollment"]["goldenVector"]["loomId"]
            .as_str()
            .expect("golden loomId");
        assert!(is_valid_loom_id(loom_id));

        let hierarchy: LoomDevicesHierarchyV3 =
            serde_json::from_value(raw["domainCatalog"]["sampleHierarchyV3"].clone())
                .expect("sampleHierarchyV3 deserializes");
        let catalog = hierarchy
            .into_read_only_catalog(loom_id, 1, 1_764_300_005_000)
            .expect("normalizes cleanly");

        assert_eq!(catalog.protocol, "loom.domain_catalog.v1");
        assert_eq!(catalog.hosts.len(), 3);
        assert!(catalog.hosts.iter().all(|h| !h.can_execute));
        assert_eq!(
            catalog.hosts[0].identity_scope,
            LoomHostIdentityScope::LoomInstallation
        );
        assert_eq!(catalog.hosts[1].apps[0].app_id, "otter");
        assert!(!catalog.hosts[1].apps[0].can_execute);
        assert_eq!(catalog.hosts[2].apps[0].app_id, "otter");
        assert!(!catalog.hosts[2].apps[0].connected);
        assert_eq!(
            catalog.hosts[2].connections[0].kind,
            LoomHostConnectionKind::DeviceSession
        );
        assert_eq!(catalog.hosts[2].connections[0].online, Some(false));

        let mut with_unknown: serde_json::Value = raw["domainCatalog"]["sampleHierarchyV3"].clone();
        with_unknown["hosts"][2]["connections"][0] = serde_json::json!({
            "kind": "legacy_unknown",
            "state": "configured",
            "online": true
        });
        let unknown_catalog = serde_json::from_value::<LoomDevicesHierarchyV3>(with_unknown)
            .expect("unknown connection kind deserializes")
            .into_read_only_catalog(loom_id, 2, 1_764_300_006_000)
            .expect("normalizes unknown kind safely");
        assert_eq!(
            unknown_catalog.hosts[2].connections[0].kind,
            LoomHostConnectionKind::Unknown
        );
        assert_eq!(unknown_catalog.hosts[2].connections[0].online, None);
    }

    #[test]
    fn legacy_submit_task_request_without_target_kind_defaults_to_direct_node() {
        let req: crate::SubmitTaskRequest = serde_json::from_value(serde_json::json!({
            "title": "legacy",
            "payload": { "kind": "build_test", "command": "echo", "args": [], "env": {} }
        }))
        .expect("deserializes without target_kind");
        assert_eq!(req.target_kind, TaskTargetKind::DirectNode);
    }
}
