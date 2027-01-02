// Author: Tanner
// Unit tests for host_runtime hub candidate gating and /v1/health version validation.

use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);
static HUB_STOP_FLAG_TEST_LOCK: Mutex<()> = Mutex::new(());

fn make_temp_test_dir(label: &str) -> PathBuf {
    let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = env::temp_dir().join(format!(
        "osmat-host-runtime-test-{}-{}-{}",
        std::process::id(),
        seq,
        label
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

fn write_stub_file(path: &Path) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(path, b"// stub\n").expect("write stub file");
}

#[test]
fn health_probe_verifies_osmat_ok_and_matching_version() {
    let expected = env!("CARGO_PKG_VERSION");
    let valid = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{{\"ok\":true,\"service\":\"osmat-hub\",\"version\":\"{expected}\"}}"
    );
    assert!(is_valid_osmat_health_http_response(valid.as_bytes()));
    assert!(is_valid_osmat_health_http_response_for_version(
        valid.as_bytes(),
        expected
    ));

    let outdated = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"service\":\"osmat-hub\",\"version\":\"2.8.0\"}";
    assert!(!is_valid_osmat_health_http_response(outdated));
    assert!(!is_valid_osmat_health_http_response_for_version(
        outdated, "2.11.2"
    ));
    assert_eq!(
        parse_osmat_health_http_response_for_version(outdated, "2.11.2"),
        HubHealthProbe::VersionMismatch {
            found: Some("2.8.0".to_string())
        }
    );

    let unversioned = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"service\":\"osmat-hub\"}";
    assert!(!is_valid_osmat_health_http_response(unversioned));
    assert_eq!(
        parse_osmat_health_http_response_for_version(unversioned, "2.11.2"),
        HubHealthProbe::VersionMismatch { found: None }
    );

    let foreign_200 = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"healthy\",\"service\":\"other-app\"}";
    assert!(!is_valid_osmat_health_http_response(foreign_200));
    assert_eq!(
        parse_osmat_health_http_response_for_version(foreign_200, "2.11.2"),
        HubHealthProbe::Unhealthy
    );

    let non_200 = format!(
        "HTTP/1.1 503 Service Unavailable\r\n\r\n{{\"ok\":true,\"service\":\"osmat-hub\",\"version\":\"{expected}\"}}"
    );
    assert!(!is_valid_osmat_health_http_response(non_200.as_bytes()));

    let invalid_json = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nosmat \"ok\": true";
    assert!(!is_valid_osmat_health_http_response(invalid_json));
}

#[test]
fn resolve_hub_entry_candidates_gates_release_and_debug_fallbacks() {
    let root = make_temp_test_dir("candidates");
    let repo_dir = root.join("repo");
    let exe_dir = repo_dir
        .join("apps")
        .join("desktop-win")
        .join("target")
        .join("release");
    let data_root = root.join("local-app-data");
    let bundled = exe_dir.join("hub").join("osmat-hub.mjs");
    let cached = data_root.join("hub").join("osmat-hub.mjs");
    let dev_entry = repo_dir
        .join("apps")
        .join("server")
        .join("dist")
        .join("index.js");
    let override_entry = root.join("custom").join("override-hub.mjs");

    write_stub_file(&bundled);
    write_stub_file(&cached);
    write_stub_file(&dev_entry);
    write_stub_file(&override_entry);

    // Release build with bundled hub: ONLY bundled hub is returned (no LocalAppData cache, no dev entry).
    let release_with_bundled =
        resolve_hub_entry_candidates(Some(&exe_dir), Some(&repo_dir), &data_root, None, false);
    assert_eq!(
        release_with_bundled,
        vec![(bundled.clone(), data_root.clone())]
    );

    // Release build with explicit OSMAT_HUB_ENTRY override: override first, then bundled; still no cache/dev.
    let release_with_override = resolve_hub_entry_candidates(
        Some(&exe_dir),
        Some(&repo_dir),
        &data_root,
        Some(&override_entry),
        false,
    );
    assert_eq!(
        release_with_override,
        vec![
            (
                override_entry.clone(),
                override_entry.parent().unwrap().to_path_buf()
            ),
            (bundled.clone(), data_root.clone()),
        ]
    );

    // Debug build with bundled hub: still prefers bundled and does NOT append dev or LocalAppData cache.
    let debug_with_bundled =
        resolve_hub_entry_candidates(Some(&exe_dir), Some(&repo_dir), &data_root, None, true);
    assert_eq!(
        debug_with_bundled,
        vec![(bundled.clone(), data_root.clone())]
    );

    // Remove bundled hub to test missing-bundle behavior.
    fs::remove_file(&bundled).expect("remove bundled");

    // Release build without bundled hub: fails fast with empty candidates (never falls back to cache or dev).
    let release_missing_bundled =
        resolve_hub_entry_candidates(Some(&exe_dir), Some(&repo_dir), &data_root, None, false);
    assert!(release_missing_bundled.is_empty());

    // Debug build without bundled hub: falls back to discover_dev_hub_entry (never LocalAppData cache).
    let debug_missing_bundled =
        resolve_hub_entry_candidates(Some(&exe_dir), Some(&repo_dir), &data_root, None, true);
    assert_eq!(debug_missing_bundled, vec![(dev_entry, repo_dir)]);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn candidate_dedup_and_boot_log_tail_filter_experimental_warnings() {
    let mut list = Vec::new();
    let entry = PathBuf::from("hub\\osmat-hub.mjs");
    push_unique_candidate(&mut list, entry.clone(), PathBuf::from("wd1"));
    push_unique_candidate(&mut list, entry, PathBuf::from("wd2"));
    assert_eq!(list.len(), 1);

    let noisy = "(node:1234) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\
        (Use `node --trace-warnings ...` to show where the warning was created)\n\
        Error: listen EADDRINUSE: address already in use 127.0.0.1:4390\n";
    let summary = summarize_hub_boot_log(noisy).expect("should extract error tail");
    assert!(!summary.contains("ExperimentalWarning"));
    assert!(summary.contains("EADDRINUSE"));
    assert!(parse_node_version_supports_use_env_proxy("v24.14.1\n"));
    assert!(parse_node_version_supports_use_env_proxy("v22.16.0"));
    assert!(!parse_node_version_supports_use_env_proxy("v22.13.0"));
    assert!(!parse_node_version_supports_use_env_proxy("v20.18.1"));
}

#[test]
fn failed_boot_watchdog_guard_arms_only_for_transient_failures() {
    assert!(should_arm_hub_watchdog_after_failed_boot(false, false));
    assert!(!should_arm_hub_watchdog_after_failed_boot(true, false));
    assert!(!should_arm_hub_watchdog_after_failed_boot(false, true));
    assert!(!should_arm_hub_watchdog_after_failed_boot(true, true));
}

#[test]
fn hub_readiness_probe_distinguishes_auth_rejection_from_transient_errors() {
    let expected_version = env!("CARGO_PKG_VERSION");
    let health_resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{{\"ok\":true,\"service\":\"osmat-hub\",\"version\":\"{expected_version}\"}}"
    );

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let srv = thread::spawn(move || {
        for _ in 0..10 {
            let Ok((mut conn, _)) = listener.accept() else {
                break;
            };
            let mut req_buf = [0u8; 1024];
            let n = conn.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            if req.starts_with("GET /v1/health ") {
                let _ = conn.write_all(health_resp.as_bytes());
                continue;
            }
            assert!(
                req.starts_with("GET /v1/sessions?summary=1 "),
                "expected lightweight summary probe, got: {req}"
            );
            if req.contains("X-Osmat-Token: expected-tok") {
                let _ = conn.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"sessions\":[]}",
                );
            } else if req.contains("X-Osmat-Token: forbidden-tok") {
                let _ = conn.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
            } else if req.contains("X-Osmat-Token: transient-503") {
                let _ = conn
                    .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
            } else if req.contains("X-Osmat-Token: transient-timeout") {
                thread::sleep(Duration::from_millis(180));
            } else {
                let _ = conn.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
            }
        }
    });

    assert_eq!(
        probe_hub_readiness_on_port(port, "wrong-tok", 500, 500),
        HubProbeState::TokenMismatch
    );
    assert_eq!(
        probe_hub_readiness_on_port(port, "forbidden-tok", 500, 500),
        HubProbeState::TokenMismatch
    );
    assert_eq!(
        probe_hub_readiness_on_port(port, "transient-503", 500, 500),
        HubProbeState::Unhealthy
    );
    assert_eq!(
        probe_hub_readiness_on_port(port, "transient-timeout", 500, 80),
        HubProbeState::Unhealthy
    );
    assert_eq!(
        probe_hub_readiness_on_port(port, "expected-tok", 500, 500),
        HubProbeState::Ready
    );
    let _ = srv.join();
}

#[test]
fn hub_readiness_probe_rejects_outdated_and_unversioned_hubs() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let srv = thread::spawn(move || {
        let responses = [
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"service\":\"osmat-hub\",\"version\":\"2.8.0\"}".as_slice(),
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"service\":\"osmat-hub\"}".as_slice(),
        ];
        for body in responses {
            let Ok((mut conn, _)) = listener.accept() else {
                break;
            };
            let mut req_buf = [0u8; 1024];
            let _ = conn.read(&mut req_buf);
            let _ = conn.write_all(body);
        }
    });

    assert_eq!(
        probe_hub_readiness_on_port(port, "any-tok", 500, 500),
        HubProbeState::VersionMismatch(Some("2.8.0".to_string()))
    );
    assert_eq!(
        probe_hub_readiness_on_port(port, "any-tok", 500, 500),
        HubProbeState::VersionMismatch(None)
    );
    let _ = srv.join();

    let msg_with_ver = format_hub_version_mismatch_error(Some("2.8.0"), "2.11.2");
    assert!(msg_with_ver.contains("2.8.0") && msg_with_ver.contains("2.11.2"));
    let msg_without_ver = format_hub_version_mismatch_error(None, "2.11.2");
    assert!(
        msg_without_ver.contains("did not report a version") && msg_without_ver.contains("2.11.2")
    );
}

#[test]
fn hub_token_mismatch_status_reports_unhealthy_with_diagnostic_error() {
    let _stop_flag_guard = HUB_STOP_FLAG_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let prev_stop = HUB_STOP_REQUESTED.swap(true, Ordering::SeqCst);
    let status = hub_token_mismatch_status(
        Some("node.exe".to_string()),
        Some("hub/osmat-hub.mjs".to_string()),
    );
    HUB_STOP_REQUESTED.store(prev_stop, Ordering::SeqCst);

    assert!(!status.ok);
    assert!(!status.healthy);
    assert_eq!(status.port, LOCAL_HUB_PORT);
    assert_eq!(status.api_token, None);
    assert_eq!(status.error.as_deref(), Some(HUB_TOKEN_MISMATCH_ERROR));
}

#[test]
fn stop_managed_hub_child_does_not_deadlock_during_in_progress_node_probe() {
    use std::sync::mpsc;

    let _stop_flag_guard = HUB_STOP_FLAG_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    HUB_STOP_REQUESTED.store(false, Ordering::SeqCst);
    let dir = make_temp_test_dir("stop-during-probe");
    let hung_shim = dir.join("hung-node.cmd");
    fs::write(&hung_shim, "@echo off\r\nping.exe -n 30 127.0.0.1 >nul\r\n")
        .expect("write hung shim");

    let (probe_started_tx, probe_started_rx) = mpsc::channel();
    let shim_for_thread = hung_shim.clone();
    let boot_thread = thread::spawn(move || {
        // Phase 1: acquire and release hub_boot_lock before external Node probes.
        let boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
        drop(boot_guard);

        let _ = probe_started_tx.send(());

        // Phase 2: run stalled Node probe outside hub_boot_lock with &HUB_STOP_REQUESTED.
        let mut cmd = Command::new(&shim_for_thread);
        cmd.arg("-v");
        let probe_out = crate::node_probe::run_bounded_probe_stdout(
            &mut cmd,
            Duration::from_secs(5),
            Some(&HUB_STOP_REQUESTED),
        );

        // Phase 3: re-acquire hub_boot_lock and re-check HUB_STOP_REQUESTED before spawning.
        let _boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
        (probe_out, HUB_STOP_REQUESTED.load(Ordering::SeqCst))
    });

    probe_started_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("boot thread must enter unlocked probe phase");
    // Give the probe subprocess a brief moment to spawn before triggering app quit.
    thread::sleep(Duration::from_millis(80));

    let stop_started = Instant::now();
    stop_managed_hub_child();
    let stop_elapsed = stop_started.elapsed();
    assert!(
        stop_elapsed < Duration::from_secs(1),
        "stop_managed_hub_child() must not deadlock on hub_boot_lock while probing Node, took {stop_elapsed:?}"
    );

    let (probe_out, stop_seen_before_spawn) =
        boot_thread.join().expect("boot thread must finish cleanly");
    assert!(
        probe_out.is_none(),
        "in-flight Node probe must abort early on HUB_STOP_REQUESTED"
    );
    assert!(
        stop_seen_before_spawn,
        "Phase 3 must observe HUB_STOP_REQUESTED before spawning hub"
    );

    HUB_STOP_REQUESTED.store(false, Ordering::SeqCst);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn remove_runtime_file_if_pid_matches_only_deletes_matching_pid() {
    let dir = make_temp_test_dir("reap-runtime-cleanup");
    let runtime_path = dir.join("local-hub-runtime.json");

    // Different PID is preserved.
    fs::write(
        &runtime_path,
        r#"{"url":"http://127.0.0.1:4390","pid":9001,"token":"live"}"#,
    )
    .expect("write other pid");
    remove_runtime_file_if_pid_matches(&dir, 9002);
    assert!(runtime_path.exists());

    // Malformed JSON or missing PID is preserved.
    fs::write(&runtime_path, "{not-json").expect("write malformed");
    remove_runtime_file_if_pid_matches(&dir, 9002);
    assert!(runtime_path.exists());

    // Matching PID (including BOM-prefixed JSON) is removed.
    fs::write(
        &runtime_path,
        "\u{feff}{\"url\":\"http://127.0.0.1:4390\",\"pid\":9002,\"token\":\"reaped\"}",
    )
    .expect("write matching pid");
    remove_runtime_file_if_pid_matches(&dir, 9002);
    assert!(!runtime_path.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn apply_hub_runner_supervision_env_sets_host_supervision_unconditionally() {
    use std::collections::HashMap;
    use std::ffi::{OsStr, OsString};

    let mut cmd_none = Command::new("node.exe");
    apply_hub_runner_supervision_env(&mut cmd_none, None);
    let envs_none: HashMap<OsString, Option<OsString>> = cmd_none
        .get_envs()
        .map(|(k, v)| (k.to_os_string(), v.map(|val| val.to_os_string())))
        .collect();
    assert_eq!(
        envs_none.get(OsStr::new("OSMAT_RUNNER_SUPERVISED_BY_HOST")),
        Some(&Some(OsString::from("1")))
    );
    assert_eq!(
        envs_none.get(OsStr::new("OSMAT_AUTO_START_RUNNER")),
        Some(&Some(OsString::from("0")))
    );
    assert!(!envs_none.contains_key(OsStr::new("OSMAT_RUNNER_BIN")));
    assert!(!envs_none.contains_key(OsStr::new("OSMAT_AGENTHUB_RUNNER_BIN")));

    let sidecar = PathBuf::from(r"C:\Osmat\bin\osmat-runner.exe");
    let mut cmd_some = Command::new("node.exe");
    apply_hub_runner_supervision_env(&mut cmd_some, Some(&sidecar));
    let envs_some: HashMap<OsString, Option<OsString>> = cmd_some
        .get_envs()
        .map(|(k, v)| (k.to_os_string(), v.map(|val| val.to_os_string())))
        .collect();
    assert_eq!(
        envs_some.get(OsStr::new("OSMAT_RUNNER_SUPERVISED_BY_HOST")),
        Some(&Some(OsString::from("1")))
    );
    assert_eq!(
        envs_some.get(OsStr::new("OSMAT_AUTO_START_RUNNER")),
        Some(&Some(OsString::from("0")))
    );
    assert_eq!(
        envs_some.get(OsStr::new("OSMAT_RUNNER_BIN")),
        Some(&Some(sidecar.as_os_str().to_os_string()))
    );
    assert_eq!(
        envs_some.get(OsStr::new("OSMAT_AGENTHUB_RUNNER_BIN")),
        Some(&Some(sidecar.as_os_str().to_os_string()))
    );
}

#[test]
fn apply_local_hub_bind_env_pins_loopback_host_and_port() {
    use std::collections::HashMap;
    use std::ffi::{OsStr, OsString};

    let mut cmd_default = Command::new("node.exe");
    apply_local_hub_bind_env(&mut cmd_default);
    let envs_default: HashMap<OsString, Option<OsString>> = cmd_default
        .get_envs()
        .map(|(k, v)| (k.to_os_string(), v.map(|val| val.to_os_string())))
        .collect();
    assert_eq!(
        envs_default.get(OsStr::new("HOST")),
        Some(&Some(OsString::from("127.0.0.1")))
    );
    assert_eq!(
        envs_default.get(OsStr::new("PORT")),
        Some(&Some(OsString::from("4390")))
    );

    for (host, port) in [("0.0.0.0", "3999"), ("::1", "3999")] {
        let mut cmd = Command::new("node.exe");
        cmd.env("HOST", host).env("PORT", port);
        apply_local_hub_bind_env(&mut cmd);
        let envs: HashMap<OsString, Option<OsString>> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_os_string(), v.map(|val| val.to_os_string())))
            .collect();
        assert_eq!(
            envs.get(OsStr::new("HOST")),
            Some(&Some(OsString::from("127.0.0.1")))
        );
        assert_eq!(
            envs.get(OsStr::new("PORT")),
            Some(&Some(OsString::from("4390")))
        );
    }
}

#[test]
fn graceful_hub_exit_wait_matches_bounded_teardown_window() {
    assert_eq!(GRACEFUL_HUB_EXIT_WAIT_MS, 2_500);
    assert_eq!(GRACEFUL_HUB_EXIT_POLL_MS, 25);

    let mut checks = 0u32;
    let exited_early =
        wait_until_exited(Duration::from_millis(200), Duration::from_millis(5), || {
            checks += 1;
            checks >= 2
        });
    assert!(exited_early);
    assert_eq!(checks, 2);

    let timed_out = wait_until_exited(Duration::from_millis(15), Duration::from_millis(5), || {
        false
    });
    assert!(!timed_out);
}
