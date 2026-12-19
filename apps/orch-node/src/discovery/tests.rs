use super::*;
use std::fs;

#[test]
fn explicit_projects_fail_closed_and_preserve_project_to_path_binding() {
    let root =
        std::env::temp_dir().join(format!("orch-projects-{}-{}", std::process::id(), now_ms()));
    assert!(discover_projects(None).unwrap().1.is_empty());
    assert!(discover_projects(Some(&root)).is_err());
    let path = root.join("项目");
    fs::create_dir_all(path.join(".git")).unwrap();
    let origin = root.join(".project-origin.json");
    for bad in ["{", "{}", r#"{"device":" "}"#, r#"{"origin":12}"#] {
        fs::write(&origin, bad).unwrap();
        assert!(discover_projects(Some(&root)).is_err());
    }
    fs::write(&origin, r#"{"device":"fixture","origin":"abc"}"#).unwrap();
    fs::create_dir(root.join(".tmp")).unwrap();
    let (meta, mut projects) = discover_projects(Some(&root)).unwrap();
    assert_eq!(meta.device.as_deref(), Some("fixture"));
    assert_eq!(projects.len(), 1);
    let p = path.to_str().unwrap();
    projects[0].is_primary_worktree = false;
    assert!(check_workspace_binding(&projects, Some("项目"), p).is_ok());
    assert!(check_workspace_binding(&projects, Some("other"), p).is_err());
    assert!(check_workspace_binding(&projects, None, p).is_err());
    assert!(check_workspace_binding(&projects, Some("项目"), root.to_str().unwrap()).is_err());
    let head = path.join(".git/HEAD");
    for bad in [
        "123456中",
        "ref: refs/heads/",
        "ref: refs/heads/a\nb",
        "1234567",
        "not-a-hash",
    ] {
        fs::write(&head, bad).unwrap();
        assert!(read_git_head_branch(&path).is_none());
    }
    fs::write(&head, "a".repeat(4097)).unwrap();
    assert!(read_git_head_branch(&path).is_none());
    fs::write(&head, "b".repeat(40)).unwrap();
    assert_eq!(read_git_head_branch(&path).as_deref(), Some("bbbbbbb"));
    fs::remove_dir_all(&root).unwrap();
    assert!(check_workspace_binding(&projects, Some("项目"), p).is_err());
}

#[test]
fn sources_do_not_publish_embedded_credentials() {
    for source in [
        "http://build-host/repos/AppA.git",
        "https://user:secret@example.invalid/repo",
        "https://secret@example.invalid/repo",
        "ssh://user:secret@host/repo",
        "https://host/project?token=secret",
        "file:///tmp/x",
    ] {
        let error = orch_drivers::validate_lan_git_source(source).unwrap_err();
        assert!(!format!("{error:#}").contains("secret"));
    }
    assert!(orch_drivers::validate_lan_git_source("ssh://git@build-host/repos/AppA.git").is_ok());
}

#[test]
fn localhost_reachability_does_not_require_a_numeric_hostname() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    assert!(probe_local_tcp(
        &format!(
            "http://localhost:{}/api/",
            listener.local_addr().unwrap().port()
        ),
        "MISSING_ORCH_FIXTURE_ENDPOINT"
    )
    .unwrap());
}
