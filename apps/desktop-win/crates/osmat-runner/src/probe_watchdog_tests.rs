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
