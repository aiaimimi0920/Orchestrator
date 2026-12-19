//! Offline inspection only. Enumerate the two known levels, never file
//! contents inside a workspace and never an arbitrary path from a receipt.
use super::*;
use std::collections::BTreeSet;

#[derive(Default, Serialize)]
pub struct ScratchInventory {
    pub entries: usize,
    pub bound: usize,
    pub legacy_receipts: usize,
    pub foreign: usize,
    pub unmarked: usize,
    pub orphan_receipts: usize,
    pub claims: usize,
    pub invalid: usize,
}

impl ScratchInventory {
    pub fn needs_review(&self) -> bool {
        self.legacy_receipts
            + self.foreign
            + self.unmarked
            + self.orphan_receipts
            + self.claims
            + self.invalid
            != 0
    }

    fn count(&mut self) -> Result<()> {
        self.entries += 1;
        ensure!(
            self.entries <= 65536,
            "scratch inventory exceeds 65536 entries"
        );
        Ok(())
    }

    fn scan(&mut self, parent: &Path, expected_hub: &str, node: &str) -> Result<()> {
        // Match actual directory entries exactly, even on case-insensitive
        // filesystems. A stale or misspelled sidecar must not pass preflight.
        let mut dirs = BTreeSet::new();
        let mut receipts = BTreeSet::new();
        for entry in fs::read_dir(parent)? {
            let entry = entry?;
            self.count()?;
            let Ok(name) = entry.file_name().into_string() else {
                self.invalid += 1;
                continue;
            };
            let meta = fs::symlink_metadata(entry.path())?;
            if is_link(&meta) {
                self.invalid += 1;
            } else if meta.is_dir() && portable_segment(&name) {
                dirs.insert(name);
            } else if let Some(suffix) = name
                .strip_prefix(".orch-session-")
                .filter(|_| meta.is_file())
            {
                if let Some(id) = suffix
                    .strip_suffix(".json")
                    .filter(|id| portable_segment(id))
                {
                    receipts.insert(id.to_owned());
                } else if suffix.ends_with(".claim") {
                    self.claims += 1;
                } else {
                    self.invalid += 1;
                }
            } else {
                self.invalid += 1;
            }
        }
        self.orphan_receipts += receipts.difference(&dirs).count();
        self.unmarked += dirs.difference(&receipts).count();
        for id in dirs.intersection(&receipts) {
            match read(&parent.join(id)) {
                Ok(Some(row))
                    if row.hub_hash != expected_hub
                        || row.node_id.as_deref().is_some_and(|n| n != node) =>
                {
                    self.foreign += 1
                }
                Ok(Some(row)) if row.attempt.is_none() => self.legacy_receipts += 1,
                Ok(Some(_)) => self.bound += 1,
                // Do not report filenames, paths or receipt data. Any
                // malformed, missing or unreadable pair fails the gate.
                Ok(None) | Err(_) => self.invalid += 1,
            }
        }
        Ok(())
    }
}

pub fn inspect_scratch(root: &Path, hub: &str, node: &str) -> Result<ScratchInventory> {
    crate::control_endpoint(hub)?;
    ensure!(orch_protocol::valid_node_id(node), "invalid node ID");
    ensure!(root.is_absolute(), "expected absolute scratch path");
    let root =
        checked_directory(root).map_err(|_| anyhow::anyhow!("missing or unsafe scratch root"))?;
    let expected = hub_hash(hub);
    let mut report = ScratchInventory::default();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        report.count()?;
        let meta = fs::symlink_metadata(entry.path())?;
        if !is_link(&meta)
            && meta.is_dir()
            && matches!(
                entry.file_name().to_str(),
                Some("scratch" | "wan-snapshots" | "lan-worktrees")
            )
        {
            report.scan(&entry.path(), &expected, node)?;
        } else {
            report.invalid += 1;
        }
    }
    Ok(report)
}
