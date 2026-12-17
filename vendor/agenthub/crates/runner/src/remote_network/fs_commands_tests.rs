use super::*;

#[test]
fn list_and_mkdir_work_and_hide_dotfiles_by_default() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("alpha")).unwrap();
    std::fs::create_dir(dir.path().join("Beta")).unwrap();
    std::fs::create_dir(dir.path().join(".hidden")).unwrap();
    std::fs::write(dir.path().join("file.txt"), b"x").unwrap();

    let resp = list_directories_response("req-1", Some(&dir.path().to_string_lossy()), None);
    assert_eq!(resp["ok"], true);
    let names: Vec<&str> = resp["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert_eq!(names, vec!["alpha", "Beta"]);

    let hidden = list_directories_response("req-2", Some(&dir.path().to_string_lossy()), Some("."));
    let hidden_names: Vec<&str> = hidden["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert_eq!(hidden_names, vec![".hidden"]);

    let mk = mkdir_response(
        "req-3",
        Some(&dir.path().to_string_lossy()),
        Some("new-project"),
    );
    assert_eq!(mk["ok"], true);
    assert!(dir.path().join("new-project").is_dir());

    let dup = mkdir_response(
        "req-3b",
        Some(&dir.path().to_string_lossy()),
        Some("new-project"),
    );
    assert_eq!(dup["ok"], false);
    assert_eq!(dup["error"], "folder_already_exists");
}

#[test]
fn rejects_unc_tilde_escape_relative_reserved_and_forbidden_dirs() {
    for bad in [
        "../escape",
        r"\\attacker\share",
        "//attacker/share",
        r"\\.\pipe\test",
        "~/../secret",
        "~/C:/Windows",
        "~//attacker/share",
        "relative/path",
        "C:relative",
        "bad\x07path",
    ] {
        let res = list_directories_response("req-bad", Some(bad), None);
        assert_eq!(res["ok"], false, "expected failure for {bad}");
        assert_eq!(res["error"], "invalid_fs_path", "bad error for {bad}");
    }

    for bad_name in ["CON", "nul", "com1.txt", "trail.", "a/b", "x\x01y", ".."] {
        assert!(
            validate_folder_name(bad_name).is_err(),
            "expected invalid folder name: {bad_name}"
        );
    }

    let tmp = tempfile::tempdir().unwrap();
    let ssh = tmp.path().join(".ssh");
    std::fs::create_dir(&ssh).unwrap();
    assert!(is_forbidden_workspace_dir(
        &dunce::canonicalize(&ssh).unwrap()
    ));
    assert!(!is_forbidden_workspace_dir(
        &dunce::canonicalize(tmp.path()).unwrap()
    ));
}

#[test]
fn hides_sensitive_dot_dirs_symlinks_to_forbidden_targets_and_blocks_mkdir_or_authorize() {
    let dir = tempfile::tempdir().unwrap();
    for name in [
        ".hidden",
        ".github",
        ".ssh",
        ".gnupg",
        ".aws",
        ".kube",
        ".azure",
        ".agenthub",
        ".docker",
    ] {
        std::fs::create_dir(dir.path().join(name)).unwrap();
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc", dir.path().join("link-etc")).unwrap();
        std::os::unix::fs::symlink(dir.path().join(".ssh"), dir.path().join("link-ssh")).unwrap();
        std::os::unix::fs::symlink(dir.path().join(".github"), dir.path().join(".link-github"))
            .unwrap();
    }

    let listed_dot =
        list_directories_response("req-dot", Some(&dir.path().to_string_lossy()), Some("."));
    assert_eq!(listed_dot["ok"], true);
    let dot_names: Vec<&str> = listed_dot["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert!(dot_names.contains(&".hidden"));
    assert!(dot_names.contains(&".github"));
    #[cfg(unix)]
    assert!(dot_names.contains(&".link-github"));
    for sensitive in [
        ".ssh",
        ".gnupg",
        ".aws",
        ".kube",
        ".azure",
        ".agenthub",
        ".docker",
    ] {
        assert!(
            !dot_names.contains(&sensitive),
            "prefix '.' must never leak {sensitive}"
        );
    }

    let listed_all =
        list_directories_response("req-all", Some(&dir.path().to_string_lossy()), None);
    let all_names: Vec<&str> = listed_all["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert!(!all_names.contains(&"link-etc"));
    assert!(!all_names.contains(&"link-ssh"));

    let ssh_path = dir.path().join(".ssh");
    let ssh_list = list_directories_response("req-ssh", Some(&ssh_path.to_string_lossy()), None);
    assert_eq!(ssh_list["ok"], false);
    assert_eq!(ssh_list["error"], "workspace_path_forbidden");

    let mk_in_ssh = mkdir_response("mk-1", Some(&ssh_path.to_string_lossy()), Some("sub"));
    assert_eq!(mk_in_ssh["ok"], false);
    assert_eq!(mk_in_ssh["error"], "workspace_path_forbidden");

    let sub = dir.path().join("clean");
    std::fs::create_dir(&sub).unwrap();
    for forbidden_child in [".ssh", ".agenthub", ".aws"] {
        let mk_bad = mkdir_response(
            "mk-bad",
            Some(&sub.to_string_lossy()),
            Some(forbidden_child),
        );
        assert_eq!(mk_bad["ok"], false);
        assert_eq!(mk_bad["error"], "workspace_path_forbidden");
        assert!(!sub.join(forbidden_child).exists());
    }

    struct DummyTransport;
    impl NativeTransport for DummyTransport {
        fn request(
            &mut self,
            _: &str,
            _: Value,
        ) -> std::result::Result<Value, crate::remote_host::NativeError> {
            Ok(json!({}))
        }
        fn respond(
            &mut self,
            _: Value,
            _: Value,
        ) -> std::result::Result<(), crate::remote_host::NativeError> {
            Ok(())
        }
        fn drain(&mut self) -> std::result::Result<Vec<Value>, crate::remote_host::NativeError> {
            Ok(vec![])
        }
    }
    let init_err = NativeSessionHost::new(DummyTransport, vec![ssh_path.clone()])
        .err()
        .expect("NativeSessionHost::new must reject .ssh");
    assert_eq!(init_err.code, "workspace_path_forbidden");

    let mut host = NativeSessionHost::new(DummyTransport, vec![sub]).unwrap();
    let auth_err = host
        .authorize_workspace(ssh_path)
        .expect_err("authorize_workspace must reject .ssh");
    assert_eq!(auth_err.code, "workspace_path_forbidden");
}

#[test]
fn allows_browsing_filesystem_root_while_blocking_mkdir_and_select() {
    #[cfg(windows)]
    let (bare_root, slash_root, hidden_sys) = ("C:", "C:/", "Windows");
    #[cfg(not(windows))]
    let (bare_root, slash_root, hidden_sys) = ("/", "/", "etc");

    let listed_bare = list_directories_response("req-root-bare", Some(bare_root), None);
    assert_eq!(listed_bare["ok"], true, "bare root failed: {listed_bare}");
    let listed = list_directories_response("req-root", Some(slash_root), None);
    assert_eq!(listed["ok"], true, "slash root failed: {listed}");
    let names: Vec<String> = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str().map(str::to_ascii_lowercase))
        .collect();
    assert!(
        !names.contains(&hidden_sys.to_ascii_lowercase()),
        "system dir {hidden_sys} must remain hidden under root"
    );

    let mk = mkdir_response("req-mk-root", Some(slash_root), Some("should-not-create"));
    assert_eq!(mk["ok"], false);
    assert_eq!(mk["error"], "workspace_path_forbidden");

    let sel = execute_fs_work_item(
        1,
        &RemoteFsCommand {
            request_id: "req-sel-root".to_string(),
            action: "select".to_string(),
            path: Some(slash_root.to_string()),
            prefix: None,
            name: None,
        },
    );
    assert!(sel.authorize_path.is_none());
    let frame = sel.frame.expect("select on root must return error frame");
    assert_eq!(frame["ok"], false);
    assert_eq!(frame["error"], "workspace_path_forbidden");
}
