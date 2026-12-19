use super::*;

#[test]
fn encoded_size_is_bounded_across_files_and_discounts_unchanged_payloads() {
    let root = std::env::temp_dir().join(format!("snapshot-size-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    for name in ["one", "two"] {
        std::fs::File::create(root.join(name))
            .unwrap()
            .set_len(12 * 1024 * 1024)
            .unwrap();
    }
    // Base64 alone fills 32 MiB. Counting only content would miss the envelope.
    assert!(pack_workspace_snapshot(&root, "sample")
        .unwrap_err()
        .to_string()
        .contains("32 MiB"));
    let mut baseline = BTreeMap::new();
    baseline.insert(
        "one".into(),
        hex::encode(Sha256::digest(std::fs::read(root.join("one")).unwrap())),
    );
    let delta = pack_workspace_snapshot_delta(&root, "sample", &baseline).unwrap();
    assert_eq!(delta.transmitted_payload_bytes(), 16 * 1024 * 1024);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn prune_preserves_excluded_and_oversized_local_files() {
    let root = std::env::temp_dir().join(format!("snap-retention-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let empty = pack_workspace_snapshot(&root, "sample").unwrap();
    for rel in [
        "cache.sqlite3",
        "cache.sqlite3-wal",
        "a.tmp",
        "target-fast/bin",
        "tmp-test/data",
        ".git",
    ] {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"local").unwrap();
    }
    let large = root.join("large.dat");
    std::fs::File::create(&large)
        .unwrap()
        .set_len(MAX_SINGLE_FILE_BYTES + 1)
        .unwrap();
    std::fs::write(root.join("old.rs"), "stale").unwrap();
    assert_eq!(
        pack_workspace_snapshot(&root, "sample")
            .unwrap()
            .files
            .len(),
        1
    );
    assert_eq!(unpack_workspace_snapshot(&empty, &root).unwrap(), 0);
    assert!(!root.join("old.rs").exists());
    for rel in [
        "cache.sqlite3",
        "cache.sqlite3-wal",
        "a.tmp",
        "target-fast/bin",
        "tmp-test/data",
        ".git",
    ] {
        assert_eq!(std::fs::read(root.join(rel)).unwrap(), b"local");
    }
    assert_eq!(
        std::fs::metadata(large).unwrap().len(),
        MAX_SINGLE_FILE_BYTES + 1
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn invalid_later_entry_is_rejected_before_writing_or_pruning() {
    let root = std::env::temp_dir().join(format!("snap-validation-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("old"), "original").unwrap();
    let mut bundle = pack_workspace_snapshot(&root, "sample").unwrap();
    bundle.files[0].rel_path = "new".into();
    let first = bundle.files[0].clone();
    for kind in ["size", "duplicate", "alias", "delta", "conflict"] {
        let mut last = first.clone();
        last.rel_path = "last".into();
        match kind {
            "size" => last.size_bytes += 1,
            "duplicate" => last.rel_path = "NEW".into(),
            "alias" => last.rel_path = "dir/./file".into(),
            "delta" => {
                last.unchanged = true;
                last.content_b64.clear();
            }
            _ => last.rel_path = "new/file".into(),
        }
        bundle.files = vec![first.clone(), last];
        bundle.bundle_sha256 = compute_manifest_digest(&bundle.files);
        assert!(unpack_workspace_snapshot(&bundle, &root).is_err(), "{kind}");
        assert!(!root.join("new").exists());
        assert_eq!(std::fs::read(root.join("old")).unwrap(), b"original");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn snapshot_delta_skips_unchanged_payloads_and_blocks_path_traversal() {
    let tmp = std::env::temp_dir().join(format!(
        "orch_snap_delta_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let src = tmp.join("src_proj");
    let dst = tmp.join("dst_proj");
    std::fs::create_dir_all(src.join("src")).unwrap();
    std::fs::create_dir_all(src.join("target").join("debug")).unwrap();

    std::fs::write(src.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
    std::fs::write(
        src.join("src").join("lib.rs"),
        "pub fn answer() -> i32 { 42 }\n".repeat(50),
    )
    .unwrap();
    std::fs::write(src.join("target").join("debug").join("demo.exe"), b"binary").unwrap();

    let full_bundle = pack_workspace_snapshot(&src, "demo").unwrap();
    assert_eq!(full_bundle.files.len(), 2);
    let full_bytes = full_bundle.transmitted_payload_bytes();
    assert!(full_bytes > 1000);

    let written_initial = unpack_workspace_snapshot(&full_bundle, &dst).unwrap();
    assert_eq!(written_initial, 2);

    // Modify ONLY Cargo.toml; keep large src/lib.rs unchanged -> delta snapshot transmits tiny payload!
    let baseline = full_bundle.digest_index();
    std::fs::write(
        src.join("Cargo.toml"),
        "[package]\nname = \"demo\"\nversion = \"0.2.0\"\n",
    )
    .unwrap();
    let delta_bundle = pack_workspace_snapshot_delta(&src, "demo", &baseline).unwrap();
    let delta_bytes = delta_bundle.transmitted_payload_bytes();
    assert!(
        delta_bytes < full_bytes / 5,
        "delta payload ({delta_bytes}B) should be much smaller than full payload ({full_bytes}B)"
    );

    let written_delta = unpack_workspace_snapshot(&delta_bundle, &dst).unwrap();
    assert_eq!(
        written_delta, 1,
        "only the 1 modified file should be rewritten"
    );

    // Stale deleted files in dst must be pruned upon subsequent unpack!
    std::fs::write(dst.join("src").join("stale_orphan.rs"), "// orphan\n").unwrap();
    assert!(dst.join("src").join("stale_orphan.rs").exists());
    let written_prune = unpack_workspace_snapshot(&delta_bundle, &dst).unwrap();
    assert_eq!(written_prune, 0);
    assert!(
        !dst.join("src").join("stale_orphan.rs").exists(),
        "stale deleted file must be pruned from warm destination"
    );

    // Path traversal must fail closed
    let mut evil = full_bundle;
    evil.files[0].rel_path = "../escaped.txt".into();
    evil.bundle_sha256 = compute_manifest_digest(&evil.files);
    assert!(unpack_workspace_snapshot(&evil, &dst).is_err());

    let _ = std::fs::remove_dir_all(&tmp);
}
