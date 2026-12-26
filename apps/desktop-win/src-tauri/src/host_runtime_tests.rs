// Author: Tanner
// Unit tests for host_runtime hub candidate gating and /v1/health version validation.

use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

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
