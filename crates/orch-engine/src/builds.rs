//! Manual build records never enter command dispatch. Paired devices use the node registry.
//! Both hosts serialize mutations across synchronous reads and the final CAS.
use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::{valid_submission_key, McpClient, McpTokenScope};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
mod adapter;
mod imports;
mod jobs;
mod loom;
mod resources;
use adapter::*;
pub use imports::CloudImports;
pub const CLOUD_PAIR_TTL_MS: u64 = 600_000;
use jobs::*;
use resources::*;

pub const RESOURCES: &str =
    "CREATE TABLE IF NOT EXISTS build_resources(id TEXT PRIMARY KEY NOT NULL, doc TEXT NOT NULL)";
pub const JOBS:&str="CREATE TABLE IF NOT EXISTS build_jobs(id TEXT PRIMARY KEY NOT NULL, principal TEXT NOT NULL, request_key TEXT NOT NULL, resource TEXT NOT NULL, slot TEXT UNIQUE, active INTEGER NOT NULL, doc TEXT NOT NULL, receipt TEXT, UNIQUE(principal, request_key))";
pub const ACTIVE_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS build_active ON build_jobs(active,resource)";
const MISSING: &str = "build not found or not authorized";
const INVALID: &str = "invalid build request";
const CONFLICT: &str = "build changed or capacity exhausted; refresh before retrying";
type R<T> = Result<T, String>;

pub trait Store {
    fn rows(&self, sql: &'static str, args: &[&str]) -> R<Vec<String>>;
}

pub struct Service<'a> {
    db: &'a dyn Store,
    clock: &'a dyn EntropyClock,
    registry: &'a dyn HubStorage,
    signals: &'a dyn NodeSignalSink,
    min_disk: u64,
    loom_enabled: bool,
    imports: &'a CloudImports,
}

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    pub fn build_service(&self) -> R<Service<'_>> {
        Ok(Service {
            db: self.storage.build_store().ok_or("builds not supported")?,
            clock: &self.clock,
            registry: &self.storage,
            signals: &self.signals,
            min_disk: self.router.weights.min_free_disk_gib,
            loom_enabled: self.supports_loom_domains(),
            imports: &imports::DEFAULTS,
        })
    }
}

fn parse<T: DeserializeOwned>(args: Value) -> R<T> {
    if !args.is_object() {
        return Err(INVALID.into());
    }
    serde_json::from_value(args).map_err(|_| INVALID.into())
}
fn encode(v: &impl Serialize) -> R<String> {
    serde_json::to_string(v).map_err(|_| INVALID.into())
}
fn sha(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn label(s: &str) -> bool {
    (1..=80).contains(&s.len())
        && !s.starts_with(['-', '.'])
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Admin {
    PairCloud {
        provider: Provider,
        key: String,
        environment: String,
    },
    Import {
        provider: Provider,
        key: String,
    },
    Add {
        provider: Provider,
        name: String,
        environment: String,
    },
    Configure {
        id: String,
        policy: Policy,
    },
    Enable {
        id: String,
        enabled: bool,
    },
    Disconnect {
        id: String,
    },
    Probe {
        id: String,
    },
    PairLoom {
        id: String,
        epoch: String,
    },
    ProbeLoom {
        id: String,
        epoch: String,
    },
    Handoff {
        id: String,
    },
    Running {
        id: String,
        remote_id: String,
    },
    Finish {
        id: String,
        remote_id: String,
        receipt: Box<Receipt>,
    },
    Cancel {
        id: String,
    },
    ConfirmStopped {
        id: String,
    },
    Inspect {
        id: String,
    },
    Artifact {
        id: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Id {
    id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Logs {
    id: String,
    #[serde(default)]
    cursor: usize,
}

impl Service<'_> {
    fn query<T: DeserializeOwned>(&self, sql: &'static str, args: &[&str]) -> R<Vec<T>> {
        self.db
            .rows(sql, args)?
            .iter()
            .map(|s| serde_json::from_str(s).map_err(|_| "invalid build record".into()))
            .collect()
    }
    fn write(&self, sql: &'static str, args: &[&str]) -> R<()> {
        if self.db.rows(sql, args)?.len() != 1 {
            return Err(CONFLICT.into());
        }
        Ok(())
    }
    fn now(&self) -> u64 {
        self.clock.now_ms()
    }
    fn client_live(&self, id: &str) -> R<bool> {
        Ok(id == "owner"
            || self
                .registry
                .clients(self.now())
                .map_err(|_| "MCP registry unavailable")?
                .iter()
                .any(|c| {
                    c.token_id == id && c.scopes.iter().any(|s| s.allows(&McpTokenScope::BuildsUse))
                }))
    }
    pub fn dashboard(&self) -> R<Value> {
        self.expire()?;
        let resources = self.resources()?;
        let active = self.active()?;
        let recent: Vec<Job> = self.query(
            "SELECT doc AS json_col FROM build_jobs WHERE active=0 ORDER BY rowid DESC LIMIT 30",
            &[],
        )?;
        let jobs: Vec<_> = active
            .iter()
            .chain(&recent)
            .map(|j| j.view(self.now(), true))
            .collect();
        let targets = self.loom_targets();
        Ok(
            json!({"resources":self.inventory(&resources,&active,None,&targets)?,"jobs":jobs,"loom_targets":targets,"cloud_imports":self.imports.catalog()?,"cloud_nodes":self.cloud_nodes()?}),
        )
    }
    pub fn manage(&self, args: Value) -> R<Value> {
        self.expire()?;
        match parse::<Admin>(args)? {
            Admin::PairCloud {
                provider,
                key,
                environment,
            } => self.pair_cloud(provider, &key, &environment),
            Admin::Import { provider, key } => self.import_cloud(provider, &key),
            Admin::Add {
                provider,
                name,
                environment,
            } => self.add(provider, name, environment),
            Admin::Probe { id } if !id.starts_with("loom-") => self.probe(&id),
            Admin::Probe { .. } => Err(INVALID.into()),
            Admin::PairLoom { id, epoch } => self.pair_loom(&id, &epoch),
            Admin::ProbeLoom { id, epoch } => self.probe_loom(&id, &epoch),
            Admin::Configure { id, policy } => self.configure(&id, policy),
            Admin::Enable { id, enabled } => {
                if enabled {
                    let r = self.resource(&id)?;
                    if r.policy.is_none() || self.measured(&r)?.is_none() {
                        return Err("approved profile and fresh probe required".into());
                    }
                }
                self.change(&id, |r| r.enabled = enabled)
            }
            Admin::Disconnect { id } => self.change(&id, |r| {
                r.enabled = false;
                r.session = self.clock.random_hex(16);
            }),
            Admin::Handoff { id } => self.handoff(&id),
            Admin::Running { id, remote_id } => self.running(&id, remote_id),
            Admin::Finish {
                id,
                remote_id,
                receipt,
            } => self.finish(&id, &remote_id, *receipt),
            Admin::Cancel { id } => self.cancel(self.job(&id, None)?),
            Admin::ConfirmStopped { id } => self.confirm_stopped(&id),
            Admin::Inspect { id } => self.inspect(&id),
            Admin::Artifact { id } => self.artifact(self.job(&id, None)?),
        }
    }
    pub(crate) fn tool(&self, principal: &str, name: &str, args: Value) -> R<Value> {
        self.expire()?;
        match name {
            "list_build_resources" if args == json!({}) => self.inventory(
                &self.resources()?,
                &self.active()?,
                Some(principal),
                &self.loom_targets(),
            ),
            "submit_build" => self.submit(principal, parse(args)?),
            "get_build_history" if args == json!({}) => {
                let jobs:Vec<Job>=self.query("SELECT doc AS json_col FROM build_jobs WHERE principal=?1 ORDER BY rowid DESC LIMIT 50",&[principal])?;
                let resources = self.resources()?;
                Ok(Value::Array(
                    jobs.iter()
                        .filter(|j| resources.iter().any(|r| j.visible_to(principal, r)))
                        .map(|j| j.view(self.now(), false))
                        .collect(),
                ))
            }
            "get_build_logs" => {
                let Logs { id, cursor } = parse(args)?;
                let j = self.job(&id, Some(principal))?;
                let lines = j.logs.get(cursor..).ok_or(INVALID)?;
                Ok(json!({"lines":lines,"cursor":j.logs.len()}))
            }
            _ => {
                let j = self.job(&parse::<Id>(args)?.id, Some(principal))?;
                match name {
                    "get_build_status" => Ok(j.view(self.now(), false)),
                    "cancel_build" => self.cancel(j),
                    "fetch_build_artifacts" => self.artifact(j),
                    _ => Err(INVALID.into()),
                }
            }
        }
    }
}
