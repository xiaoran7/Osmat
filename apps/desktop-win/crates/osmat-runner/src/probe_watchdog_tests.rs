// Author: Tanner
// Focused unit tests for authenticated runner HTTP probes, daemon_starting state, and stop guard.

use super::*;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

fn unique_test_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()))
}

fn spawn_auth_status_server(
    expected_token: &'static str,
    max_requests: usize,
    authed_body: Option<&'static str>,
    hang_on_authed_ms: u64,
) -> (u16, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        let expected_hdr = format!("Authorization: Bearer {expected_token}");
        for _ in 0..max_requests {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let mut req = [0u8; 1024];
            let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
            let n = stream.read(&mut req).unwrap_or(0);
            let req_str = String::from_utf8_lossy(&req[..n]);
            if !req_str.contains(&expected_hdr) {
                let body = r#"{"error":"unauthorized"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                continue;
            }
            if hang_on_authed_ms > 0 {
                thread::sleep(Duration::from_millis(hang_on_authed_ms));
                continue;
            }
            if let Some(body) = authed_body {
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        }
    });
    (port, handle)
}

#[test]
fn authenticated_probe_detects_deadlocked_daemon_and_unauthenticated_401() {
    let base = unique_test_dir("osmat-probe-deadlock");
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    fs::create_dir_all(&osmat_dir).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::write(osmat_dir.join("local-web.token"), "live-tok-1\n").unwrap();

    // Case 1A: Deadlocked daemon returns 401 without token, and hangs when authenticated.
    let (port, srv) = spawn_auth_status_server("live-tok-1", 2, None, 250);
    let unauthed = probe_runner_http_api_status(port, None, 150);
    assert!(!unauthed.reachable);
    assert!(!unauthed.starting);
    assert!(unauthed.unauthorized);
    assert!(!unauthed.port_occupied_by_other);
    assert_eq!(unauthed.status_code, Some(401));

    let authed_deadlock =
        probe_runner_http_api_status_with_tokens(port, &osmat_dir, &legacy_dir, 120);
    let _ = srv.join();
    assert!(!authed_deadlock.reachable);
    assert!(!authed_deadlock.starting);
    assert!(!authed_deadlock.port_occupied_by_other);
    assert_eq!(authed_deadlock.status_code, None);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn authenticated_probe_retries_candidate_tokens_and_distinguishes_starting_vs_ready() {
    let base = unique_test_dir("osmat-probe-tokens");
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    fs::create_dir_all(&osmat_dir).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::write(osmat_dir.join("local-web.token"), "stale-tok\n").unwrap();
    fs::write(legacy_dir.join("local-web.token"), "active-tok\n").unwrap();

    // Case 1B: First token gets 401, retry with second token gets 200 daemon_starting.
    let (port_start, srv_start) = spawn_auth_status_server(
        "active-tok",
        2,
        Some(r#"{"type":"error","result":{"code":"daemon_starting"}}"#),
        0,
    );
    let starting_probe =
        probe_runner_http_api_status_with_tokens(port_start, &osmat_dir, &legacy_dir, 300);
    let _ = srv_start.join();
    assert!(!starting_probe.reachable);
    assert!(starting_probe.starting);
    assert!(!starting_probe.port_occupied_by_other);
    assert_eq!(starting_probe.status_code, Some(200));

    // Ready case: retry with second token gets 200 status JSON.
    let (port_ready, srv_ready) = spawn_auth_status_server(
        "active-tok",
        2,
        Some(r#"{"type":"status","result":{"host_generation":"gen-42","remote_connected":true}}"#),
        0,
    );
    let ready_probe =
        probe_runner_http_api_status_with_tokens(port_ready, &osmat_dir, &legacy_dir, 300);
    let _ = srv_ready.join();
    assert!(ready_probe.reachable);
    assert!(!ready_probe.starting);
    assert!(!ready_probe.port_occupied_by_other);
    assert_eq!(ready_probe.status_code, Some(200));
    assert_eq!(ready_probe.host_generation.as_deref(), Some("gen-42"));
    assert_eq!(ready_probe.remote_connected, Some(true));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn resolve_runner_status_last_error_suppresses_and_clears_error_while_starting() {
    // Managed PID alive + daemon_starting -> no false unresponsive error
    let (starting_err, clear_starting) =
        resolve_runner_status_last_error(Some(100), false, true, false, "conflict", None);
    assert!(starting_err.is_none());
    assert!(!clear_starting);

    // Managed PID alive + daemon_starting clears a stale unresponsive error
    let (cleared_err, clear_stale) = resolve_runner_status_last_error(
        Some(100),
        false,
        true,
        false,
        "conflict",
        Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG.to_string()),
    );
    assert!(cleared_err.is_none());
    assert!(clear_stale);

    // Managed PID alive + neither reachable nor starting -> emits unresponsive error
    let (hung_err, clear_hung) =
        resolve_runner_status_last_error(Some(100), false, false, false, "conflict", None);
    assert_eq!(
        hung_err.as_deref(),
        Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG)
    );
    assert!(!clear_hung);
}

#[test]
fn auto_ensure_guard_respects_stop_requested_and_preserves_manual_override() {
    assert!(should_auto_ensure_runner_online(false, false, None, true));
    assert!(should_auto_ensure_runner_online(
        false,
        false,
        Some("1"),
        true
    ));

    // Manual stop must block wake/focus auto-ensure and leave flags untouched
    let shutting_down = AtomicBool::new(false);
    let stop_requested = AtomicBool::new(false);
    let watchdog_armed = AtomicBool::new(true);
    assert!(try_disarm_watchdog_for_stop(
        "managed_running",
        &stop_requested,
        &watchdog_armed
    ));
    assert!(!should_auto_ensure_runner_online(
        shutting_down.load(Ordering::SeqCst),
        stop_requested.load(Ordering::SeqCst),
        None,
        true,
    ));
    assert!(stop_requested.load(Ordering::SeqCst));
    assert!(!watchdog_armed.load(Ordering::SeqCst));

    // Shutdown, env override "0", and auto_start_with_osmat=false also block auto-ensure
    assert!(!should_auto_ensure_runner_online(true, false, None, true));
    assert!(!should_auto_ensure_runner_online(
        false,
        false,
        Some("0"),
        true
    ));
    assert!(!should_auto_ensure_runner_online(false, false, None, false));

    // Re-enabling auto-start clears stop_requested and re-allows auto-ensure
    assert!(try_clear_stop_on_auto_start(
        true,
        &shutting_down,
        &stop_requested
    ));
    assert!(should_auto_ensure_runner_online(
        shutting_down.load(Ordering::SeqCst),
        stop_requested.load(Ordering::SeqCst),
        None,
        true,
    ));
}

#[test]
fn auto_ensure_state_machine_aborts_when_manual_stop_arrives_during_status_probe() {
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct MockStatus {
        binary_found: bool,
        running: bool,
        state: &'static str,
    }

    for probed_running in [false, true] {
        let lock = std::sync::Mutex::new(());
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let watchdog_armed = AtomicBool::new(probed_running);
        let mut probe_calls = 0usize;
        let mut arm_calls = 0usize;
        let mut start_calls = 0usize;

        let (status, action) = run_auto_ensure_runner_online(
            &lock,
            || {
                should_auto_ensure_runner_online(
                    shutting_down.load(Ordering::SeqCst),
                    stop_requested.load(Ordering::SeqCst),
                    None,
                    true,
                )
            },
            || {
                probe_calls += 1;
                if probe_calls == 1 {
                    // Simulate concurrent user `stop_osmat_runner_interactive()` completing
                    // under `runner_lock` while `get_osmat_runner_status()` is in flight.
                    let _stop_guard = lock.lock().unwrap();
                    assert!(try_disarm_watchdog_for_stop(
                        "managed_running",
                        &stop_requested,
                        &watchdog_armed,
                    ));
                    MockStatus {
                        binary_found: true,
                        running: probed_running,
                        state: if probed_running {
                            "managed_running"
                        } else {
                            "stopped"
                        },
                    }
                } else {
                    MockStatus {
                        binary_found: true,
                        running: false,
                        state: "stopped",
                    }
                }
            },
            |s| (s.binary_found, s.running),
            || {
                arm_calls += 1;
                let _ = try_arm_watchdog_if_not_stopped(
                    &shutting_down,
                    &stop_requested,
                    &watchdog_armed,
                );
            },
            || {
                start_calls += 1;
                MockStatus {
                    binary_found: true,
                    running: true,
                    state: "managed_running",
                }
            },
        );

        assert_eq!(action, AutoEnsureAction::Skipped);
        assert_eq!(status.state, "stopped");
        assert!(!status.running);
        assert_eq!(
            arm_calls, 0,
            "auto-ensure must not arm watchdog after concurrent stop"
        );
        assert_eq!(
            start_calls, 0,
            "auto-ensure must not start runner after concurrent stop"
        );
        assert!(
            stop_requested.load(Ordering::SeqCst),
            "auto path must never clear manual stop"
        );
        assert!(
            !watchdog_armed.load(Ordering::SeqCst),
            "watchdog must remain disarmed"
        );
    }

    // Automatic arming helper must never clear `stop_requested` even if invoked directly
    let shutting_down = AtomicBool::new(false);
    let stop_requested = AtomicBool::new(true);
    let watchdog_armed = AtomicBool::new(false);
    assert!(!try_arm_watchdog_if_not_stopped(
        &shutting_down,
        &stop_requested,
        &watchdog_armed
    ));
    assert!(stop_requested.load(Ordering::SeqCst));
    assert!(!watchdog_armed.load(Ordering::SeqCst));
}

#[test]
fn auto_ensure_state_machine_aborts_when_pref_disabled_or_shutting_down_during_probe() {
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct MockStatus {
        binary_found: bool,
        running: bool,
    }

    let lock = std::sync::Mutex::new(());
    let shutting_down = AtomicBool::new(false);
    let auto_start_pref = AtomicBool::new(true);
    let mut probe_calls = 0usize;
    let mut start_calls = 0usize;

    let (_, action) = run_auto_ensure_runner_online(
        &lock,
        || {
            should_auto_ensure_runner_online(
                shutting_down.load(Ordering::SeqCst),
                false,
                None,
                auto_start_pref.load(Ordering::SeqCst),
            )
        },
        || {
            probe_calls += 1;
            if probe_calls == 1 {
                auto_start_pref.store(false, Ordering::SeqCst);
            }
            MockStatus {
                binary_found: true,
                running: false,
            }
        },
        |s| (s.binary_found, s.running),
        || {},
        || {
            start_calls += 1;
            MockStatus {
                binary_found: true,
                running: true,
            }
        },
    );
    assert_eq!(action, AutoEnsureAction::Skipped);
    assert_eq!(start_calls, 0);

    // Normal path when no stop/shutdown/disable happens during probe
    auto_start_pref.store(true, Ordering::SeqCst);
    let (_, started_action) = run_auto_ensure_runner_online(
        &lock,
        || {
            should_auto_ensure_runner_online(
                shutting_down.load(Ordering::SeqCst),
                false,
                None,
                auto_start_pref.load(Ordering::SeqCst),
            )
        },
        || MockStatus {
            binary_found: true,
            running: false,
        },
        |s| (s.binary_found, s.running),
        || {},
        || {
            start_calls += 1;
            MockStatus {
                binary_found: true,
                running: true,
            }
        },
    );
    assert_eq!(started_action, AutoEnsureAction::StartedRunner);
    assert_eq!(start_calls, 1);
}

#[test]
fn watchdog_starting_grace_allows_brief_startup_but_reaps_permanently_stuck_pid() {
    let t0 = std::time::Instant::now();
    let mut wd = RunnerWatchdogState::new(t0, 0);

    // 1. Brief startup within grace does not accumulate probe failures or trigger reap
    assert!(wd.record_managed_starting(100, t0));
    assert_eq!(wd.managed_probe_failures(), 0);
    assert_eq!(wd.poll_interval(), Duration::from_secs(5));

    assert!(wd.record_managed_starting(
        100,
        t0 + Duration::from_secs(MANAGED_STARTING_GRACE_SECS - 1)
    ));
    assert_eq!(wd.managed_probe_failures(), 0);

    // Becomes healthy -> clears starting grace tracking
    let _ = wd.record_healthy(t0 + Duration::from_secs(MANAGED_STARTING_GRACE_SECS), true);

    // 2. Previously healthy PID regresses into permanent `daemon_starting`:
    // gets one fresh bounded grace window, then expires and reaches reap threshold.
    let t_stuck = t0 + Duration::from_secs(120);
    assert!(wd.record_managed_starting(100, t_stuck));
    assert!(wd.record_managed_starting(100, t_stuck + Duration::from_secs(15)));
    assert_eq!(wd.managed_probe_failures(), 0);

    // Once grace expires (>= MANAGED_STARTING_GRACE_SECS), starting no longer suppresses failures
    let t_expired = t_stuck + Duration::from_secs(MANAGED_STARTING_GRACE_SECS);
    for step in 0..MANAGED_PROBE_FAILURE_THRESHOLD {
        let now = t_expired + Duration::from_secs(u64::from(step) * 5);
        assert!(
            !wd.record_managed_starting(100, now),
            "expired starting grace must fall through to probe failure"
        );
        let reached_threshold = wd.record_managed_probe_failure();
        assert_eq!(
            reached_threshold,
            step + 1 == MANAGED_PROBE_FAILURE_THRESHOLD
        );
    }

    // Lock-held confirm still observing `starting` for the same PID must NOT suppress reap
    let t_confirm = t_expired + Duration::from_secs(20);
    assert!(
        !wd.record_managed_starting(100, t_confirm),
        "confirm.starting after grace expiry must not reset failure count or block reap"
    );

    // 3. A newly spawned PID gets its own fresh starting grace window
    assert!(wd.record_managed_starting(200, t_confirm));
    assert_eq!(wd.managed_probe_failures(), 0);
}

fn serve_raw_http_once(response: &'static str) -> RunnerHttpStatusProbe {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 512];
            let _ = stream.set_read_timeout(Some(Duration::from_millis(150)));
            let _ = stream.read(&mut req);
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        }
    });
    let probe = probe_runner_http_api_status(port, None, 300);
    let _ = srv.join();
    probe
}

#[test]
fn runner_auth_error_401_and_403_sets_unauthorized_and_non_runner_401_marks_occupied() {
    let p401 = serve_raw_http_once(
        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 24\r\n\r\n{\"error\":\"unauthorized\"}",
    );
    assert!(p401.unauthorized);
    assert!(!p401.reachable);
    assert!(!p401.starting);
    assert!(!p401.port_occupied_by_other);
    assert_eq!(p401.status_code, Some(401));

    let p403 = serve_raw_http_once(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 25\r\n\r\n{\"error\":\"csrf_required\"}",
    );
    assert!(p403.unauthorized);
    assert!(!p403.reachable);
    assert!(!p403.port_occupied_by_other);
    assert_eq!(p403.status_code, Some(403));

    let foreign_401 = serve_raw_http_once(
        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 21\r\n\r\n{\"error\":\"other_app\"}",
    );
    assert!(!foreign_401.unauthorized);
    assert!(foreign_401.port_occupied_by_other);
}

#[test]
fn live_probe_unmasks_port_conflict_with_other_runner_pid_and_classifies_401() {
    let other_runner = DetectedRunnerProcess {
        pid: 4242,
        name: "osmat-runner.exe".to_string(),
        exe_path: "C:\\Osmat\\osmat-runner.exe".to_string(),
        kind: "osmat-runner".to_string(),
    };
    let live_conflict = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe {
            port_occupied_by_other: true,
            ..RunnerHttpStatusProbe::default()
        },
        vec![other_runner],
        Vec::new(),
    );
    assert!(live_conflict.port_occupied_by_other);
    assert_eq!(live_conflict.running_pid, Some(4242));
    assert_eq!(
        classify_runner_lifecycle_state(
            None,
            live_conflict.http_reachable,
            live_conflict.http_unauthorized,
            live_conflict.running_pid,
            live_conflict.port_occupied_by_other,
            true,
        ),
        "stopped"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, Some(4242), true, false),
        "binary_missing"
    );

    let live_401 = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe {
            unauthorized: true,
            status_code: Some(401),
            ..RunnerHttpStatusProbe::default()
        },
        Vec::new(),
        Vec::new(),
    );
    assert!(live_401.http_unauthorized);
    assert!(!live_401.port_occupied_by_other);
    assert_eq!(live_401.running_kind, "unknown");
    assert_eq!(
        classify_runner_lifecycle_state(
            None,
            live_401.http_reachable,
            live_401.http_unauthorized,
            live_401.running_pid,
            live_401.port_occupied_by_other,
            true,
        ),
        "external_running"
    );
}

#[test]
fn takeover_preconditions_abort_on_port_conflict_and_non_legacy_occupants() {
    let legacy = DetectedRunnerProcess {
        pid: 1001,
        name: "agenthub-runner.exe".to_string(),
        exe_path: "C:\\Legacy\\agenthub-runner.exe".to_string(),
        kind: "legacy-agenthub-runner".to_string(),
    };
    let modern = DetectedRunnerProcess {
        pid: 2002,
        name: "osmat-runner.exe".to_string(),
        exe_path: "C:\\Osmat\\osmat-runner.exe".to_string(),
        kind: "osmat-runner".to_string(),
    };

    let conflict_live = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe {
            port_occupied_by_other: true,
            ..RunnerHttpStatusProbe::default()
        },
        vec![legacy.clone()],
        Vec::new(),
    );
    let err = validate_legacy_takeover_preconditions(&conflict_live).unwrap_err();
    assert_eq!(err.0, "RUNNER_PORT_CONFLICT");

    let mixed_live = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe {
            reachable: true,
            ..RunnerHttpStatusProbe::default()
        },
        vec![legacy.clone(), modern],
        Vec::new(),
    );
    let err_mixed = validate_legacy_takeover_preconditions(&mixed_live).unwrap_err();
    assert_eq!(err_mixed.0, "NON_LEGACY_PORT_OCCUPANT");

    for http in [
        RunnerHttpStatusProbe {
            host_not_running: true,
            ..RunnerHttpStatusProbe::default()
        },
        RunnerHttpStatusProbe {
            reachable: true,
            ..RunnerHttpStatusProbe::default()
        },
        RunnerHttpStatusProbe {
            starting: true,
            ..RunnerHttpStatusProbe::default()
        },
        RunnerHttpStatusProbe {
            unauthorized: true,
            ..RunnerHttpStatusProbe::default()
        },
    ] {
        let unseen = build_local_runner_live_probe(4200, http, Vec::new(), Vec::new());
        let err_unseen = validate_legacy_takeover_preconditions(&unseen).unwrap_err();
        assert_eq!(err_unseen.0, "NON_LEGACY_PORT_OCCUPANT");
    }

    let ok_live = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe {
            reachable: true,
            ..RunnerHttpStatusProbe::default()
        },
        vec![legacy.clone()],
        Vec::new(),
    );
    assert_eq!(
        validate_legacy_takeover_preconditions(&ok_live).unwrap(),
        vec![legacy]
    );
}

#[test]
fn doctor_ok_turns_false_on_port_conflict_or_duplicate_runners() {
    let clean = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe::default(),
        Vec::new(),
        Vec::new(),
    );
    assert!(compute_osmat_runner_doctor_ok(true, true, &clean));

    let conflict = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe {
            port_occupied_by_other: true,
            ..RunnerHttpStatusProbe::default()
        },
        Vec::new(),
        Vec::new(),
    );
    assert!(!compute_osmat_runner_doctor_ok(true, true, &conflict));

    let dup_procs = vec![
        DetectedRunnerProcess {
            pid: 10,
            name: "osmat-runner.exe".to_string(),
            exe_path: "C:\\a\\osmat-runner.exe".to_string(),
            kind: "osmat-runner".to_string(),
        },
        DetectedRunnerProcess {
            pid: 20,
            name: "agenthub-runner.exe".to_string(),
            exe_path: "C:\\b\\agenthub-runner.exe".to_string(),
            kind: "legacy-agenthub-runner".to_string(),
        },
    ];
    let duplicate = build_local_runner_live_probe(
        4200,
        RunnerHttpStatusProbe::default(),
        dup_procs,
        Vec::new(),
    );
    assert!(duplicate.duplicate_runners_detected);
    assert!(!compute_osmat_runner_doctor_ok(true, true, &duplicate));
}
