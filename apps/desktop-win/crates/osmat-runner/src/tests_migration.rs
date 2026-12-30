// Author: Tanner
// Regression tests for cross-device / unattributed legacy migration guards and
// architecture-strict Windows runner binary discovery.

use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::thread;

use crate::config::{
    discover_osmat_runner_binary_full, discover_osmat_runner_binary_in,
    discover_osmat_runner_binary_in_for_triple, has_valid_runner_identity, inspect_runner_meta,
    is_legacy_binding_migrated, load_runner_prefs_from, read_candidate_local_web_tokens,
    read_legacy_migration_marker, LEGACY_MIGRATION_MARKER_FILE,
};
use crate::discovery::resolve_local_hub_endpoint_with;
use crate::identity_validation::make_test_runner_identity_json;
use crate::lifecycle::{parse_cli_args, CliCommand};
use crate::migration::{
    clear_runner_binding, format_utc_iso8601, migrate_legacy_config_between,
    migrate_legacy_runtime_state_between,
};
use crate::process_probe::probe_runner_http_api_status;

#[test]
fn guards_cross_device_and_unattributed_legacy_migration() {
    let base = env::temp_dir().join(format!("osmat-runner-guard-mig-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    for d in [&osmat_dir, &legacy_dir] {
        fs::create_dir_all(d).unwrap();
    }

    let (osmat_id, osmat_id_json) = make_test_runner_identity_json([0x21; 32]);
    let (legacy_id, legacy_id_json) = make_test_runner_identity_json([0x22; 32]);

    fs::write(osmat_dir.join("identity.json"), &osmat_id_json).unwrap();
    fs::write(
        osmat_dir.join("device.json"),
        r#"{"device_name":"Osmat-PC"}"#,
    )
    .unwrap();
    fs::write(
        osmat_dir.join("binding.json"),
        format!(r#"{{"device_id":"{osmat_id}","gateway":"https://osmat.test"}}"#),
    )
    .unwrap();

    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(10);
    let write_newer = |p: &Path, c: &str| {
        fs::write(p, c).unwrap();
        fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(future)
            .unwrap();
    };

    // 1. Cross-device legacy files must be ignored and skipped
    write_newer(&legacy_dir.join("identity.json"), &legacy_id_json);
    write_newer(
        &legacy_dir.join("device.json"),
        r#"{"device_name":"Legacy-PC"}"#,
    );
    write_newer(
        &legacy_dir.join("binding.json"),
        &format!(r#"{{"device_id":"{legacy_id}","gateway":"https://legacy.test"}}"#),
    );

    let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(meta.device_name.as_deref(), Some("Osmat-PC"));
    assert_eq!(meta.bound_gateway.as_deref(), Some("https://osmat.test"));
    assert!(!meta.legacy_migration_available);
    let report = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(report.migrated.is_empty());
    assert_eq!(report.skipped.len(), 3);
    assert!(report.errors.is_empty());

    // 2. Local identity present, legacy identity missing, and legacy config lacks device_id:
    // unproven legacy files must not overwrite or shadow local config, and remain preserved on disk.
    fs::remove_file(legacy_dir.join("identity.json")).unwrap();
    write_newer(
        &legacy_dir.join("device.json"),
        r#"{"device_name":"Unattributed-PC"}"#,
    );
    write_newer(
        &legacy_dir.join("binding.json"),
        r#"{"gateway":"https://unattributed.test"}"#,
    );

    let meta_unattributed = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(meta_unattributed.device_name.as_deref(), Some("Osmat-PC"));
    assert_eq!(
        meta_unattributed.bound_gateway.as_deref(),
        Some("https://osmat.test")
    );
    assert!(!meta_unattributed.legacy_migration_available);
    let report_unattr = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(report_unattr.migrated.is_empty());
    assert_eq!(
        report_unattr.skipped,
        vec!["device.json".to_string(), "binding.json".to_string()]
    );
    assert!(report_unattr.errors.is_empty());
    assert!(legacy_dir.join("device.json").is_file());
    assert!(legacy_dir.join("binding.json").is_file());
    assert_eq!(
        fs::read_to_string(osmat_dir.join("device.json")).unwrap(),
        r#"{"device_name":"Osmat-PC"}"#
    );

    // 3. Empty osmat_dir without a valid legacy identity.json must block orphan device.json/binding.json/db
    fs::write(legacy_dir.join("local-web.token"), "orphan-tok\n").unwrap();
    fs::write(legacy_dir.join("agenthub.db"), b"orphan-db").unwrap();
    let empty_osmat = base.join("empty-osmat");
    fs::create_dir_all(&empty_osmat).unwrap();
    let report_orphan = migrate_legacy_runtime_state_between(&empty_osmat, &legacy_dir, true);
    assert!(report_orphan.migrated.is_empty());
    assert_eq!(
        report_orphan.skipped,
        vec![
            "device.json".to_string(),
            "binding.json".to_string(),
            "local-web.token".to_string(),
            "agenthub.db".to_string(),
        ]
    );
    assert!(report_orphan.errors.is_empty());
    assert!(!empty_osmat.join("device.json").exists());
    assert!(!empty_osmat.join("binding.json").exists());
    assert!(!empty_osmat.join("agenthub.db").exists());

    // 4. Corrupt legacy identity.json also blocks all metadata/token/db copies into empty osmat_dir
    fs::write(
        legacy_dir.join("identity.json"),
        r#"{"version":1,"device_id":"dev_00000000000000000000000000000000","public_key":"bad","private_key":"bad","created_at":"2026-01-15T12:00:00Z"}"#,
    )
    .unwrap();
    let report_corrupt_legacy =
        migrate_legacy_runtime_state_between(&empty_osmat, &legacy_dir, true);
    assert!(report_corrupt_legacy.migrated.is_empty());
    assert!(report_corrupt_legacy
        .skipped
        .contains(&"identity.json".to_string()));
    assert!(report_corrupt_legacy
        .skipped
        .contains(&"device.json".to_string()));
    assert!(report_corrupt_legacy
        .skipped
        .contains(&"binding.json".to_string()));
    assert!(report_corrupt_legacy
        .skipped
        .contains(&"agenthub.db".to_string()));
    assert!(!empty_osmat.join("identity.json").exists());
    assert!(!empty_osmat.join("device.json").exists());
    assert!(!empty_osmat.join("binding.json").exists());
    assert!(!empty_osmat.join("agenthub.db").exists());

    // 5. Normal first-time migration with a valid legacy identity.json migrates identity first, then metadata + runtime state
    fs::write(legacy_dir.join("identity.json"), &legacy_id_json).unwrap();
    let report_first = migrate_legacy_runtime_state_between(&empty_osmat, &legacy_dir, true);
    assert_eq!(
        report_first.migrated,
        vec![
            "identity.json".to_string(),
            "device.json".to_string(),
            "binding.json".to_string(),
            "local-web.token".to_string(),
            "agenthub.db".to_string(),
        ]
    );
    assert!(report_first.skipped.is_empty());
    assert!(report_first.errors.is_empty());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn discovers_runner_binary_strictly_by_target_arch_and_path_priority() {
    let base = env::temp_dir().join(format!("osmat-runner-guard-bin-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    let exe_dir = base.join("exe");
    let bins_dir = exe_dir.join("binaries");
    let path_a = base.join("path-a");
    let path_b = base.join("path-b");
    for d in [
        &osmat_dir,
        &legacy_dir,
        &exe_dir,
        &bins_dir,
        &path_a,
        &path_b,
    ] {
        fs::create_dir_all(d).unwrap();
    }

    // osmat-runner.exe in osmat_runner_dir must precede legacy agenthub-runner.exe in exe_dir
    let exe_legacy = exe_dir.join("agenthub-runner.exe");
    let osmat_bin = osmat_dir.join("osmat-runner.exe");
    fs::write(&exe_legacy, b"legacy").unwrap();
    fs::write(&osmat_bin, b"osmat").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in(Some(&exe_dir), &osmat_dir, &legacy_dir).as_deref(),
        Some(osmat_bin.as_path())
    );

    // Pure x64 directory test: arm64 binary in exe_dir/binaries must be skipped on x64 and fall back
    // to osmat_runner_dir/osmat-runner.exe; x64 binary is selected ahead of osmat_runner_dir.
    let arm64_bin = bins_dir.join("osmat-runner-aarch64-pc-windows-msvc.exe");
    fs::write(&arm64_bin, b"arm64").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "x86_64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(osmat_bin.as_path())
    );
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "aarch64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(arm64_bin.as_path())
    );

    // Pure arm64 directory test: x64-only binary in exe_dir/binaries must be skipped on arm64 and
    // fall back to osmat_runner_dir/osmat-runner.exe; x64 target selects x64 binary.
    fs::remove_file(&arm64_bin).unwrap();
    let x64_bin = bins_dir.join("osmat-runner-x86_64-pc-windows-msvc.exe");
    fs::write(&x64_bin, b"x64").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "aarch64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(osmat_bin.as_path())
    );
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "x86_64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(x64_bin.as_path())
    );

    // PATH search prefers osmat-runner.exe in later PATH dir over agenthub-runner.exe in earlier PATH dir
    fs::write(path_a.join("agenthub-runner.exe"), b"legacy-path").unwrap();
    let path_osmat = path_b.join("osmat-runner.exe");
    fs::write(&path_osmat, b"osmat-path").unwrap();
    let prev_path = env::var_os("PATH");
    let joined = env::join_paths([&path_a, &path_b]).unwrap();
    env::set_var("PATH", &joined);
    let empty = base.join("empty");
    fs::create_dir_all(&empty).unwrap();
    let found = discover_osmat_runner_binary_full(None, &empty, &empty);
    match prev_path {
        Some(v) => env::set_var("PATH", v),
        None => env::remove_var("PATH"),
    }
    assert_eq!(found.as_deref(), Some(path_osmat.as_path()));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn utf8_bom_readers_and_bearer_probe_sanitization() {
    let temp = tempfile::tempdir().unwrap();
    let osmat_dir = temp.path().join(".Osmat").join("runner");
    let legacy_dir = temp.path().join(".agenthub");
    let hub_dir = temp.path().join("hub-data");
    for d in [&osmat_dir, &legacy_dir, &hub_dir] {
        fs::create_dir_all(d).unwrap();
    }

    // 1. BOM-prefixed runner-prefs.json preserves autoStartWithOsmat = false
    fs::write(
        osmat_dir.join("runner-prefs.json"),
        "\u{feff}{\"autoStartWithOsmat\":false}\n",
    )
    .unwrap();
    assert!(!load_runner_prefs_from(&osmat_dir).auto_start_with_osmat);

    // 2. BOM-prefixed identity/device/binding parse cleanly in inspect_runner_meta
    let (bom_id, bom_id_json) = make_test_runner_identity_json([0x23; 32]);
    fs::write(
        osmat_dir.join("identity.json"),
        format!("\u{feff}{bom_id_json}"),
    )
    .unwrap();
    fs::write(
        osmat_dir.join("device.json"),
        "\u{feff}{\"device_name\":\"Bom-PC\"}",
    )
    .unwrap();
    fs::write(
        osmat_dir.join("binding.json"),
        "\u{feff}{\"gateway\":\"https://bom.example.test\"}",
    )
    .unwrap();
    let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(meta.device_id.as_deref(), Some(bom_id.as_str()));
    assert_eq!(meta.device_name.as_deref(), Some("Bom-PC"));
    assert_eq!(
        meta.bound_gateway.as_deref(),
        Some("https://bom.example.test")
    );
    assert!(meta.unified_home_active);

    // 3. BOM-prefixed token strips BOM; BOM + whitespace-only token is treated as empty
    fs::write(
        osmat_dir.join("local-web.token"),
        "\u{feff}tok-bom-clean\r\n",
    )
    .unwrap();
    fs::write(legacy_dir.join("local-web.token"), "\u{feff}   \r\n").unwrap();
    assert_eq!(
        read_candidate_local_web_tokens(&osmat_dir, &legacy_dir),
        vec!["tok-bom-clean".to_string()]
    );

    // 4. BOM-prefixed local-hub-runtime.json parses cleanly
    fs::write(
        hub_dir.join("local-hub-runtime.json"),
        format!(
            "\u{feff}{{\"url\":\"http://127.0.0.1:4390\",\"pid\":{},\"token\":\"hub-tok-1\"}}",
            std::process::id()
        ),
    )
    .unwrap();
    let endpoint =
        resolve_local_hub_endpoint_with(None, None, None, Some(&hub_dir), temp.path()).unwrap();
    assert_eq!(endpoint.addr.port(), 4390);
    assert_eq!(endpoint.token.as_deref(), Some("hub-tok-1"));

    // 5. probe_runner_http_api_status strips BOM from token and omits non-ASCII tokens
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).unwrap_or(0);
            seen.push(String::from_utf8_lossy(&buf[..n]).to_string());
            let body = r#"{"type":"status","result":{"host_generation":"gen-bom"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
        seen
    });

    let p1 = probe_runner_http_api_status(port, Some("\u{feff}tok-ascii-1\n"), 2000);
    assert!(p1.reachable);
    assert!(!p1.port_occupied_by_other);
    let p2 = probe_runner_http_api_status(port, Some("tok-中文-bad"), 2000);
    assert!(p2.reachable);
    let requests = server.join().unwrap();
    assert!(requests[0].contains("Authorization: Bearer tok-ascii-1\r\n"));
    assert!(!requests[0].contains('\u{feff}'));
    assert!(!requests[1].contains("Authorization:"));
}

#[test]
fn guards_camel_case_device_id_and_runtime_state_token_db_migration() {
    let temp = tempfile::tempdir().unwrap();
    let osmat_dir = temp.path().join(".Osmat").join("runner");
    let legacy_dir = temp.path().join(".agenthub");
    for d in [&osmat_dir, &legacy_dir] {
        fs::create_dir_all(d).unwrap();
    }

    // Local identity with BOM uses valid Ed25519 identity
    let (_osmat_id, osmat_id_json) = make_test_runner_identity_json([0x24; 32]);
    let (other_id, other_id_json) = make_test_runner_identity_json([0x25; 32]);
    fs::write(
        osmat_dir.join("identity.json"),
        format!("\u{feff}{osmat_id_json}"),
    )
    .unwrap();
    fs::write(osmat_dir.join("local-web.token"), "osmat-tok-keep\n").unwrap();
    assert!(has_valid_runner_identity(&osmat_dir));

    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(10);
    let write_newer = |p: &Path, c: &[u8]| {
        fs::write(p, c).unwrap();
        fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(future)
            .unwrap();
    };

    // 1. Cross-device legacy (including camelCase deviceId in device.json) must block config, token, and db (-wal/-shm)
    write_newer(&legacy_dir.join("identity.json"), other_id_json.as_bytes());
    write_newer(
        &legacy_dir.join("device.json"),
        format!(r#"{{"deviceId":"{other_id}","device_name":"Other"}}"#).as_bytes(),
    );
    write_newer(
        &legacy_dir.join("local-web.token"),
        "\u{feff}other-tok\n".as_bytes(),
    );
    write_newer(&legacy_dir.join("agenthub.db"), b"other-db");
    write_newer(&legacy_dir.join("agenthub.db-wal"), b"other-wal");
    write_newer(&legacy_dir.join("agenthub.db-shm"), b"other-shm");

    let report = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    assert!(report.migrated.is_empty());
    assert!(report.skipped.contains(&"identity.json".to_string()));
    assert!(report.skipped.contains(&"device.json".to_string()));
    assert!(report.skipped.contains(&"local-web.token".to_string()));
    assert!(report.skipped.contains(&"agenthub.db".to_string()));
    assert!(report.errors.is_empty());
    assert_eq!(
        fs::read_to_string(osmat_dir.join("local-web.token")).unwrap(),
        "osmat-tok-keep\n"
    );
    assert!(!osmat_dir.join("agenthub.db").exists());
    assert!(!osmat_dir.join("agenthub.db-wal").exists());
    assert!(!osmat_dir.join("agenthub.db-shm").exists());

    // 2. Unattributed legacy (no identity.json) must also block token and db copy
    fs::remove_file(legacy_dir.join("identity.json")).unwrap();
    let report_unattr = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    assert!(report_unattr.migrated.is_empty());
    assert!(report_unattr
        .skipped
        .contains(&"local-web.token".to_string()));
    assert!(report_unattr.skipped.contains(&"agenthub.db".to_string()));
    assert!(report_unattr.errors.is_empty());
    assert!(!osmat_dir.join("agenthub.db").exists());

    // 3. Same-device legacy allows token (stripping BOM) and db (-wal/-shm) copy
    write_newer(&legacy_dir.join("identity.json"), osmat_id_json.as_bytes());
    write_newer(
        &legacy_dir.join("local-web.token"),
        "\u{feff}same-dev-tok\n".as_bytes(),
    );
    let report_same = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    assert!(report_same
        .migrated
        .contains(&"local-web.token".to_string()));
    assert!(report_same.migrated.contains(&"agenthub.db".to_string()));
    assert!(report_same.errors.is_empty());
    let copied_tok = fs::read_to_string(osmat_dir.join("local-web.token")).unwrap();
    assert_eq!(copied_tok, "same-dev-tok\n");
    assert!(!copied_tok.starts_with('\u{feff}'));
    assert!(osmat_dir.join("agenthub.db").is_file());
    assert!(osmat_dir.join("agenthub.db-wal").is_file());
    assert!(osmat_dir.join("agenthub.db-shm").is_file());
}

#[test]
fn migration_records_dir_creation_and_write_io_failures_in_errors() {
    let temp = tempfile::tempdir().unwrap();
    let legacy_dir = temp.path().join(".agenthub");
    fs::create_dir_all(&legacy_dir).unwrap();
    let (_, err_id_json) = make_test_runner_identity_json([0x26; 32]);
    fs::write(legacy_dir.join("identity.json"), &err_id_json).unwrap();
    fs::write(
        legacy_dir.join("device.json"),
        r#"{"device_name":"Err-PC"}"#,
    )
    .unwrap();
    fs::write(legacy_dir.join("agenthub.db"), b"sqlite-bytes").unwrap();

    // 1. Target directory blocked by a regular file -> create_dir_all fails into errors
    let blocked_target = temp.path().join("file-blocker");
    fs::write(&blocked_target, b"not-a-dir").unwrap();
    let dir_err_report = migrate_legacy_config_between(&blocked_target, &legacy_dir);
    assert!(!dir_err_report.errors.is_empty());
    assert!(dir_err_report.migrated.is_empty());
    assert!(dir_err_report.skipped.is_empty());

    // 2. Destination file path occupied by a directory -> atomic rename & DB copy fail into errors (not skipped)
    let osmat_dir = temp.path().join("osmat-blocked-files");
    fs::create_dir_all(osmat_dir.join("device.json")).unwrap();
    fs::create_dir_all(osmat_dir.join("agenthub.db")).unwrap();
    let write_err_report = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    assert!(write_err_report
        .migrated
        .contains(&"identity.json".to_string()));
    assert!(!write_err_report
        .skipped
        .contains(&"device.json".to_string()));
    assert!(!write_err_report
        .skipped
        .contains(&"agenthub.db".to_string()));
    assert!(write_err_report
        .errors
        .iter()
        .any(|e| e.starts_with("device.json:")));
    assert!(write_err_report
        .errors
        .iter()
        .any(|e| e.starts_with("agenthub.db:")));
}

#[test]
fn cli_args_parser_accepts_non_utf8_os_string_workspace_paths() {
    use std::ffi::OsString;
    use std::path::PathBuf;

    #[cfg(unix)]
    let non_utf8_ws: OsString = {
        use std::os::unix::ffi::OsStringExt;
        OsString::from_vec(vec![b'/', b't', b'm', b'p', b'/', 0xFF, b'w', b's'])
    };
    #[cfg(windows)]
    let non_utf8_ws: OsString = {
        use std::os::windows::ffi::OsStringExt;
        OsString::from_wide(&[b'C' as u16, b':' as u16, b'\\' as u16, 0xD800, b'w' as u16])
    };

    let parsed = parse_cli_args([
        OsString::from("osmat-runner-native"),
        OsString::from("launch-spec"),
        non_utf8_ws.clone(),
    ]);
    assert_eq!(
        parsed,
        CliCommand::LaunchSpec {
            workspaces: vec![PathBuf::from(&non_utf8_ws)]
        }
    );

    let mig = parse_cli_args([
        OsString::from("osmat-runner-native"),
        OsString::from("migrate-legacy"),
        non_utf8_ws.clone(),
        OsString::from("--include-db"),
    ]);
    assert_eq!(mig, CliCommand::MigrateLegacy { include_db: true });

    let bad_cmd = parse_cli_args([OsString::from("osmat-runner-native"), non_utf8_ws]);
    assert_eq!(bad_cmd, CliCommand::Usage);
}

#[test]
fn first_time_migration_persists_marker_and_post_unbind_restart_prevents_resurrection() {
    let temp = tempfile::tempdir().unwrap();
    let osmat_dir = temp.path().join(".Osmat").join("runner");
    let legacy_dir = temp.path().join(".agenthub");
    fs::create_dir_all(&legacy_dir).unwrap();

    let legacy_binding_raw =
        r#"{"device_id":"dev-unbind-1","server":"https://hub.example.test","registered":true}"#;
    fs::write(
        legacy_dir.join("identity.json"),
        r#"{"device_id":"dev-unbind-1"}"#,
    )
    .unwrap();
    fs::write(
        legacy_dir.join("device.json"),
        r#"{"device_name":"Workstation-Win"}"#,
    )
    .unwrap();
    fs::write(legacy_dir.join("binding.json"), legacy_binding_raw).unwrap();

    // 1. Before first migration, no marker exists and legacy fallback is active
    assert!(!is_legacy_binding_migrated(&osmat_dir));
    let before = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(
        before.bound_gateway.as_deref(),
        Some("https://hub.example.test")
    );
    assert!(before.legacy_migration_available);

    // 2. First-time migration copies all 3 files and atomically writes legacy-migration.json
    let first = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert_eq!(
        first.migrated,
        vec![
            "identity.json".to_string(),
            "device.json".to_string(),
            "binding.json".to_string(),
        ]
    );
    assert!(first.errors.is_empty());
    assert!(is_legacy_binding_migrated(&osmat_dir));
    let marker = read_legacy_migration_marker(&osmat_dir).expect("marker written");
    assert_eq!(marker.version, 1);
    assert!(marker.binding_migrated);
    assert!(marker.updated_at.ends_with('Z') && marker.updated_at.contains('T'));
    let raw_marker = fs::read_to_string(osmat_dir.join(LEGACY_MIGRATION_MARKER_FILE)).unwrap();
    assert!(raw_marker.contains("\"bindingMigrated\": true"));
    assert!(!fs::read_dir(&osmat_dir)
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| e.file_name().to_string_lossy().contains(".tmp.")));
    assert_eq!(
        fs::read_to_string(legacy_dir.join("binding.json")).unwrap(),
        legacy_binding_raw
    );

    // 3. Transitional mtime refresh still works while osmat_dir/binding.json exists
    let newer_binding =
        r#"{"device_id":"dev-unbind-1","server":"https://hub-v2.example.test","registered":true}"#;
    let legacy_binding_path = legacy_dir.join("binding.json");
    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    fs::write(&legacy_binding_path, newer_binding).unwrap();
    fs::File::options()
        .write(true)
        .open(&legacy_binding_path)
        .unwrap()
        .set_modified(future)
        .unwrap();
    let drifted = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(
        drifted.bound_gateway.as_deref(),
        Some("https://hub-v2.example.test")
    );
    assert!(drifted.legacy_migration_available);
    assert_eq!(
        migrate_legacy_config_between(&osmat_dir, &legacy_dir).migrated,
        vec!["binding.json".to_string()]
    );

    // 4. Explicit unbind clears osmat_dir/binding.json and keeps ~/.agenthub/binding.json intact
    clear_runner_binding(&osmat_dir).unwrap();
    assert!(!osmat_dir.join("binding.json").exists());
    assert!(is_legacy_binding_migrated(&osmat_dir));
    assert_eq!(
        fs::read_to_string(&legacy_binding_path).unwrap(),
        newer_binding
    );

    // 5. Post-unbind status & managed restart must NOT resurrect ~/.agenthub/binding.json
    let after_unbind = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(after_unbind.device_id.as_deref(), Some("dev-unbind-1"));
    assert_eq!(after_unbind.device_name.as_deref(), Some("Workstation-Win"));
    assert_eq!(after_unbind.bound_gateway, None);
    assert!(!after_unbind.legacy_migration_available);

    let restart = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    assert!(restart.migrated.is_empty());
    assert!(restart.skipped.contains(&"binding.json".to_string()));
    assert!(!osmat_dir.join("binding.json").exists());

    // Even if legacy binding.json gets a newer mtime later, unbound state persists
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(15);
    fs::File::options()
        .write(true)
        .open(&legacy_binding_path)
        .unwrap()
        .set_modified(later)
        .unwrap();
    let after_later = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(after_later.bound_gateway, None);
    assert!(!after_later.legacy_migration_available);
    assert!(migrate_legacy_config_between(&osmat_dir, &legacy_dir)
        .migrated
        .is_empty());
    assert!(!osmat_dir.join("binding.json").exists());
    assert_eq!(
        fs::read_to_string(&legacy_binding_path).unwrap(),
        newer_binding
    );
}

#[test]
fn confirming_existing_binding_writes_marker_so_future_unbind_stays_unbound() {
    let temp = tempfile::tempdir().unwrap();
    let osmat_dir = temp.path().join(".Osmat").join("runner");
    let legacy_dir = temp.path().join(".agenthub");
    for d in [&osmat_dir, &legacy_dir] {
        fs::create_dir_all(d).unwrap();
    }

    let id = r#"{"device_id":"dev-confirm-1"}"#;
    let binding = r#"{"device_id":"dev-confirm-1","gateway":"https://hub.example.test"}"#;
    fs::write(osmat_dir.join("identity.json"), id).unwrap();
    fs::write(osmat_dir.join("binding.json"), binding).unwrap();
    fs::write(legacy_dir.join("identity.json"), id).unwrap();
    fs::write(legacy_dir.join("binding.json"), binding).unwrap();

    let report = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(report.migrated.is_empty());
    assert!(is_legacy_binding_migrated(&osmat_dir));

    fs::remove_file(osmat_dir.join("binding.json")).unwrap();
    let after = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(after.migrated.is_empty());
    assert!(!osmat_dir.join("binding.json").exists());
    assert_eq!(
        inspect_runner_meta(&osmat_dir, &legacy_dir).bound_gateway,
        None
    );
}

#[test]
fn interoperates_with_node_sidecar_marker_and_formats_utc_iso8601() {
    assert_eq!(
        format_utc_iso8601(std::time::UNIX_EPOCH),
        "1970-01-01T00:00:00.000Z"
    );
    // 2024-02-29T12:34:56.789Z (leap day)
    let leap_day = std::time::UNIX_EPOCH
        + std::time::Duration::from_secs(1_709_210_096)
        + std::time::Duration::from_millis(789);
    assert_eq!(format_utc_iso8601(leap_day), "2024-02-29T12:34:56.789Z");

    let temp = tempfile::tempdir().unwrap();
    let osmat_dir = temp.path().join(".Osmat").join("runner");
    let legacy_dir = temp.path().join(".agenthub");
    for d in [&osmat_dir, &legacy_dir] {
        fs::create_dir_all(d).unwrap();
    }

    let legacy_binding = r#"{"device_id":"dev-node-1","server":"https://node.example.test"}"#;
    fs::write(
        osmat_dir.join("identity.json"),
        r#"{"device_id":"dev-node-1"}"#,
    )
    .unwrap();
    fs::write(
        legacy_dir.join("identity.json"),
        r#"{"device_id":"dev-node-1"}"#,
    )
    .unwrap();
    fs::write(legacy_dir.join("binding.json"), legacy_binding).unwrap();

    // Node sidecar writes legacy-migration.json (including BOM-prefixed tolerance)
    let node_marker = "{\n  \"version\": 1,\n  \"bindingMigrated\": true,\n  \"updatedAt\": \"2026-12-28T02:02:37.123Z\"\n}\n";
    fs::write(
        osmat_dir.join(LEGACY_MIGRATION_MARKER_FILE),
        format!("\u{feff}{node_marker}"),
    )
    .unwrap();

    assert!(is_legacy_binding_migrated(&osmat_dir));
    let parsed = read_legacy_migration_marker(&osmat_dir).unwrap();
    assert_eq!(parsed.version, 1);
    assert!(parsed.binding_migrated);
    assert_eq!(parsed.updated_at, "2026-12-28T02:02:37.123Z");

    let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(meta.bound_gateway, None);
    assert!(!meta.legacy_migration_available);
    let mig = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, false);
    assert!(mig.migrated.is_empty());
    assert!(mig.skipped.contains(&"binding.json".to_string()));
    assert!(!osmat_dir.join("binding.json").exists());
    assert_eq!(
        fs::read_to_string(legacy_dir.join("binding.json")).unwrap(),
        legacy_binding
    );

    // Negative marker cases fall back to unmigrated
    fs::write(
        osmat_dir.join(LEGACY_MIGRATION_MARKER_FILE),
        r#"{"version":1,"bindingMigrated":false,"updatedAt":"2026-12-28T02:02:37.123Z"}"#,
    )
    .unwrap();
    assert!(!is_legacy_binding_migrated(&osmat_dir));
    fs::write(osmat_dir.join(LEGACY_MIGRATION_MARKER_FILE), "{broken").unwrap();
    assert!(!is_legacy_binding_migrated(&osmat_dir));
}
