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
    ensure_runner_identity_initialized, inspect_runner_meta, is_ephemeral_workspace_path,
    legacy_agenthub_home_dir, load_runner_prefs_from, migrate_legacy_config_between,
    migrate_legacy_runtime_state_between, osmat_home_root, osmat_runner_home_dir,
    read_freshest_local_web_token, save_runner_prefs_to, OsmatRunnerPrefs, RunnerPublicMeta,
    UnifiedRunnerLaunchSpec, DEFAULT_RUNNER_PORT,
};
pub use discovery::{
    discover_local_agent_providers, file_modified_epoch_ms, filter_clean_workspaces,
    probe_local_osmat_hub_sessions, probe_local_osmat_hub_sessions_for_home,
    DiscoveredProviderSummary, LocalOsmatHubSessionsProbe, RunnerDiscoveryReport,
};
pub use osmat_win_driver::{
    build_doctor_report, collect_system_snapshot, DesktopHostDoctorReport, DeviceSystemSnapshot,
};
pub use process_probe::{
    backup_and_disable_legacy_startup_files, classify_runner_executable,
    default_windows_startup_dir, format_port_conflict_message, list_running_runner_processes,
    probe_local_runner_live, probe_runner_http_api_status, scan_legacy_autostart_entries_in,
    terminate_verified_legacy_runner, DetectedRunnerProcess, LocalRunnerLiveProbe,
    RunnerHttpStatusProbe,
};
pub use remote_control::{collect_remote_control_status, OsmatRunnerRemoteControlStatus};
pub use watchdog::{
    format_cooldown_last_error, sleep_interruptible, RunnerWatchdogState, WatchdogRestartDecision,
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
    let osmat_hub_sessions = probe_local_osmat_hub_sessions_for_home(&osmat_home, 1500);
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
    fn resolves_local_hub_runtime_endpoint_and_validates_loopback_and_tokens() {
        let base = env::temp_dir().join(format!("osmat-hub-resolve-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let data_dir = base.join("data");
        let osmat_home = base.join("home");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&osmat_home).unwrap();

        // Missing runtime files fall back to 127.0.0.1:4390 with no token.
        let fallback = discovery::resolve_local_hub_endpoint_with(None, None, None, Some(&data_dir), &osmat_home);
        assert_eq!(fallback.addr, std::net::SocketAddr::from(([127, 0, 0, 1], 4390)));
        assert_eq!(fallback.host_header, "127.0.0.1:4390");
        assert_eq!(fallback.token, None);

        // Runtime file in osmat_home is discovered when OSMAT_DATA_DIR has none.
        fs::write(
            osmat_home.join("local-hub-runtime.json"),
            r#"{"url":"http://127.0.0.1:4411/","token":"home-tok"}"#,
        )
        .unwrap();
        let from_home =
            discovery::resolve_local_hub_endpoint_with(None, None, None, Some(&data_dir), &osmat_home);
        assert_eq!(from_home.addr, std::net::SocketAddr::from(([127, 0, 0, 1], 4411)));
        assert_eq!(from_home.token.as_deref(), Some("home-tok"));

        // OSMAT_DATA_DIR takes precedence over osmat_home, and IPv6 loopback [::1] is allowed.
        fs::write(
            data_dir.join("local-hub-runtime.json"),
            r#"{"url":"http://[::1]:4422","token":"data-tok"}"#,
        )
        .unwrap();
        let from_data =
            discovery::resolve_local_hub_endpoint_with(None, None, None, Some(&data_dir), &osmat_home);
        assert_eq!(
            from_data.addr,
            std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, 4422))
        );
        assert_eq!(from_data.host_header, "[::1]:4422");
        assert_eq!(from_data.token.as_deref(), Some("data-tok"));

        // Env overrides URL/token; OSMAT_LOCAL_HUB_TOKEN beats OSMAT_API_TOKEN.
        let from_env = discovery::resolve_local_hub_endpoint_with(
            Some("http://localhost:4433/"),
            Some("env-hub-tok"),
            Some("env-api-tok"),
            Some(&data_dir),
            &osmat_home,
        );
        assert_eq!(from_env.addr, std::net::SocketAddr::from(([127, 0, 0, 1], 4433)));
        assert_eq!(from_env.host_header, "localhost:4433");
        assert_eq!(from_env.token.as_deref(), Some("env-hub-tok"));

        // Non-loopback URLs and CR/LF tokens are rejected safely.
        fs::write(
            data_dir.join("local-hub-runtime.json"),
            r#"{"url":"http://192.168.1.50:4390","token":"leaked-tok"}"#,
        )
        .unwrap();
        let rejected = discovery::resolve_local_hub_endpoint_with(
            Some("http://example.com:4390"),
            Some("bad\r\nX-Injected: 1"),
            Some("api-tok-ok"),
            Some(&data_dir),
            &osmat_home,
        );
        assert_eq!(rejected.addr, std::net::SocketAddr::from(([127, 0, 0, 1], 4411)));
        assert_eq!(rejected.token.as_deref(), Some("api-tok-ok"));

        // Malformed runtime file falls back cleanly without panicking.
        fs::write(osmat_home.join("local-hub-runtime.json"), "{not-json").unwrap();
        let malformed =
            discovery::resolve_local_hub_endpoint_with(None, None, None, Some(&data_dir), &osmat_home);
        assert_eq!(malformed.addr, std::net::SocketAddr::from(([127, 0, 0, 1], 4390)));
        assert_eq!(malformed.token, None);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn probes_local_hub_sessions_with_auth_chunked_non_200_and_large_payload() {
        let base = env::temp_dir().join(format!("osmat-hub-probe-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        // 1. Authenticated chunked response discovered via local-hub-runtime.json
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        fs::write(
            base.join("local-hub-runtime.json"),
            format!(r#"{{"url":"http://127.0.0.1:{port}","token":"hub-secret-99"}}"#),
        )
        .unwrap();
        let srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 1024];
                let n = stream.read(&mut req).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&req[..n]);
                assert!(req_str.starts_with("GET /v1/osmat-runner/local-sessions HTTP/1.1\r\n"));
                assert!(req_str.contains("X-Osmat-Token: hub-secret-99\r\n"));
                let payload = r#"{"ok":true,"provider":"osmat","count":3,"sessions":[{"title":"中文会话"}]}"#.as_bytes();
                let split_at = payload.len() - 12;
                let (c1, c2) = payload.split_at(split_at);
                let mut resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
                    c1.len()
                )
                .into_bytes();
                resp.extend_from_slice(c1);
                resp.extend_from_slice(format!("\r\n{:x}\r\n", c2.len()).as_bytes());
                resp.extend_from_slice(c2);
                resp.extend_from_slice(b"\r\n0\r\n\r\n");
                let _ = stream.write_all(&resp);
            }
        });
        let ep = discovery::resolve_local_hub_endpoint_with(None, None, None, None, &base);
        let probe = discovery::probe_local_osmat_hub_sessions_at(&ep, 500);
        let _ = srv.join();
        assert!(probe.hub_reachable);
        assert_eq!(probe.session_count, 3);

        // 2. Non-200 response (HTTP 401) is rejected even if JSON has ok:true
        let listener_401 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port_401 = listener_401.local_addr().unwrap().port();
        let srv_401 = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener_401.accept() {
                let mut req = [0u8; 512];
                let _ = stream.read(&mut req);
                let body = r#"{"ok":true,"count":5,"error":"unauthorized"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let probe_401 = probe_local_osmat_hub_sessions(port_401, 500);
        let _ = srv_401.join();
        assert!(!probe_401.hub_reachable);
        assert_eq!(probe_401.session_count, 0);

        // 3. Payload larger than 64 KiB succeeds under the 1 MiB read cap
        let listener_big = TcpListener::bind("127.0.0.1:0").unwrap();
        let port_big = listener_big.local_addr().unwrap().port();
        let srv_big = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener_big.accept() {
                let mut req = [0u8; 512];
                let _ = stream.read(&mut req);
                let pad = "a".repeat(72 * 1024);
                let body = format!(
                    r#"{{"ok":true,"count":7,"sessions":[{{"id":"s1","title":"{pad}"}}]}}"#
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let probe_big = probe_local_osmat_hub_sessions(port_big, 1000);
        let _ = srv_big.join();
        assert!(probe_big.hub_reachable);
        assert_eq!(probe_big.session_count, 7);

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
}
