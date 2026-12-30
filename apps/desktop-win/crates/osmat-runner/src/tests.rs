// Author: Tanner
// Osmat Native Runner Core — Unit Tests

use super::*;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::thread;

#[test]
fn prefers_osmat_runner_and_migrates_legacy_config_losslessly() {
    let base = env::temp_dir().join(format!("osmat-runner-crate-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let exe_dir = base.join("app");
    let runner_dir = exe_dir.join("runner");
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    fs::create_dir_all(&runner_dir).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();

    let legacy_bin = legacy_dir.join("agenthub-runner.exe");
    fs::write(&legacy_bin, b"legacy").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in(Some(&exe_dir), &osmat_dir, &legacy_dir).as_deref(),
        Some(legacy_bin.as_path())
    );

    let osmat_bin = runner_dir.join("osmat-runner.exe");
    fs::write(&osmat_bin, b"osmat").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in(Some(&exe_dir), &osmat_dir, &legacy_dir).as_deref(),
        Some(osmat_bin.as_path())
    );

    let (legacy_id, legacy_id_json) =
        crate::identity_validation::make_test_runner_identity_json([0x10; 32]);
    fs::write(legacy_dir.join("identity.json"), &legacy_id_json).unwrap();
    fs::write(
        legacy_dir.join("device.json"),
        r#"{"device_name":"Tanner-PC"}"#,
    )
    .unwrap();
    fs::write(
        legacy_dir.join("binding.json"),
        r#"{"gateway":"https://hub.example.test","preferred_gateways":["https://tailnet.example.test:3443"]}"#,
    )
    .unwrap();
    fs::write(legacy_dir.join("local-web.token"), "tok-abc\n").unwrap();
    fs::write(legacy_dir.join("agenthub.db"), b"sqlite-stub").unwrap();

    let before = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(before.config_source, "agenthub-legacy");
    assert!(before.legacy_migration_available);
    assert!(!before.unified_home_active);
    assert_eq!(
        before.preferred_gateways,
        vec!["https://tailnet.example.test:3443"]
    );

    let report = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    assert!(report.migrated.contains(&"identity.json".to_string()));
    assert!(report.migrated.contains(&"device.json".to_string()));
    assert!(report.migrated.contains(&"binding.json".to_string()));
    assert!(report.migrated.contains(&"local-web.token".to_string()));
    assert!(report.migrated.contains(&"agenthub.db".to_string()));
    assert!(report.skipped.is_empty());
    assert!(report.errors.is_empty());

    let after = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(after.config_source, "osmat-home");
    assert!(!after.legacy_migration_available);
    assert!(after.unified_home_active);
    assert_eq!(after.device_id.as_deref(), Some(legacy_id.as_str()));
    assert_eq!(
        after.bound_gateway.as_deref(),
        Some("https://hub.example.test")
    );

    // Transitional upstream runner updates ~/.agenthub/device.json with a newer mtime:
    let legacy_dev = legacy_dir.join("device.json");
    let newer_time = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    fs::write(&legacy_dev, r#"{"device_name":"Tanner-PC-Renamed"}"#).unwrap();
    fs::File::options()
        .write(true)
        .open(&legacy_dev)
        .unwrap()
        .set_modified(newer_time)
        .unwrap();

    let drifted = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(drifted.device_name.as_deref(), Some("Tanner-PC-Renamed"));
    assert!(drifted.legacy_migration_available);

    let refreshed_report = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert_eq!(refreshed_report.migrated, vec!["device.json".to_string()]);
    assert_eq!(refreshed_report.skipped.len(), 2);
    assert!(refreshed_report.errors.is_empty());

    let synced = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(synced.device_name.as_deref(), Some("Tanner-PC-Renamed"));
    assert!(!synced.legacy_migration_available);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn builds_unified_launch_spec_and_probes_live_status_and_legacy_startup() {
    let base = env::temp_dir().join(format!("osmat-runner-spec-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join(".Osmat").join("runner");
    let clean_ws = base.join("Agent-Nexus");
    let tmp_ws = base.join(".tmpFakeWorkspace");
    let startup_dir = base.join("Startup");
    let backup_dir = osmat_dir.join("legacy-startup-backup");
    fs::create_dir_all(&osmat_dir).unwrap();
    fs::create_dir_all(&clean_ws).unwrap();
    fs::create_dir_all(&tmp_ws).unwrap();
    fs::create_dir_all(&startup_dir).unwrap();
    let (_, unified_id_json) =
        crate::identity_validation::make_test_runner_identity_json([0x11; 32]);
    fs::write(osmat_dir.join("identity.json"), &unified_id_json).unwrap();
    fs::write(
        startup_dir.join("AgentHub Runner.vbs"),
        r#"sh.Run """C:\Users\tanner\Desktop\agenthub-runner.exe"" web --port 4200", 0, False"#,
    )
    .unwrap();

    let bin = osmat_dir.join("osmat-runner.exe");
    let real_ws = env::current_dir()
        .ok()
        .filter(|p| !is_ephemeral_workspace_path(p))
        .unwrap_or_else(default_user_home_dir);
    assert!(!is_ephemeral_workspace_path(&real_ws));
    assert!(is_ephemeral_workspace_path(&tmp_ws));
    assert!(is_ephemeral_workspace_path(Path::new(
        "C:\\Users\\tanner\\AppData\\Local\\Temp\\foo"
    )));
    let spec = build_unified_runner_launch_spec(
        &bin,
        &osmat_dir,
        4200,
        &[tmp_ws.clone(), real_ws.clone()],
    );
    assert_eq!(spec.args[0], "--identity");
    assert!(spec.args[1].ends_with("identity.json"));
    assert_eq!(spec.args[2], "web");
    assert!(spec.args.iter().any(|a| a == "--db"));
    assert!(spec.args.iter().any(|a| a.ends_with("agenthub.db")));
    assert!(spec.env_identity.is_some());
    assert_eq!(spec.workspaces, vec![real_ws]);

    assert_eq!(
        classify_runner_executable(Path::new("C:\\Osmat\\runner\\osmat-runner.exe")),
        "osmat-runner"
    );
    assert_eq!(
        classify_runner_executable(Path::new("C:\\Users\\tanner\\Desktop\\agenthub-runner.exe")),
        "legacy-agenthub-runner"
    );
    assert_eq!(
        classify_runner_executable(Path::new("C:\\Osmat\\osmat-runner-native.exe")),
        "diagnostic-cli"
    );

    let found_startup = scan_legacy_autostart_entries_in(Some(&startup_dir));
    assert_eq!(found_startup.len(), 1);
    let moved = backup_and_disable_legacy_startup_files(&startup_dir, &backup_dir).unwrap();
    assert_eq!(moved.len(), 1);
    assert!(scan_legacy_autostart_entries_in(Some(&startup_dir)).is_empty());
    assert!(backup_dir.join("AgentHub Runner.vbs").is_file());

    // Real ephemeral loopback server test for /api/status Bearer parsing
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 512];
            let n = stream.read(&mut req).unwrap_or(0);
            let req_str = String::from_utf8_lossy(&req[..n]);
            assert!(req_str.contains("Authorization: Bearer secret-tok-42"));
            let body = r#"{"type":"status","result":{"host_generation":"gen-9","remote_connected":true,"remote_enabled":true,"remote_endpoint":"wss://tailnet.example:3443/v3/remote/ws","remote_transport":"tailnet","workspaces":["D:\\DemoSpace"]}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let probe = probe_runner_http_api_status(port, Some("secret-tok-42"), 500);
    let _ = srv.join();
    assert!(probe.reachable);
    assert_eq!(probe.remote_connected, Some(true));
    assert_eq!(probe.remote_transport.as_deref(), Some("tailnet"));
    assert_eq!(probe.host_generation.as_deref(), Some("gen-9"));
    assert_eq!(probe.advertised_workspaces, vec!["D:\\DemoSpace"]);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn discovers_local_provider_roots_and_collects_real_native_telemetry() {
    let base = env::temp_dir().join(format!("osmat-runner-disc-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_home = base.join(".Osmat");
    let claude_projects = base.join(".claude").join("projects");
    fs::create_dir_all(&osmat_home).unwrap();
    fs::create_dir_all(&claude_projects).unwrap();
    fs::write(osmat_home.join("product-store.sqlite"), b"sqlite").unwrap();
    fs::write(claude_projects.join("demo.jsonl"), b"{}\n").unwrap();

    let report = discover_local_agent_providers(&base, &osmat_home);
    assert!(report.ok);
    assert!(report.total_recent_artifacts >= 2);
    assert!(report
        .providers
        .iter()
        .any(|p| p.provider == "osmat" && p.available));
    assert!(report
        .providers
        .iter()
        .any(|p| p.provider == "claude" && p.available));

    let snap = collect_system_snapshot();
    assert!(snap.ok);
    assert!(!snap.hostname.is_empty());
    assert!(snap.memory.total_bytes.is_some_and(|v| v > 0));

    let rc = collect_remote_control_status();
    assert!(rc.ok);
    assert!(!rc.hostname.is_empty());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn resolves_local_hub_runtime_endpoint_and_validates_loopback_and_tokens() {
    let base = env::temp_dir().join(format!("osmat-hub-resolve-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let data_dir = base.join("data");
    let osmat_home = base.join("home");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&osmat_home).unwrap();

    // Missing runtime files with no explicit OSMAT_DATA_DIR fall back to 127.0.0.1:4390.
    let fallback = discovery::resolve_local_hub_endpoint_with(None, None, None, None, &osmat_home)
        .expect("default home should fall back to 4390");
    assert_eq!(
        fallback.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4390))
    );
    assert_eq!(fallback.host_header, "127.0.0.1:4390");
    assert_eq!(fallback.token, None);

    // Runtime file in osmat_home is discovered when OSMAT_DATA_DIR is not set.
    let live_pid = std::process::id();
    fs::write(
        osmat_home.join("local-hub-runtime.json"),
        format!(r#"{{"url":"http://127.0.0.1:4411/","pid":{live_pid},"token":"home-tok"}}"#),
    )
    .unwrap();
    let from_home = discovery::resolve_local_hub_endpoint_with(None, None, None, None, &osmat_home)
        .expect("home runtime file should resolve");
    assert_eq!(
        from_home.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4411))
    );
    assert_eq!(from_home.token.as_deref(), Some("home-tok"));

    // Explicit OSMAT_DATA_DIR with no runtime file must NOT fall back to osmat_home or 4390.
    let isolated_missing =
        discovery::resolve_local_hub_endpoint_with(None, None, None, Some(&data_dir), &osmat_home);
    assert_eq!(isolated_missing, None);

    // OSMAT_DATA_DIR is read when present, and IPv6 loopback [::1] is allowed.
    fs::write(
        data_dir.join("local-hub-runtime.json"),
        format!(r#"{{"url":"http://[::1]:4422","pid":{live_pid},"token":"data-tok"}}"#),
    )
    .unwrap();
    let from_data =
        discovery::resolve_local_hub_endpoint_with(None, None, None, Some(&data_dir), &osmat_home)
            .expect("data dir runtime file should resolve");
    assert_eq!(
        from_data.addr,
        std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, 4422))
    );
    assert_eq!(from_data.host_header, "[::1]:4422");
    assert_eq!(from_data.token.as_deref(), Some("data-tok"));

    // Explicit OSMAT_LOCAL_HUB_URL pointing to a different port/origin must NOT carry file_token.
    let cross_port = discovery::resolve_local_hub_endpoint_with(
        Some("http://127.0.0.1:4599"),
        None,
        None,
        None,
        &osmat_home,
    )
    .expect("explicit loopback URL should resolve");
    assert_eq!(
        cross_port.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4599))
    );
    assert_eq!(cross_port.token, None);

    let cross_host = discovery::resolve_local_hub_endpoint_with(
        Some("http://localhost:4411"),
        None,
        None,
        None,
        &osmat_home,
    )
    .expect("explicit localhost URL should resolve");
    assert_eq!(cross_host.host_header, "localhost:4411");
    assert_eq!(cross_host.token, None);

    // Same-origin OSMAT_LOCAL_HUB_URL reuses matching runtime file token.
    let same_origin = discovery::resolve_local_hub_endpoint_with(
        Some("http://127.0.0.1:4411"),
        None,
        None,
        None,
        &osmat_home,
    )
    .expect("same-origin URL should resolve");
    assert_eq!(
        same_origin.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4411))
    );
    assert_eq!(same_origin.token.as_deref(), Some("home-tok"));

    // Env overrides URL/token; OSMAT_LOCAL_HUB_TOKEN beats OSMAT_API_TOKEN.
    let from_env = discovery::resolve_local_hub_endpoint_with(
        Some("http://localhost:4433/"),
        Some("env-hub-tok"),
        Some("env-api-tok"),
        Some(&data_dir),
        &osmat_home,
    )
    .expect("env URL + token should resolve");
    assert_eq!(
        from_env.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4433))
    );
    assert_eq!(from_env.host_header, "localhost:4433");
    assert_eq!(from_env.token.as_deref(), Some("env-hub-tok"));

    // Non-loopback URLs and CR/LF tokens are rejected safely; explicit OSMAT_DATA_DIR stays isolated.
    fs::write(
        data_dir.join("local-hub-runtime.json"),
        format!(r#"{{"url":"http://192.168.1.50:4390","pid":{live_pid},"token":"leaked-tok"}}"#),
    )
    .unwrap();
    let rejected_isolated = discovery::resolve_local_hub_endpoint_with(
        Some("http://example.com:4390"),
        Some("bad\r\nX-Injected: 1"),
        Some("api-tok-ok"),
        Some(&data_dir),
        &osmat_home,
    );
    assert_eq!(rejected_isolated, None);

    let rejected_home = discovery::resolve_local_hub_endpoint_with(
        Some("http://example.com:4390"),
        Some("bad\r\nX-Injected: 1"),
        Some("api-tok-ok"),
        None,
        &osmat_home,
    )
    .expect("home runtime file should resolve when env URL is non-loopback");
    assert_eq!(
        rejected_home.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4411))
    );
    assert_eq!(rejected_home.token.as_deref(), Some("api-tok-ok"));

    // Malformed runtime file falls back cleanly without panicking.
    fs::write(osmat_home.join("local-hub-runtime.json"), "{not-json").unwrap();
    let malformed = discovery::resolve_local_hub_endpoint_with(None, None, None, None, &osmat_home)
        .expect("malformed default home file should fall back to 4390");
    assert_eq!(
        malformed.addr,
        std::net::SocketAddr::from(([127, 0, 0, 1], 4390))
    );
    assert_eq!(malformed.token, None);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn rejects_corrupt_legacy_json_preserves_valid_identity_and_honors_osmat_runner_dir() {
    struct EnvGuard {
        key: &'static str,
        prev: Option<std::ffi::OsString>,
    }
    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => env::set_var(self.key, v),
                None => env::remove_var(self.key),
            }
        }
    }

    let base = env::temp_dir().join(format!("osmat-runner-atomic-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join("custom-state");
    let legacy_dir = base.join(".agenthub");
    fs::create_dir_all(&osmat_dir).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();

    let _env_guard = EnvGuard {
        key: "OSMAT_RUNNER_DIR",
        prev: env::var_os("OSMAT_RUNNER_DIR"),
    };
    env::set_var("OSMAT_RUNNER_DIR", &osmat_dir);
    assert_eq!(osmat_runner_home_dir(), osmat_dir);

    // Seed a valid canonical Osmat identity and device config
    let (canonical_id, canonical_id_json) =
        crate::identity_validation::make_test_runner_identity_json([0x12; 32]);
    let (_, other_id_json) = crate::identity_validation::make_test_runner_identity_json([0x13; 32]);
    fs::write(osmat_dir.join("identity.json"), &canonical_id_json).unwrap();
    fs::write(
        osmat_dir.join("device.json"),
        r#"{"device_name":"Canonical-PC"}"#,
    )
    .unwrap();
    fs::write(osmat_dir.join("local-web.token"), "valid-tok\n").unwrap();

    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(10);
    let write_newer = |path: &Path, content: &str| {
        fs::write(path, content).unwrap();
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(future)
            .unwrap();
    };

    // Newer truncated/corrupt legacy identity + device + empty token must be rejected
    write_newer(&legacy_dir.join("identity.json"), r#"{"device_id":"#);
    write_newer(&legacy_dir.join("device.json"), "[]");
    write_newer(&legacy_dir.join("local-web.token"), "   \n");

    let meta_corrupt = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(
        meta_corrupt.device_id.as_deref(),
        Some(canonical_id.as_str())
    );
    assert_eq!(meta_corrupt.device_name.as_deref(), Some("Canonical-PC"));
    assert!(!meta_corrupt.legacy_migration_available);
    assert!(meta_corrupt.unified_home_active);

    let report = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, false);
    assert!(report.migrated.is_empty());
    assert!(report.skipped.contains(&"identity.json".to_string()));
    assert!(report.skipped.contains(&"device.json".to_string()));
    assert!(report.errors.is_empty());
    assert_eq!(
        fs::read_to_string(osmat_dir.join("identity.json")).unwrap(),
        canonical_id_json
    );
    assert_eq!(
        fs::read_to_string(osmat_dir.join("local-web.token")).unwrap(),
        "valid-tok\n"
    );

    // Newer valid legacy identity with a DIFFERENT device_id must STILL never overwrite canonical identity.json
    write_newer(&legacy_dir.join("identity.json"), &other_id_json);
    let meta_conflict = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(
        meta_conflict.device_id.as_deref(),
        Some(canonical_id.as_str())
    );
    assert!(!meta_conflict.legacy_migration_available);

    let conflict_report = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(conflict_report.migrated.is_empty());
    assert!(conflict_report
        .skipped
        .contains(&"identity.json".to_string()));
    assert!(conflict_report.errors.is_empty());
    assert_eq!(
        fs::read_to_string(osmat_dir.join("identity.json")).unwrap(),
        canonical_id_json
    );

    // Same-device newer valid legacy device.json still refreshes atomically without leaving temp files
    write_newer(&legacy_dir.join("identity.json"), &canonical_id_json);
    write_newer(
        &legacy_dir.join("device.json"),
        r#"{"device_name":"Updated-PC"}"#,
    );
    let dev_report = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert_eq!(dev_report.migrated, vec!["device.json".to_string()]);
    assert!(dev_report.errors.is_empty());
    assert_eq!(
        fs::read_to_string(osmat_dir.join("device.json")).unwrap(),
        r#"{"device_name":"Updated-PC"}"#
    );
    let leftover_tmp = fs::read_dir(&osmat_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().contains(".tmp."));
    assert!(!leftover_tmp);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn legacy_startup_stays_intact_on_failed_start_and_surfaces_backup_errors() {
    let base = env::temp_dir().join(format!("osmat-runner-takeover-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let startup_dir = base.join("Startup");
    let backup_dir = base.join("legacy-startup-backup");
    fs::create_dir_all(&startup_dir).unwrap();
    let launcher = startup_dir.join("AgentHub Runner.vbs");
    fs::write(
        &launcher,
        r#"sh.Run "agenthub-runner.exe web --port 4200", 0, False"#,
    )
    .unwrap();

    // Failed start must leave 100% of legacy Startup files intact.
    let skipped =
        disable_legacy_startup_after_start(false, true, Some(&startup_dir), &backup_dir).unwrap();
    assert!(skipped.is_empty());
    assert!(launcher.is_file());
    assert!(!backup_dir.exists());

    // Successful start with disable_legacy_autostart=false also leaves files intact.
    let opt_out =
        disable_legacy_startup_after_start(true, false, Some(&startup_dir), &backup_dir).unwrap();
    assert!(opt_out.is_empty());
    assert!(launcher.is_file());

    // Backup error (backup_dir collides with a regular file) must surface Err and preserve launcher.
    let blocked_backup = base.join("blocked-backup-file");
    fs::write(&blocked_backup, b"not-a-directory").unwrap();
    let err = disable_legacy_startup_after_start(true, true, Some(&startup_dir), &blocked_backup)
        .expect_err("backup failure must propagate as Err");
    assert!(err.contains("Failed to create startup backup dir"));
    assert!(launcher.is_file());

    // Successful start with valid backup_dir disables and backs up launcher.
    let moved =
        disable_legacy_startup_after_start(true, true, Some(&startup_dir), &backup_dir).unwrap();
    assert_eq!(moved.len(), 1);
    assert!(!launcher.exists());
    assert!(backup_dir.join("AgentHub Runner.vbs").is_file());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn redacts_diagnostic_endpoints_across_meta_and_live_probe_and_serializes_null_cores() {
    let base = env::temp_dir().join(format!("osmat-runner-redact-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    fs::create_dir_all(&osmat_dir).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();

    fs::write(
        osmat_dir.join("binding.json"),
        concat!(
            r#"{"gateway":"https://user:p@ss@hub.example.test:8443/v1?token=secret#frag","#,
            r#""preferred_gateways":["#,
            r#""wss://tok@tailnet.example.test:3443/ws?auth=1#h","#,
            r#""wss://[::1]:8443/ws","#,
            r#""https://bad.example.test\r\n/api","#,
            r#""https://zero.example.test:0/api""#,
            r#"]}"#
        ),
    )
    .unwrap();

    let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(
        meta.bound_gateway.as_deref(),
        Some("https://hub.example.test:8443/v1")
    );
    assert_eq!(
        meta.preferred_gateways,
        vec![
            "wss://tailnet.example.test:3443/ws".to_string(),
            "wss://[::1]:8443/ws".to_string(),
        ]
    );

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 512];
            let _ = stream.read(&mut req);
            let body = r#"{"type":"status","result":{"remote_connected":true,"remote_endpoint":"wss://user:secret@relay.selfhosted.test:8443/ws?tok=abc#frag"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let probe = probe_runner_http_api_status(port, None, 500);
    let _ = srv.join();
    assert!(probe.reachable);
    assert_eq!(
        probe.remote_endpoint.as_deref(),
        Some("wss://relay.selfhosted.test:8443/ws")
    );

    let cpu = osmat_win_driver::system_telemetry::DeviceCpuTelemetry {
        model: "Unknown CPU".to_string(),
        logical_cores: None,
        usage_pct: None,
    };
    let cpu_json: serde_json::Value = serde_json::to_value(&cpu).unwrap();
    assert!(cpu_json.get("logicalCores").is_some_and(|v| v.is_null()));

    let _ = fs::remove_dir_all(&base);
}
