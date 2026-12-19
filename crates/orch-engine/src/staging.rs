use crate::{EntropyClock, HubStorage, NodeSignalSink, OrchestratorEngine};
use orch_protocol::*;

impl<S: HubStorage, N: NodeSignalSink, C: EntropyClock> OrchestratorEngine<S, N, C> {
    /// Called at actual delivery, including a delayed flush of a persisted assignment.
    pub(super) fn prepare_delivery(&self, task: &mut TaskRecord, now: u64) -> Result<(), String> {
        let resumed_session = task.session.as_ref().is_some_and(|s| s.turn_count > 0);
        let mut live_source = None;
        let key = if resumed_session {
            None
        } else {
            match &mut task.sync_plan {
                Some(SyncPlan::WanSnapshot {
                    source_node_id,
                    provider,
                    object_key,
                }) => {
                    if *provider != SnapshotProvider::CloudflareR2 {
                        return Err(
                            "Google Drive workspace snapshot transfer is not implemented".into(),
                        );
                    }
                    let latest = latest_snapshot_key(
                        task.req
                            .project_id
                            .as_deref()
                            .ok_or("missing snapshot project")?,
                    )?;
                    if *object_key != latest && !object_key.starts_with(STAGED_SNAPSHOT_PREFIX) {
                        return Err("snapshot key does not match project".into());
                    }
                    if !source_node_id
                        .as_deref()
                        .is_some_and(|id| self.signals.is_node_connected(id))
                    {
                        if let Some(owner) = self.storage.list_nodes(true)?.into_iter().find(|n| {
                            n.workspaces.iter().any(|ws| {
                                ws.is_primary_worktree
                                    && Some(&ws.project_id) == task.req.project_id.as_ref()
                            }) && self.signals.is_node_connected(&n.node_id)
                        }) {
                            *source_node_id = Some(owner.node_id);
                        }
                    }
                    live_source = source_node_id
                        .as_deref()
                        .filter(|id| self.signals.is_node_connected(id));
                    if live_source.is_some() {
                        *object_key = format!(
                            "{STAGED_SNAPSHOT_PREFIX}{:016x}-{}.bundle.json",
                            now,
                            self.clock.random_hex(16)
                        );
                    } else if object_key.starts_with(STAGED_SNAPSHOT_PREFIX) {
                        return Err("live snapshot source disconnected before delivery".into());
                    }
                    Some(object_key.as_str())
                }
                _ => None,
            }
        };

        // Explicit grants occupy request order (also true for older persisted records);
        // only auto snapshot grants follow them. Receipts never contain usable credentials.
        let mut grants = Vec::new();
        let mut external = None;
        for (i, req) in task.req.resource_leases.iter().enumerate() {
            if let Some(old) = task.granted_leases.get(i).filter(|g| {
                g.provider == req.provider
                    && !g.credential_value.is_empty()
                    && g.scopes == req.scopes
                    && g.expires_at_ms > now
                    && !matches!(
                        g.credential_kind,
                        IssuedCredentialKind::PresignedDownloadUrl
                            | IssuedCredentialKind::PresignedUploadUrl
                    )
                    && !(key.is_some() && req.provider == AccountProvider::Cloudflare)
            }) {
                grants.push(old.clone());
            } else {
                let is_snapshot = req.provider == AccountProvider::Cloudflare
                    && req.scopes.iter().any(|s| s.starts_with("snapshot:"));
                let (grant, binding) = self.acquire_lease_for_account(
                    AcquireLeaseRequest {
                        provider: req.provider.clone(),
                        scopes: req.scopes.clone(),
                        task_id: Some(task.task_id.clone()),
                        object_key: key.filter(|_| is_snapshot).map(str::to_owned),
                        ttl_secs: 1800,
                        preferred_account_label: req.preferred_account_label.clone(),
                    },
                    None,
                )?;
                if grant.credential_kind == IssuedCredentialKind::PresignedDownloadUrl
                    && external.is_none()
                {
                    external = Some(binding);
                }
                grants.push(grant);
            }
        }
        if let Some(key) = key {
            let request = |scope: &str, ttl_secs| AcquireLeaseRequest {
                provider: AccountProvider::Cloudflare,
                scopes: vec![scope.into()],
                task_id: Some(task.task_id.clone()),
                object_key: Some(key.into()),
                ttl_secs,
                preferred_account_label: None,
            };
            let external_id = if external.is_some() {
                external
            } else if let Some((read, binding)) =
                self.auto_snapshot_reader(request("snapshot:read", 1800), live_source.is_some())?
            {
                grants.push(read);
                Some(binding)
            } else {
                let (url, expiry) = self.mint_hub_snapshot_ticket_path("GET", key, 1800);
                grants.push(ShortLivedLeaseGrant {
                    lease_id: format!("lease_{}", self.clock.random_hex(8)),
                    account_id: "hub-native-r2-binding".into(),
                    provider: AccountProvider::Cloudflare,
                    scopes: vec!["snapshot:read".into()],
                    credential_kind: IssuedCredentialKind::PresignedDownloadUrl,
                    credential_value: url,
                    expires_at_ms: expiry,
                });
                None
            };
            if let Some(src) = live_source {
                let project_id = task
                    .req
                    .project_id
                    .as_deref()
                    .ok_or("missing snapshot project")?;
                let latest = latest_snapshot_key(project_id)?;
                let (upload_url, latest_upload_url) = if let Some(binding) = external_id {
                    let (put, _) = self.acquire_lease_for_account(
                        request("snapshot:write", 900),
                        Some(&binding),
                    )?;
                    if put.credential_kind != IssuedCredentialKind::PresignedUploadUrl {
                        return Err("snapshot account cannot issue an upload URL".into());
                    }
                    let mirror_req = AcquireLeaseRequest {
                        object_key: Some(latest),
                        ..request("snapshot:write", 900)
                    };
                    let mirror = self
                        .acquire_lease_for_account(mirror_req, Some(&binding))
                        .ok()
                        .map(|(grant, _)| grant)
                        .filter(|g| g.credential_kind == IssuedCredentialKind::PresignedUploadUrl)
                        .map(|g| g.credential_value);
                    if mirror.is_none() {
                        self.log_system(&task.task_id, "Snapshot staged delivery will not refresh offline latest: no mirror lease", now)?;
                    }
                    (put.credential_value, mirror)
                } else {
                    (
                        self.mint_hub_snapshot_ticket_path("PUT", key, 900).0,
                        Some(self.mint_hub_snapshot_ticket_path("PUT", &latest, 900).0),
                    )
                };
                if !self.signals.send_to_node(
                    src,
                    HubToNodeFrame::StageWorkspaceSnapshot {
                        project_id: project_id.into(),
                        object_key: key.into(),
                        upload_url,
                        latest_upload_url,
                    },
                ) {
                    return Err("staging request was not delivered to the source node".into());
                }
            }
        }
        task.granted_leases = grants;
        Ok(())
    }
}
