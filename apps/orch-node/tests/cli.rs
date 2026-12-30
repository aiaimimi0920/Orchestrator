use std::fs;
use std::path::Path;
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

#[path = "otter/pipe.rs"]
mod otter;

fn inspect(path: &Path, extra: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_orch-node"))
        .arg("--inspect-scratch")
        .arg(path)
        .args([
            "--hub",
            "https://fixture.invalid/w/a",
            "--node-id",
            "synthetic",
        ])
        .args(extra)
        .env("ORCH_NODE_TOKEN", "private-sentinel")
        .env("ORCH_HUB_URL", "http://insecure.invalid")
        .output()
        .unwrap()
}

#[test]
fn upgrade_inventory_is_offline_read_only_and_never_adopts_old_directories() {
    let root = std::env::temp_dir().join(format!(
        "orch-inventory-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    assert!(!inspect(&root, &[]).status.success());
    assert!(!root.exists());
    let old = root.join("scratch/private-sentinel");
    fs::create_dir_all(&old).unwrap();
    let draft = old.join("draft");
    fs::write(&draft, "private-sentinel").unwrap();
    let receipt = root.join("scratch/.orch-session-lost.json");
    fs::write(&receipt, "private-sentinel").unwrap();
    fs::write(root.join("scratch/.orch-session-lost.claim"), "").unwrap();
    fs::create_dir(root.join("scratch/broken")).unwrap();
    fs::write(
        root.join("scratch/.orch-session-broken.json"),
        "private-sentinel",
    )
    .unwrap();
    let out = inspect(&root, &[]);
    assert!(!out.status.success());
    for bytes in [&out.stdout, &out.stderr] {
        assert!(!String::from_utf8_lossy(bytes).contains("private-sentinel"));
    }
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["event"], "orch_scratch_inventory");
    assert_eq!(report["needs_review"], true);
    for key in ["unmarked", "orphan_receipts", "claims", "invalid"] {
        assert_eq!(report["counts"][key], 1);
    }
    assert_eq!(report["counts"]["entries"], 6);
    assert_eq!(fs::read_dir(root.join("scratch")).unwrap().count(), 5);
    for path in [draft, receipt] {
        assert_eq!(fs::read(path).unwrap(), b"private-sentinel");
    }
    let clean = root.with_extension("new");
    fs::create_dir(&clean).unwrap();
    let ok = inspect(&clean, &[]);
    assert!(ok.status.success() && ok.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&ok.stdout).unwrap()["needs_review"],
        false
    );
    let bad = inspect(&clean, &["--pair-code", "private-sentinel"]);
    assert!(!bad.status.success() && bad.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&bad.stderr).contains("private-sentinel"));
    assert_eq!(fs::read_dir(&clean).unwrap().count(), 0);

    // Non-destructive quarantine moves all review-flagged items into a fresh archive directory
    // on the same volume without echoing filenames/secrets or deleting user bytes.
    let archive = root.with_extension("quarantine");
    let q_out = Command::new(env!("CARGO_BIN_EXE_orch-node"))
        .args(["--quarantine-scratch"])
        .arg(&root)
        .args(["--archive-to"])
        .arg(&archive)
        .args([
            "--hub",
            "https://fixture.invalid/w/a",
            "--node-id",
            "synthetic",
        ])
        .env("ORCH_NODE_TOKEN", "private-sentinel")
        .output()
        .unwrap();
    assert!(q_out.status.success(), "{q_out:?}");
    for bytes in [&q_out.stdout, &q_out.stderr] {
        assert!(!String::from_utf8_lossy(bytes).contains("private-sentinel"));
    }
    let q_json: serde_json::Value = serde_json::from_slice(&q_out.stdout).unwrap();
    assert_eq!(q_json["event"], "orch_scratch_quarantined");
    assert_eq!(q_json["receipt"]["moved_entries"], 5);
    assert_eq!(q_json["receipt"]["preserved_bound"], 0);

    // Original user files remain intact inside the quarantine archive.
    assert_eq!(
        fs::read(archive.join("scratch/private-sentinel/draft")).unwrap(),
        b"private-sentinel"
    );
    assert_eq!(
        fs::read(archive.join("scratch/.orch-session-lost.json")).unwrap(),
        b"private-sentinel"
    );

    // Scratch root now passes --inspect-scratch cleanly, and re-running onto an existing archive fails closed.
    let after_ok = inspect(&root, &[]);
    assert!(after_ok.status.success());
    let dup = Command::new(env!("CARGO_BIN_EXE_orch-node"))
        .args(["--quarantine-scratch"])
        .arg(&root)
        .args(["--archive-to"])
        .arg(&archive)
        .args([
            "--hub",
            "https://fixture.invalid/w/a",
            "--node-id",
            "synthetic",
        ])
        .output()
        .unwrap();
    assert!(!dup.status.success() && dup.stdout.is_empty());

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&clean);
    let _ = fs::remove_dir_all(&archive);
}
