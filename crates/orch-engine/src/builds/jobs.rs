use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    Queued,
    Handoff,
    Running,
    CancelPending,
    TimedOut,
    QueueTimeout,
    Stopped,
    Cancelled,
    Succeeded,
    Failed,
}
impl State {
    pub fn terminal(self) -> bool {
        matches!(
            self,
            Self::Cancelled | Self::Stopped | Self::Succeeded | Self::Failed | Self::QueueTimeout
        )
    }
    pub fn reserved(self) -> bool {
        !self.terminal() && self != Self::Queued
    }
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    key: String,
    project: String,
    commit: String,
    target: String,
    profile: String,
    resource_id: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Job {
    pub id: String,
    pub resource_id: String,
    pub provider: Provider,
    pub session: String,
    pub principal: String,
    request: Request,
    pub state: State,
    pub platform: Option<Platform>,
    pub created: u64,
    pub updated: u64,
    pub deadline: u64,
    pub timeout_secs: u32,
    pub remote_id: Option<String>,
    pub logs: Vec<String>,
    pub manifest: Option<Manifest>,
}
impl Job {
    pub(super) fn shares_slot(&self, r: &Resource) -> bool {
        self.provider == r.provider && (r.provider != Provider::Loom || self.resource_id == r.id)
    }
    pub(super) fn visible_to(&self, who: &str, r: &Resource) -> bool {
        self.principal == who
            && self.resource_id == r.id
            && (who == "owner"
                || r.policy.as_ref().is_some_and(|p| {
                    p.permits(who)
                        && p.project == self.request.project
                        && p.commit == self.request.commit
                        && p.profile == self.request.profile
                }))
    }
    pub fn view(&self, now: u64, admin: bool) -> Value {
        let mut v = json!({"id":self.id,"resource_id":self.resource_id,"provider":self.provider,"project":self.request.project,
            "commit":self.request.commit,"target":self.request.target,"profile":self.request.profile,"state":self.state,
            "created_ms":self.created,"updated_ms":self.updated,"deadline_ms":self.deadline,"overdue":!self.state.terminal() && now>=self.deadline,
            "manifest":self.manifest,"platform":self.platform,"mode":"manual"});
        if admin {
            v["principal"] = json!(self.principal);
            v["remote_id"] = json!(self.remote_id);
        }
        v
    }
    pub fn spec(&self) -> Spec {
        Spec {
            id: self.id.clone(),
            resource_id: self.resource_id.clone(),
            provider: self.provider,
            project: self.request.project.clone(),
            commit: self.request.commit.clone(),
            profile: self.request.profile.clone(),
            target: self.request.target.clone(),
            timeout_secs: self.timeout_secs,
        }
    }
    fn log(&mut self, state: State, now: u64) {
        self.state = state;
        self.updated = now;
        self.logs
            .push(format!("{now} {}", json!(state).as_str().expect("state")));
    }
    fn slot(&self) -> R<String> {
        if self.state.reserved() && self.provider == Provider::Loom {
            Ok(self.resource_id.clone())
        } else if self.state.reserved() {
            encode(&self.provider)
        } else {
            Ok(String::new())
        }
    }
}

impl Service<'_> {
    pub(super) fn active(&self) -> R<Vec<Job>> {
        self.query(
            "SELECT doc AS json_col FROM build_jobs WHERE active=1 ORDER BY rowid",
            &[],
        )
    }
    pub(super) fn job(&self, id: &str, who: Option<&str>) -> R<Job> {
        let j: Job = self
            .query("SELECT doc AS json_col FROM build_jobs WHERE id=?1", &[id])?
            .pop()
            .ok_or(MISSING)?;
        if let Some(w) = who {
            if !j.visible_to(w, &self.resource(&j.resource_id)?) {
                return Err(MISSING.into());
            }
        }
        Ok(j)
    }
    fn save(&self, j: &Job, before: &str, receipt: Option<&Receipt>) -> R<()> {
        let body = receipt.map(encode).transpose()?.unwrap_or_default();
        self.write("UPDATE build_jobs SET doc=?3,slot=nullif(?4,''),active=CAST(?5 AS INTEGER),receipt=nullif(?6,'') WHERE id=?1 AND doc=?2 RETURNING id AS json_col",
            &[&j.id,before,&encode(j)?,&j.slot()?,if j.state.terminal(){"0"}else{"1"},&body])
    }
    // Manual providers cannot prove process exit. Expired reservations stay fenced.
    pub fn expire(&self) -> R<()> {
        let now = self.now();
        for mut j in self.active()? {
            if now >= j.deadline && j.state != State::TimedOut {
                let before = encode(&j)?;
                let state = if j.state == State::Queued {
                    State::QueueTimeout
                } else {
                    State::TimedOut
                };
                j.log(state, now);
                self.save(&j, &before, None)?;
            }
        }
        Ok(())
    }
    fn insert(&self, who: &str, r: &Resource, req: Request, platform: Option<Platform>) -> R<Job> {
        let now = self.now();
        let probe = who == "probe";
        let timeout_secs = if probe {
            300
        } else {
            r.policy.as_ref().ok_or(INVALID)?.timeout_secs
        };
        let mut j = Job {
            id: self.clock.random_hex(16),
            resource_id: r.id.clone(),
            session: r.session.clone(),
            provider: r.provider,
            principal: who.to_string(),
            request: req,
            state: State::Queued,
            platform,
            created: now,
            updated: now,
            deadline: now + if probe { 300_000 } else { 3_600_000 },
            timeout_secs,
            remote_id: None,
            logs: vec![],
            manifest: None,
        };
        j.log(if probe { State::Handoff } else { State::Queued }, now);
        self.write("INSERT INTO build_jobs SELECT ?1,?2,?3,?4,nullif(?5,''),1,?6,NULL WHERE (SELECT count(*) FROM build_jobs WHERE active=1)<64 AND (SELECT count(*) FROM build_jobs WHERE active=1 AND principal=?2)<8 ON CONFLICT DO NOTHING RETURNING id AS json_col",
            &[&j.id,who,&j.request.key,&r.id,&j.slot()?,&encode(&j)?])?;
        Ok(j)
    }
    pub(super) fn probe(&self, id: &str) -> R<Value> {
        let r = self.resource(id)?;
        let req = Request {
            key: self.clock.random_hex(16),
            project: "orch-probe".into(),
            commit: sha(PROBE),
            target: TARGET.into(),
            profile: "rust-smoke".into(),
            resource_id: Some(id.into()),
        };
        let j = self.insert("probe", &r, req, None)?;
        Ok(j.view(self.now(), true))
    }
    pub(super) fn submit(&self, who: &str, req: Request) -> R<Value> {
        if !valid_submission_key(&req.key) {
            return Err(INVALID.into());
        }
        if let Some(old) = self
            .query::<Job>(
                "SELECT doc AS json_col FROM build_jobs WHERE principal=?1 AND request_key=?2",
                &[who, &req.key],
            )?
            .pop()
        {
            return if old.request == req && old.visible_to(who, &self.resource(&old.resource_id)?) {
                Ok(old.view(self.now(), false))
            } else {
                Err("submission key conflict".into())
            };
        }
        let active = self.active()?;
        let mut candidates = vec![];
        for r in self.resources()? {
            let Some(p) = &r.policy else { continue };
            if !r.enabled
                || (r.provider == Provider::Loom && req.resource_id.is_none())
                || !p.permits(who)
                || req.resource_id.as_ref().is_some_and(|id| id != &r.id)
                || req.project != p.project
                || req.commit != p.commit
                || req.profile != p.profile
                || req.target != p.target
            {
                continue;
            }
            if let Some(hw) = self.measured(&r)? {
                let load = active.iter().filter(|j| j.shares_slot(&r)).count();
                candidates.push((load, r, hw));
            }
        }
        let (_, r, hw) = candidates
            .into_iter()
            .min_by_key(|c| c.0)
            .ok_or("no authorized, enabled and probed build resource")?;
        Ok(self.insert(who, &r, req, Some(hw))?.view(self.now(), false))
    }
    pub(super) fn handoff(&self, id: &str) -> R<Value> {
        let mut j = self.job(id, None)?;
        let r = self.resource(&j.resource_id)?;
        let p = r.policy.as_ref().ok_or(MISSING)?;
        if j.state != State::Queued
            || j.session != r.session
            || !r.enabled
            || !p.permits(&j.principal)
            || !self.client_live(&j.principal)?
            || !self.measured(&r)?.is_some_and(|hw| hw.compatible(&j))
        {
            return Err("expired or unavailable build authorization".into());
        }
        let active = self.active()?;
        for other in &active {
            if other.state.reserved()
                && (other.shares_slot(&r) || other.request.project == j.request.project)
            {
                return Err(CONFLICT.into());
            }
        }
        if active
            .iter()
            .find(|o| o.shares_slot(&r) && o.state == State::Queued)
            .is_none_or(|o| o.id != id)
        {
            return Err("earlier request queued".into());
        }
        let before = encode(&j)?;
        j.deadline = self.now() + u64::from(j.timeout_secs) * 1000;
        j.log(State::Handoff, self.now());
        self.save(&j, &before, None)?;
        Ok(j.view(self.now(), true))
    }
    pub(super) fn running(&self, id: &str, remote_id: String) -> R<Value> {
        let mut j = self.job(id, None)?;
        if !label(&remote_id) || j.state != State::Handoff {
            return Err(INVALID.into());
        }
        let before = encode(&j)?;
        j.remote_id = Some(remote_id);
        j.log(State::Running, self.now());
        self.save(&j, &before, None)?;
        Ok(j.view(self.now(), true))
    }
    pub(super) fn cancel(&self, mut j: Job) -> R<Value> {
        if !j.state.terminal() && !matches!(j.state, State::CancelPending | State::TimedOut) {
            let before = encode(&j)?;
            j.log(
                if j.state == State::Queued {
                    State::Cancelled
                } else {
                    State::CancelPending
                },
                self.now(),
            );
            self.save(&j, &before, None)?;
        }
        Ok(j.view(self.now(), false))
    }
    pub(super) fn confirm_stopped(&self, id: &str) -> R<Value> {
        let mut j = self.job(id, None)?;
        let state = match j.state {
            State::CancelPending => State::Cancelled,
            State::TimedOut => State::Stopped,
            _ => return Err(INVALID.into()),
        };
        let before = encode(&j)?;
        j.log(state, self.now());
        self.save(&j, &before, None)?;
        Ok(j.view(self.now(), true))
    }
    pub(super) fn inspect(&self, id: &str) -> R<Value> {
        let j = self.job(id, None)?;
        let r = self.resource(&j.resource_id)?;
        let mut v = j.view(self.now(), true);
        v["logs"] = json!(j.logs);
        if r.provider == Provider::Loom {
            let target = self
                .loom_targets()
                .into_iter()
                .find(|t| t.matches(&r) && t.available && j.session == r.session);
            let Some(t) = target else {
                return Ok(v);
            };
            v["destination"] = json!(t.destination());
        }
        if j.state == State::Handoff
            && j.session == r.session
            && (j.principal == "probe"
                || (r.enabled
                    && self.client_live(&j.principal)?
                    && j.visible_to(&j.principal, &r)
                    && self.measured(&r)?.is_some_and(|hw| hw.compatible(&j))))
        {
            let script = r.provider.script(&j, r.policy.as_ref())?;
            v["script_sha256"] = json!(sha(&script));
            v["script"] = Value::String(script);
        }
        Ok(v)
    }
    pub(super) fn finish(&self, id: &str, remote: &str, receipt: Receipt) -> R<Value> {
        let mut j = self.job(id, None)?;
        if j.state != State::Running
            || j.remote_id.as_deref() != Some(remote)
            || j.deadline <= self.now()
        {
            return Err(CONFLICT.into());
        }
        receipt.verify(&j)?;
        let before = encode(&j)?;
        j.platform = Some(receipt.platform.clone());
        j.manifest = Some(receipt.manifest.clone());
        j.logs.extend(receipt.lines.clone());
        j.log(
            if receipt.manifest.exit_code == 0 {
                State::Succeeded
            } else {
                State::Failed
            },
            self.now(),
        );
        self.save(&j, &before, Some(&receipt))?;
        Ok(j.view(self.now(), true))
    }
    pub(super) fn artifact(&self, j: Job) -> R<Value> {
        if j.state != State::Succeeded {
            return Err("no successful artifact".into());
        }
        let receipt: Receipt = self
            .query(
                "SELECT receipt AS json_col FROM build_jobs WHERE id=?1",
                &[&j.id],
            )?
            .pop()
            .ok_or(MISSING)?;
        receipt.verify(&j)?;
        if Some(&receipt.manifest) != j.manifest.as_ref() {
            return Err(INVALID.into());
        }
        Ok(json!(receipt))
    }
}
