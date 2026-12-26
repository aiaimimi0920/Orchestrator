//! Import non-secret environment descriptors, never credentials or probe results.
use super::*;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    provider: Provider,
    name: String,
    environment: String,
}

const PRESETS: [(Provider, &str, &str); 3] = [
    (Provider::CodexCloud, "Codex Cloud", "asenvcfg_base"),
    (
        Provider::AntigravityRemote,
        "Antigravity",
        "outside-of-project",
    ),
    (Provider::MuseVm, "Muse Secure VM", "secure-vm"),
];

#[derive(Default)]
pub struct CloudImports(Vec<Profile>);

pub(super) static DEFAULTS: CloudImports = CloudImports(Vec::new());

impl CloudImports {
    pub fn from_json(input: &str) -> R<Self> {
        const ERROR: &str = "invalid ORCH_CLOUD_IMPORTS";
        if input.len() > 4096 {
            return Err(ERROR.into());
        }
        let profiles: Vec<Profile> = serde_json::from_str(input).map_err(|_| ERROR)?;
        for (i, p) in profiles.iter().enumerate() {
            if !Resource::valid_cloud(p.provider, &p.name, &p.environment)
                || profiles[..i]
                    .iter()
                    .any(|other| other.provider == p.provider)
            {
                return Err(ERROR.into());
            }
        }
        Ok(Self(profiles))
    }

    fn resolve(&self, provider: Provider) -> R<(Profile, &'static str)> {
        if let Some(p) = self.0.iter().find(|p| p.provider == provider) {
            return Ok((p.clone(), "configured"));
        }
        let (_, name, environment) = PRESETS
            .into_iter()
            .find(|p| p.0 == provider)
            .ok_or(INVALID)?;
        Ok((
            Profile {
                provider,
                name: name.into(),
                environment: environment.into(),
            },
            "preset",
        ))
    }

    pub(super) fn catalog(&self) -> R<Vec<Value>> {
        PRESETS
            .into_iter()
            .map(|(provider, _, _)| {
                let (p, source) = self.resolve(provider)?;
                Ok(
                    json!({"provider":provider,"name":p.name,"environment":p.environment,
                "source":source,"key":sha(encode(&p)?)}),
                )
            })
            .collect()
    }
}

impl<'a> Service<'a> {
    pub fn with_cloud_imports(mut self, imports: &'a CloudImports) -> Self {
        self.imports = imports;
        self
    }

    fn checked_profile(&self, provider: Provider, key: &str) -> R<Profile> {
        let (profile, _) = self.imports.resolve(provider)?;
        if key != sha(encode(&profile)?) {
            return Err("cloud profile changed; refresh before importing".into());
        }
        Ok(profile)
    }

    pub(super) fn pair_cloud(&self, provider: Provider, key: &str, environment: &str) -> R<Value> {
        let profile = self.checked_profile(provider, key)?;
        if environment != profile.environment
            && !(provider == Provider::AntigravityRemote
                && profile.environment == "outside-of-project")
        {
            return Err(INVALID.into());
        }
        let vendor = serde_json::to_value(provider).map_err(|_| INVALID)?;
        let node_id = format!(
            "orch-cloud-{}-{}-{environment}",
            vendor.as_str().ok_or(INVALID)?,
            self.clock.random_hex(16)
        );
        orch_protocol::cloud_node(&node_id).ok_or("valid cloud project required")?;
        let code = format!("orch_cloud_{}", self.clock.random_hex(24));
        let expires = self.now() + super::CLOUD_PAIR_TTL_MS;
        self.registry.insert_pairing_code(
            &crate::nodes::cloud_code_key(&node_id, &code),
            "cloud",
            expires,
        )?;
        Ok(json!({"node_id":node_id,"pairing_code":code,"expires_at_ms":expires}))
    }

    pub(super) fn cloud_nodes(&self) -> R<Vec<Value>> {
        let now = self.now();
        Ok(self.registry.list_nodes(false)?.into_iter().filter_map(|n| {
            let (provider,environment) = orch_protocol::cloud_node(&n.node_id)?;
            let status = if !n.online || now.saturating_sub(n.last_heartbeat_ms)>90_000 || !self.signals.is_node_connected(&n.node_id) {
                "offline"
            } else if n.workspaces.is_empty() || n.metrics.max_concurrency==0 {
                "pending"
            } else if n.metrics.free_disk_gib < self.min_disk {
                "low_disk"
            } else if n.metrics.active_tasks >= n.metrics.max_concurrency {
                "busy"
            } else { "ready" };
            Some(json!({"node_id":n.node_id,"provider":provider,"environment":environment,"status":status,"joined":matches!(status,"ready"|"busy")}))
        }).collect())
    }

    pub(super) fn import_cloud(&self, provider: Provider, key: &str) -> R<Value> {
        let profile = self.checked_profile(provider, key)?;
        // The hosts serialize management calls. Keep add's capacity guard and allow
        // intentional multi-account duplicates only through the manual form.
        let resources = self.resources()?;
        let mut matches = resources
            .iter()
            .filter(|r| r.provider == provider && r.environment == profile.environment);
        let existing = matches.next();
        if matches.next().is_some() {
            return Err("multiple units match this cloud environment".into());
        }
        let id = match existing {
            Some(r) => json!(r.id),
            None => self.add(provider, profile.name, profile.environment.clone())?["id"].take(),
        };
        Ok(
            json!({"id":id,"created":existing.is_none(),"provider":provider,"environment":profile.environment}),
        )
    }
}
