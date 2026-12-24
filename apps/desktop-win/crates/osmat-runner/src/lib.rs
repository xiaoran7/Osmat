// Author: Tanner
// Osmat Native Runner Core — Library Surface, In-Process Win32 Telemetry, Live Probe & Doctor Report
// Upstream protocol attribution: xiaoran7/agenthub (MIT)

pub mod config;
pub mod control_cli;
pub mod discovery;
pub mod process_probe;
pub mod remote_control;
pub mod watchdog;

pub use config::{
    build_unified_runner_launch_spec, configured_runner_port, default_user_home_dir,
    discover_osmat_runner_binary_full, discover_osmat_runner_binary_in,
    ensure_runner_identity_initialized, has_valid_runner_identity, inspect_runner_meta,
    is_ephemeral_workspace_path, legacy_agenthub_home_dir, load_runner_prefs_from,
    migrate_legacy_config_between, migrate_legacy_runtime_state_between, osmat_home_root,
    osmat_runner_home_dir, read_freshest_local_web_token, save_runner_prefs_to, OsmatRunnerPrefs,
    RunnerPublicMeta, UnifiedRunnerLaunchSpec, DEFAULT_RUNNER_PORT,
};
pub use discovery::{
    discover_local_agent_providers, file_modified_epoch_ms, filter_clean_workspaces,
    probe_local_osmat_hub_sessions, DiscoveredProviderSummary, LocalOsmatHubSessionsProbe,
    RunnerDiscoveryReport,
};
pub use osmat_win_driver::{
    build_doctor_report, collect_system_snapshot, DesktopHostDoctorReport, DeviceSystemSnapshot,
};
pub use process_probe::{
    backup_and_disable_legacy_startup_files, classify_runner_executable,
    default_windows_startup_dir, disable_legacy_startup_after_start, format_port_conflict_message,
    list_running_runner_processes, probe_local_runner_live, probe_runner_http_api_status,
    scan_legacy_autostart_entries_in, terminate_verified_legacy_runner, DetectedRunnerProcess,
    LocalRunnerLiveProbe, RunnerHttpStatusProbe,
};
pub use remote_control::{collect_remote_control_status, OsmatRunnerRemoteControlStatus};
pub use watchdog::{
    format_cooldown_last_error, sleep_interruptible, try_arm_watchdog_after_failed_boot,
    try_disarm_watchdog_for_stop, RunnerWatchdogState, WatchdogRestartDecision,
    COOLDOWN_LAST_ERROR_MSG, COOLDOWN_RETRY_SECS, FAST_BACKOFFS_MS, HEALTHY_RESET_SECS,
};

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerDoctorReport {
    pub ok: bool,
    pub version: String,
    pub port: u16,
    pub meta: RunnerPublicMeta,
    pub live: LocalRunnerLiveProbe,
    pub osmat_hub_sessions: LocalOsmatHubSessionsProbe,
    pub discovery: RunnerDiscoveryReport,
    pub system: DeviceSystemSnapshot,
    pub host_doctor: DesktopHostDoctorReport,
}

/// Collects a full in-process runner doctor report by linking `osmat-win-driver` natively
/// (zero child-process spawning, zero mock telemetry).
pub fn build_osmat_runner_doctor() -> OsmatRunnerDoctorReport {
    let user_home = default_user_home_dir();
    let osmat_home = osmat_home_root();
    let osmat_runner = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let port = configured_runner_port();
    let meta = inspect_runner_meta(&osmat_runner, &legacy_dir);
    let live = probe_local_runner_live(port, &osmat_runner, &legacy_dir);
    let osmat_hub_sessions = probe_local_osmat_hub_sessions(4390, 1500);
    let discovery = discover_local_agent_providers(&user_home, &osmat_home);
    let system = collect_system_snapshot();
    let host_doctor = build_doctor_report(None);
    OsmatRunnerDoctorReport {
        ok: system.ok && host_doctor.ok,
        version: env!("CARGO_PKG_VERSION").to_string(),
        port,
        meta,
        live,
        osmat_hub_sessions,
        discovery,
        system,
        host_doctor,
    }
}

#[cfg(test)]
mod tests {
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

        fs::write(legacy_dir.join("identity.json"), r#"{"device_id":"dev-123"}"#).unwrap();
        fs::write(legacy_dir.join("device.json"), r#"{"device_name":"Tanner-PC"}"#).unwrap();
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
        assert_eq!(before.preferred_gateways, vec!["https://tailnet.example.test:3443"]);

        let (migrated, skipped) = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
        assert!(migrated.contains(&"identity.json".to_string()));
        assert!(migrated.contains(&"device.json".to_string()));
        assert!(migrated.contains(&"binding.json".to_string()));
        assert!(migrated.contains(&"local-web.token".to_string()));
        assert!(migrated.contains(&"agenthub.db".to_string()));
        assert!(skipped.is_empty());

        let after = inspect_runner_meta(&osmat_dir, &legacy_dir);
        assert_eq!(after.config_source, "osmat-home");
        assert!(!after.legacy_migration_available);
        assert!(after.unified_home_active);
        assert_eq!(after.device_id.as_deref(), Some("dev-123"));
        assert_eq!(after.bound_gateway.as_deref(), Some("https://hub.example.test"));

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

        let (refreshed, kept) = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
        assert_eq!(refreshed, vec!["device.json".to_string()]);
        assert_eq!(kept.len(), 2);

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
        fs::write(osmat_dir.join("identity.json"), r#"{"device_id":"dev-unified-1"}"#).unwrap();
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
        assert!(is_ephemeral_workspace_path(Path::new("C:\\Users\\tanner\\AppData\\Local\\Temp\\foo")));
        let spec = build_unified_runner_launch_spec(&bin, &osmat_dir, 4200, &[tmp_ws.clone(), real_ws.clone()]);
        assert_eq!(spec.args[0], "--identity");
        assert!(spec.args[1].ends_with("identity.json"));
        assert_eq!(spec.args[2], "web");
        assert!(spec.args.iter().any(|a| a == "--db"));
        assert!(spec.args.iter().any(|a| a.ends_with("agenthub.db")));
        assert!(spec.env_identity.is_some());
        assert_eq!(spec.workspaces, vec![real_ws]);

        assert_eq!(classify_runner_executable(Path::new("C:\\Osmat\\runner\\osmat-runner.exe")), "osmat-runner");
        assert_eq!(classify_runner_executable(Path::new("C:\\Users\\tanner\\Desktop\\agenthub-runner.exe")), "legacy-agenthub-runner");
        assert_eq!(classify_runner_executable(Path::new("C:\\Osmat\\osmat-runner-native.exe")), "diagnostic-cli");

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
        assert!(report.providers.iter().any(|p| p.provider == "osmat" && p.available));
        assert!(report.providers.iter().any(|p| p.provider == "claude" && p.available));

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
    fn rejects_non_runner_http_responses_and_marks_port_occupied_by_other() {
        let serve_once = |raw_resp: &'static str| -> RunnerHttpStatusProbe {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let srv = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req = [0u8; 512];
                    let _ = stream.read(&mut req);
                    let _ = stream.write_all(raw_resp.as_bytes());
                }
            });
            let probe = probe_runner_http_api_status(port, None, 500);
            let _ = srv.join();
            probe
        };

        let html_200 = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 19\r\n\r\n<html>decoy</html>",
        );
        assert!(!html_200.reachable);
        assert!(html_200.port_occupied_by_other);

        let non_runner_json = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 23\r\n\r\n{\"service\":\"other-app\"}",
        );
        assert!(!non_runner_json.reachable);
        assert!(non_runner_json.port_occupied_by_other);

        // Generic {"ok":true} health check must NOT pass as a runner
        let generic_ok_json = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
        );
        assert!(!generic_ok_json.reachable);
        assert!(generic_ok_json.port_occupied_by_other);

        let html_401 = serve_once(
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/html\r\nContent-Length: 21\r\n\r\n<h1>Unauthorized</h1>",
        );
        assert!(!html_401.reachable);
        assert!(html_401.port_occupied_by_other);

        let not_found_404 = serve_once(
            "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\n\r\nNot Found",
        );
        assert!(!not_found_404.reachable);
        assert!(not_found_404.port_occupied_by_other);

        let err_500 = serve_once(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nerror",
        );
        assert!(!err_500.reachable);
        assert!(err_500.port_occupied_by_other);

        let runner_401 = serve_once(
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 24\r\n\r\n{\"error\":\"unauthorized\"}",
        );
        assert!(runner_401.reachable);
        assert!(!runner_401.port_occupied_by_other);

        let runner_403 = serve_once(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 25\r\n\r\n{\"error\":\"csrf_required\"}",
        );
        assert!(runner_403.reachable);
        assert!(!runner_403.port_occupied_by_other);

        let runner_200 = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 54\r\n\r\n{\"type\":\"status\",\"result\":{\"host_generation\":\"gen-1\"}}",
        );
        assert!(runner_200.reachable);
        assert!(!runner_200.port_occupied_by_other);
        assert_eq!(runner_200.host_generation.as_deref(), Some("gen-1"));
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
        fs::write(osmat_dir.join("identity.json"), r#"{"device_id":"dev-canonical-1"}"#).unwrap();
        fs::write(osmat_dir.join("device.json"), r#"{"device_name":"Canonical-PC"}"#).unwrap();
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
        assert_eq!(meta_corrupt.device_id.as_deref(), Some("dev-canonical-1"));
        assert_eq!(meta_corrupt.device_name.as_deref(), Some("Canonical-PC"));
        assert!(!meta_corrupt.legacy_migration_available);
        assert!(meta_corrupt.unified_home_active);

        let (migrated, skipped) = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, false);
        assert!(migrated.is_empty());
        assert!(skipped.contains(&"identity.json".to_string()));
        assert!(skipped.contains(&"device.json".to_string()));
        assert_eq!(
            fs::read_to_string(osmat_dir.join("identity.json")).unwrap(),
            r#"{"device_id":"dev-canonical-1"}"#
        );
        assert_eq!(
            fs::read_to_string(osmat_dir.join("local-web.token")).unwrap(),
            "valid-tok\n"
        );

        // Newer valid legacy identity with a DIFFERENT device_id must STILL never overwrite canonical identity.json
        write_newer(&legacy_dir.join("identity.json"), r#"{"device_id":"dev-other-2"}"#);
        let meta_conflict = inspect_runner_meta(&osmat_dir, &legacy_dir);
        assert_eq!(meta_conflict.device_id.as_deref(), Some("dev-canonical-1"));
        assert!(!meta_conflict.legacy_migration_available);

        let (migrated_conflict, skipped_conflict) = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
        assert!(migrated_conflict.is_empty());
        assert!(skipped_conflict.contains(&"identity.json".to_string()));
        assert_eq!(
            fs::read_to_string(osmat_dir.join("identity.json")).unwrap(),
            r#"{"device_id":"dev-canonical-1"}"#
        );

        // Newer valid legacy device.json still refreshes atomically without leaving temp files
        write_newer(&legacy_dir.join("device.json"), r#"{"device_name":"Updated-PC"}"#);
        let (migrated_dev, _) = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
        assert_eq!(migrated_dev, vec!["device.json".to_string()]);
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
        fs::write(&launcher, r#"sh.Run "agenthub-runner.exe web --port 4200", 0, False"#).unwrap();

        // Failed start must leave 100% of legacy Startup files intact.
        let skipped = disable_legacy_startup_after_start(
            false,
            true,
            Some(&startup_dir),
            &backup_dir,
        )
        .unwrap();
        assert!(skipped.is_empty());
        assert!(launcher.is_file());
        assert!(!backup_dir.exists());

        // Successful start with disable_legacy_autostart=false also leaves files intact.
        let opt_out = disable_legacy_startup_after_start(
            true,
            false,
            Some(&startup_dir),
            &backup_dir,
        )
        .unwrap();
        assert!(opt_out.is_empty());
        assert!(launcher.is_file());

        // Backup error (backup_dir collides with a regular file) must surface Err and preserve launcher.
        let blocked_backup = base.join("blocked-backup-file");
        fs::write(&blocked_backup, b"not-a-directory").unwrap();
        let err = disable_legacy_startup_after_start(
            true,
            true,
            Some(&startup_dir),
            &blocked_backup,
        )
        .expect_err("backup failure must propagate as Err");
        assert!(err.contains("Failed to create startup backup dir"));
        assert!(launcher.is_file());

        // Successful start with valid backup_dir disables and backs up launcher.
        let moved = disable_legacy_startup_after_start(
            true,
            true,
            Some(&startup_dir),
            &backup_dir,
        )
        .unwrap();
        assert_eq!(moved.len(), 1);
        assert!(!launcher.exists());
        assert!(backup_dir.join("AgentHub Runner.vbs").is_file());

        let _ = fs::remove_dir_all(&base);
    }
}
