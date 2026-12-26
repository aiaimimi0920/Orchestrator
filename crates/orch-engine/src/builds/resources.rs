use super::*;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Policy {
    pub project: String,
    pub commit: String,
    pub profile: String,
    pub target: String,
    pub script: String,
    pub output: String,
    pub clients: Vec<String>,
    pub timeout_secs: u32,
    pub max_cost_cents: u32,
    pub concurrency: u8,
}
impl Policy {
    pub(super) fn valid(&self) -> bool {
        let path = |p: &str| p.len() <= 160 && p.split('/').all(label);
        let mut parts = self.project.split('/');
        parts.next().is_some_and(label)
            && parts.next().is_some_and(label)
            && parts.next().is_none()
            && self.commit.len() == 40
            && self
                .commit
                .bytes()
                .all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9'))
            && label(&self.profile)
            && self.target == TARGET
            && path(&self.script)
            && self.script.ends_with(".sh")
            && path(&self.output)
            && self.output.starts_with("target/")
            && (30..=3600).contains(&self.timeout_secs)
            && self.max_cost_cents == 0
            && self.concurrency == 1
            && self.clients.len() <= 32
            && self.clients.iter().all(|s| McpClient::valid_id(s))
    }
    pub fn permits(&self, who: &str) -> bool {
        who == "owner" || self.clients.iter().any(|c| c == who)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Resource {
    pub id: String,
    pub provider: Provider,
    pub name: String,
    pub environment: String,
    pub enabled: bool,
    pub session: String,
    pub policy: Option<Policy>,
}

impl Resource {
    pub(super) fn valid_cloud(provider: Provider, name: &str, environment: &str) -> bool {
        provider != Provider::Loom
            && !name.trim().is_empty()
            && name.len() <= 96
            && !name.chars().any(char::is_control)
            && label(environment)
    }
    fn probe_only(&self) -> bool {
        self.provider == Provider::AntigravityRemote && self.environment == "outside-of-project"
    }
}

impl Service<'_> {
    pub(super) fn resources(&self) -> R<Vec<Resource>> {
        self.query(
            "SELECT doc AS json_col FROM build_resources ORDER BY rowid",
            &[],
        )
    }
    pub(super) fn resource(&self, id: &str) -> R<Resource> {
        self.query(
            "SELECT doc AS json_col FROM build_resources WHERE id=?1",
            &[id],
        )?
        .pop()
        .ok_or(MISSING.into())
    }
    pub(super) fn add(&self, provider: Provider, name: String, environment: String) -> R<Value> {
        if !Resource::valid_cloud(provider, &name, &environment) {
            return Err(INVALID.into());
        }
        let r = Resource {
            id: self.clock.random_hex(16),
            provider,
            name,
            environment,
            enabled: false,
            session: self.clock.random_hex(16),
            policy: None,
        };
        self.write("INSERT INTO build_resources SELECT ?1,?2 WHERE (SELECT count(*) FROM build_resources WHERE id NOT LIKE 'loom-%')<64 RETURNING id AS json_col",&[&r.id,&encode(&r)?])?;
        Ok(json!({"id":r.id}))
    }
    pub(super) fn change(&self, id: &str, f: impl FnOnce(&mut Resource)) -> R<Value> {
        let mut r = self.resource(id)?;
        let before = encode(&r)?;
        f(&mut r);
        self.write(
            "UPDATE build_resources SET doc=?3 WHERE id=?1 AND doc=?2 RETURNING id AS json_col",
            &[id, &before, &encode(&r)?],
        )?;
        Ok(json!({"id":id}))
    }
    pub(super) fn configure(&self, id: &str, policy: Policy) -> R<Value> {
        let resource = self.resource(id)?;
        if !self.available(&resource) {
            return Err(MISSING.into());
        }
        if resource.probe_only() {
            return Err("standalone environment supports probes only".into());
        }
        if !policy.valid() {
            return Err(INVALID.into());
        }
        for c in &policy.clients {
            if !self.client_live(c)? {
                return Err("inactive build client".into());
            }
        }
        if self.active()?.iter().any(|j| j.resource_id == id) {
            return Err("resolve active builds first".into());
        }
        self.change(id, |r| {
            r.policy = Some(policy);
            r.enabled = false;
        })
    }
    fn latest_probe(&self, r: &Resource) -> R<Option<Job>> {
        Ok(self.query("SELECT doc AS json_col FROM build_jobs WHERE principal='probe' AND resource=?1 AND json_extract(doc,'$.session')=?2 ORDER BY rowid DESC LIMIT 1",&[&r.id,&r.session])?.pop())
    }
    pub(super) fn measured(&self, r: &Resource) -> R<Option<Platform>> {
        // Fence repository dispatch even for policies saved by an older Hub.
        if r.probe_only() || !self.available(r) {
            return Ok(None);
        }
        Ok(self
            .latest_probe(r)?
            .filter(|j| j.state == State::Succeeded && self.now() < j.updated + 3_600_000)
            .and_then(|j| j.platform))
    }
    pub(super) fn inventory(
        &self,
        resources: &[Resource],
        active: &[Job],
        principal: Option<&str>,
        targets: &[loom::Target],
    ) -> R<Value> {
        let mut list = vec![];
        for r in resources {
            let target = targets.iter().find(|t| t.matches(r));
            if r.provider == Provider::Loom && target.is_none() {
                continue;
            }
            let p = r.policy.as_ref().filter(|_| !r.probe_only());
            if principal.is_some_and(|who| !p.is_some_and(|p| p.permits(who))) {
                continue;
            }
            let probe = self.latest_probe(r)?;
            let last = probe.as_ref().filter(|j| j.state.terminal());
            let fresh = last
                .is_some_and(|j| j.state == State::Succeeded && self.now() < j.updated + 3_600_000);
            let busy = active
                .iter()
                .any(|j| j.shares_slot(r) && j.state.reserved());
            let queued = active
                .iter()
                .filter(|j| j.resource_id == r.id && j.state == State::Queued)
                .count();
            let auth = match last.map(|j| j.state) {
                Some(State::Succeeded) if fresh => "operator_attested",
                Some(State::Succeeded) => "expired",
                Some(_) => "probe_failed",
                None => "unverified",
            };
            let mut item = json!({"id":r.id,"provider":r.provider,"name":r.name,"enabled":r.enabled,"authentication":auth,
                "mode":"manual","automatic":false,"connected":fresh,"accepting_requests":fresh && r.enabled && p.is_some(),
                "last_probe_ms":last.map(|j|j.updated),"last_error":last.filter(|j|j.state!=State::Succeeded).map(|j|j.state),
                "platform":last.and_then(|j|j.platform.as_ref()),"quota":null,"provider_concurrency":null,"provider_timeout":null,
                "busy":busy,"queued":queued,"capabilities":{"manual_handoff":true,"automatic_submit":false,"live_logs":false,"remote_cancel":false,"remote_resume":false,"verified_receipt_download":true},
                "policy":p.map(|p|json!({"project":p.project,"commit":p.commit,"target":p.target,"profile":p.profile,"timeout_secs":p.timeout_secs,"concurrency":p.concurrency,"max_cost_cents":p.max_cost_cents}))});
            if principal.is_none() {
                item["current_job"] = json!(active
                    .iter()
                    .find(|j| j.resource_id == r.id && j.state.reserved())
                    .map(|j| &j.id));
                item["environment"] = json!(r.environment);
                item["policy"] = json!(p);
                item["probe_only"] = json!(r.probe_only());
                item["login"] = json!(r.provider.login());
            }
            if let Some(t) = target {
                item["accepting_requests"] =
                    json!(fresh && r.enabled && p.is_some() && t.available);
                if principal.is_none() {
                    item["name"] = json!(t.name);
                    item["environment"] = json!(t.destination());
                }
            }
            list.push(item);
        }
        Ok(Value::Array(list))
    }
}
