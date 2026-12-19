use super::*;
use std::fs;

const HUB: &str = "https://hub/w/a";

fn root(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "orch-ownership-{name}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ))
}

async fn cancel(root: &Path, task: &TaskRecord) -> Result<()> {
    cleanup_cancelled_workspace(
        root,
        HUB,
        &task.task_id,
        task.created_at_ms,
        task.attempt(),
        &task.session.as_ref().unwrap().node_id,
    )
    .await
}

#[tokio::test]
async fn only_the_exact_idle_owner_can_dispose_of_a_draft() {
    let root = root("attempt");
    let (logs, _) = mpsc::unbounded_channel();
    let task = agent(0);
    let mut first = prepare_workspace_sync(&task, HUB, &root, &logs)
        .await
        .unwrap();
    let draft = first.path().join("draft");
    fs::write(&draft, b"not committed").unwrap();
    first.retain(&task, HUB, true).unwrap();
    let mut another = agent(1);
    another.session.as_mut().unwrap().node_id = "other".into();
    assert!(prepare_workspace_sync(&another, HUB, &root, &logs)
        .await
        .is_err());
    assert!(prepare_workspace_sync(&agent(2), HUB, &root, &logs)
        .await
        .is_err());
    let mut next = agent(1);
    next.retry_count = 1;
    let mut second = prepare_workspace_sync(&next, HUB, &root, &logs)
        .await
        .unwrap();
    second.retain(&next, HUB, false).unwrap();
    let inventory = inspect_scratch(&root, HUB, "pc").unwrap();
    assert_eq!(inventory.bound, 1);
    assert!(!inventory.needs_review());
    assert_eq!(inspect_scratch(&root, HUB, "other").unwrap().foreign, 1);
    assert_eq!(
        inspect_scratch(&root, "https://hub/w/b", "pc")
            .unwrap()
            .foreign,
        1
    );
    let mut different = next.clone();
    different.created_at_ms += 1;
    another.retry_count = 1;
    for wrong in [task, agent(1), another, different, agent(2)] {
        assert!(cancel(&root, &wrong).await.is_err());
        assert_eq!(fs::read(&draft).unwrap(), b"not committed");
    }
    let claim = root.join("scratch/.orch-session-task_1.claim");
    fs::File::create_new(&claim).unwrap();
    assert!(cancel(&root, &next).await.is_err());
    assert!(prepare_workspace_sync(&agent(2), HUB, &root, &logs)
        .await
        .is_err());
    assert_eq!(fs::read(&draft).unwrap(), b"not committed");
    fs::remove_file(claim).unwrap();
    cancel(&root, &next).await.unwrap();
    assert!(!draft.exists());
    assert_eq!(fs::read_dir(root.join("scratch")).unwrap().count(), 0);
}

#[tokio::test]
async fn old_bound_receipt_can_resume_but_not_authorize_remote_cleanup() {
    let root = root("upgrade");
    let (logs, _) = mpsc::unbounded_channel();
    let task = agent(0);
    let mut first = prepare_workspace_sync(&task, HUB, &root, &logs)
        .await
        .unwrap();
    let draft = first.path().join("draft");
    fs::write(&draft, b"before upgrade").unwrap();
    first.retain(&task, HUB, true).unwrap();
    let receipt = root.join("scratch/.orch-session-task_1.json");
    let mut legacy: serde_json::Value =
        serde_json::from_slice(&fs::read(&receipt).unwrap()).unwrap();
    let obj = legacy.as_object_mut().unwrap();
    obj.remove("attempt");
    obj.remove("node_id");
    fs::write(&receipt, serde_json::to_vec(&legacy).unwrap()).unwrap();
    assert_eq!(
        inspect_scratch(&root, HUB, "pc").unwrap().legacy_receipts,
        1
    );
    assert!(cancel(&root, &task).await.is_err());
    let next = agent(1);
    let mut workspace = prepare_workspace_sync(&next, HUB, &root, &logs)
        .await
        .unwrap();
    assert_eq!(fs::read(&draft).unwrap(), b"before upgrade");
    workspace.retain(&next, HUB, true).unwrap();
    assert!(!inspect_scratch(&root, HUB, "pc").unwrap().needs_review());
    cancel(&root, &next).await.unwrap();
    assert!(!draft.exists());
}

#[tokio::test]
async fn a_locked_git_worktree_retains_its_receipt_until_git_confirms_removal() {
    let root = root("worktree");
    let repo = root.join("repo");
    let parent = root.join("lan-worktrees");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir(&parent).unwrap();
    let run = |args: &[&str]| {
        let result = std::process::Command::new("git")
            .current_dir(&repo)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        result.stdout
    };
    run(&["init", "--quiet"]);
    let path = parent.join("task_1");
    let dir = path.to_str().unwrap();
    run(&[
        "worktree", "add", "--orphan", "--lock", "-b", "fixture", dir,
    ]);
    let mut workspace = PreparedWorkspace {
        path: path.clone(),
        owned: true,
        worktree_repo: Some(repo.clone()),
        receipt: None,
    };
    let task = agent(0);
    fs::write(path.join("draft"), b"changes").unwrap();
    workspace.retain(&task, HUB, true).unwrap();
    let receipt = parent.join(".orch-session-task_1.json");
    assert!(cancel(&root, &task).await.is_err());
    assert!(receipt.is_file());
    assert_eq!(fs::read(path.join("draft")).unwrap(), b"changes");
    run(&["worktree", "unlock", dir]);
    cancel(&root, &task).await.unwrap();
    assert!(!path.exists() && !receipt.exists());
    let listing = String::from_utf8(run(&["worktree", "list", "--porcelain"])).unwrap();
    assert_eq!(
        listing
            .lines()
            .filter(|l| l.starts_with("worktree "))
            .count(),
        1
    );
}
