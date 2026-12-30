use super::*;

#[test]
fn parses_dotted_versions_from_provider_banner() {
    assert_eq!(
        AgentCliVersion::parse("2.1.281 (Claude Code)"),
        Some(AgentCliVersion::new(2, 1, 281))
    );
    assert_eq!(
        AgentCliVersion::parse("codex-cli 0.52.0"),
        Some(AgentCliVersion::new(0, 52, 0))
    );
    assert_eq!(
        AgentCliVersion::parse("1.2"),
        Some(AgentCliVersion::new(1, 2, 0))
    );
    assert_eq!(
        AgentCliVersion::parse("v3.4.5"),
        Some(AgentCliVersion::new(3, 4, 5))
    );
}

#[test]
fn rejects_unversioned_banner() {
    assert_eq!(AgentCliVersion::parse("Claude Code"), None);
    assert_eq!(AgentCliVersion::parse(""), None);
}

#[test]
fn newer_version_outranks_older_regardless_of_origin() {
    let older = BinaryCandidate::new(
        PathBuf::from("/a/claude"),
        Some(AgentCliVersion::new(2, 1, 196)),
        CandidateOrigin::UserInstall,
    );
    let newer = BinaryCandidate::new(
        PathBuf::from("/b/claude"),
        Some(AgentCliVersion::new(2, 1, 281)),
        CandidateOrigin::ManagedInstall,
    );
    assert!(newer.rank() > older.rank());
}

#[test]
fn known_version_outranks_unknown() {
    let known = BinaryCandidate::new(
        PathBuf::from("/a/claude"),
        Some(AgentCliVersion::new(1, 0, 0)),
        CandidateOrigin::PathLookup,
    );
    let unknown = BinaryCandidate::new(
        PathBuf::from("/b/claude"),
        None,
        CandidateOrigin::UserInstall,
    );
    assert!(known.rank() > unknown.rank());
}

#[test]
fn managed_claude_discovers_flat_and_build_hash_layouts() {
    let root = tempfile::tempdir().unwrap();
    let flat = root.path().join("claude-code/2.1.200/claude.exe");
    let nested = root
        .path()
        .join("claude-code/2.1.334/1e0f0968ccce/claude.exe");
    let unrelated = root
        .path()
        .join("claude-code/2.1.400/node_modules/claude.exe");
    for binary in [&flat, &nested, &unrelated] {
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(binary, "").unwrap();
    }

    let candidates = managed_claude_binaries_in(&[root.path().to_owned()]);
    let mut paths: Vec<_> = candidates
        .into_iter()
        .map(|candidate| candidate.path)
        .collect();
    paths.sort();
    assert_eq!(paths, [flat, nested]);
}

#[test]
fn managed_claude_discovers_fixed_ab_slots_and_windows_roaming_nest_roots() {
    let root = tempfile::tempdir().unwrap();
    let slot_a = root.path().join("claude-code-fixed/a/claude.exe");
    let slot_b = root.path().join("claude-code-fixed/b/claude");
    for binary in [&slot_a, &slot_b] {
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(binary, "").unwrap();
    }
    let mut found: Vec<_> = managed_claude_binaries_in(&[root.path().to_owned()])
        .into_iter()
        .map(|c| c.path)
        .collect();
    found.sort();
    assert_eq!(found, [slot_a, slot_b]);

    let local = root.path().join("Local");
    let roaming = root.path().join("Roaming");
    fs::create_dir_all(local.join("Packages/Claude_abc/LocalCache/Roaming")).unwrap();
    let win_roots = windows_managed_claude_roots_in(Some(&local), Some(&roaming));
    assert!(win_roots.contains(&roaming.join("Claude")));
    assert!(win_roots.contains(&roaming.join("Claude Nest")));
    assert!(win_roots.contains(&local.join("Claude Nest")));
    assert!(win_roots.iter().any(|p| {
        p.ends_with(
            PathBuf::from("LocalCache")
                .join("Roaming")
                .join("Claude Nest"),
        )
    }));
}

#[test]
fn user_claude_discovers_native_versions_and_windows_npm_shim() {
    let home = tempfile::tempdir().unwrap();
    let local_bin = home.path().join(".local/bin/claude");
    let native_direct = home.path().join(".local/share/claude/versions/2.1.334.exe");
    let native_nested = home
        .path()
        .join(".local/share/claude/versions/2.1.300/claude.exe");
    let non_version_file = home.path().join(".local/share/claude/versions/README.txt");
    let roaming = home.path().join("AppData/Roaming");
    let local = home.path().join("AppData/Local");
    let npm_shim = roaming.join("npm/claude.cmd");
    let npm_posix_shim = roaming.join("npm/claude");
    let local_prog = local.join("Programs/claude-code/claude.exe");
    for file in [
        &local_bin,
        &native_direct,
        &native_nested,
        &non_version_file,
        &npm_shim,
        &npm_posix_shim,
        &local_prog,
    ] {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "").unwrap();
    }

    let mut found: Vec<_> = user_claude_binaries_in(home.path(), Some(&roaming), Some(&local))
        .into_iter()
        .map(|c| c.path)
        .collect();
    found.sort();
    let mut expected = vec![
        local_bin,
        native_direct,
        native_nested,
        npm_shim,
        local_prog,
    ];
    expected.sort();
    assert_eq!(found, expected);
}

#[test]
fn environment_override_is_used_exclusively() {
    let mut set = CandidateSet::new();
    set.push_override(PathBuf::from("/pinned/claude"));
    set.push(
        PathBuf::from("/other/claude"),
        CandidateOrigin::ManagedInstall,
    );
    let ranked = set.into_ranked(Duration::from_millis(1));
    assert_eq!(
        ranked.len(),
        1,
        "override must suppress every other candidate"
    );
    assert_eq!(ranked[0].path, PathBuf::from("/pinned/claude"));
}

#[test]
fn only_first_override_survives() {
    let mut set = CandidateSet::new();
    set.push_override(PathBuf::from("/first/claude"));
    set.push_override(PathBuf::from("/second/claude"));
    let ranked = set.into_ranked(Duration::from_millis(1));
    assert_eq!(ranked[0].path, PathBuf::from("/first/claude"));
}

#[test]
fn affinity_returns_recorded_binary_only_when_still_present_and_writes_privately() {
    let mut affinity = BinaryAffinity::new();
    affinity
        .entries
        .insert("claude:abc".to_owned(), "/usr/local/bin/claude".to_owned());
    let present = BinaryCandidate::new(
        PathBuf::from("/usr/local/bin/claude"),
        Some(AgentCliVersion::new(2, 1, 281)),
        CandidateOrigin::ManagedInstall,
    );
    let absent = BinaryCandidate::new(
        PathBuf::from("/other/claude"),
        Some(AgentCliVersion::new(2, 1, 281)),
        CandidateOrigin::ManagedInstall,
    );
    assert_eq!(
        affinity.lookup("claude:abc", std::slice::from_ref(&present)),
        Some(PathBuf::from("/usr/local/bin/claude"))
    );
    assert_eq!(affinity.lookup("claude:abc", &[absent]), None);

    let dir = tempfile::tempdir().unwrap();
    let cache_file = dir.path().join("agent-binary-affinity.json");
    affinity.persist_to(&cache_file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&cache_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    let loaded = BinaryAffinity::load_from(&cache_file);
    assert_eq!(
        loaded.lookup("claude:abc", std::slice::from_ref(&present)),
        Some(PathBuf::from("/usr/local/bin/claude"))
    );
}

#[test]
fn unreadable_session_failure_is_matched_narrowly() {
    assert!(is_unreadable_session_failure(
        "claude",
        r#"{"errors":["No conversation found with session ID: abc"]}"#
    ));
    assert!(!is_unreadable_session_failure("claude", "network timeout"));
    assert!(!is_unreadable_session_failure("claude", ""));
}

#[test]
fn duplicate_paths_collapse_to_one_candidate() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("claude");
    let set = rank_candidates(
        vec![
            BinaryCandidate::new(path.clone(), None, CandidateOrigin::PathLookup),
            BinaryCandidate::new(path, None, CandidateOrigin::UserInstall),
        ],
        Duration::from_millis(1),
    );
    assert_eq!(
        set.len(),
        1,
        "the same executable is one candidate, not two"
    );
}

#[test]
fn relative_candidates_are_never_canonicalized_or_ranked() {
    assert_eq!(
        normalize_key(Path::new("./claude")),
        PathBuf::from("./claude")
    );
    let ranked = rank_candidates(
        vec![
            BinaryCandidate::new(
                PathBuf::from("./claude"),
                None,
                CandidateOrigin::UserInstall,
            ),
            BinaryCandidate::new(
                PathBuf::from("sub/claude"),
                None,
                CandidateOrigin::ManagedInstall,
            ),
        ],
        Duration::from_millis(1),
    );
    assert!(ranked.is_empty());
}
