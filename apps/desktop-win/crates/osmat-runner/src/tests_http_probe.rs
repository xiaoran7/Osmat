// Author: Tanner
// Osmat Native Runner Core — HTTP Probe Unit Tests

use super::*;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;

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
            let payload =
                r#"{"ok":true,"provider":"osmat","count":3,"sessions":[{"title":"中文会话"}]}"#
                    .as_bytes();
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
    let ep = discovery::resolve_local_hub_endpoint_with(None, None, None, None, &base)
        .expect("runtime file endpoint should resolve");
    let probe = discovery::probe_local_osmat_hub_sessions_at(&ep, 500);
    let _ = srv.join();
    assert!(probe.hub_reachable);
    assert_eq!(probe.session_count, 3);

    // 1b. Explicit OSMAT_LOCAL_HUB_URL on another port must NOT send runtime file token
    let listener_other = TcpListener::bind("127.0.0.1:0").unwrap();
    let port_other = listener_other.local_addr().unwrap().port();
    let srv_other = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener_other.accept() {
            let mut req = [0u8; 1024];
            let n = stream.read(&mut req).unwrap_or(0);
            let req_str = String::from_utf8_lossy(&req[..n]);
            assert!(!req_str.contains("X-Osmat-Token:"));
            let body = r#"{"ok":true,"count":1}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let ep_other = discovery::resolve_local_hub_endpoint_with(
        Some(&format!("http://127.0.0.1:{port_other}")),
        None,
        None,
        None,
        &base,
    )
    .expect("explicit other port should resolve");
    assert_eq!(ep_other.token, None);
    let probe_other = discovery::probe_local_osmat_hub_sessions_at(&ep_other, 500);
    let _ = srv_other.join();
    assert!(probe_other.hub_reachable);
    assert_eq!(probe_other.session_count, 1);

    // 1c. localhost URL falls back to [::1] when Hub only listens on IPv6 loopback
    if let Ok(listener_v6) = TcpListener::bind("[::1]:0") {
        let port_v6 = listener_v6.local_addr().unwrap().port();
        let srv_v6 = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener_v6.accept() {
                let mut req = [0u8; 512];
                let _ = stream.read(&mut req);
                let body = r#"{"ok":true,"count":2}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let ep_v6 = discovery::resolve_local_hub_endpoint_with(
            Some(&format!("http://localhost:{port_v6}")),
            None,
            None,
            None,
            &base,
        )
        .expect("localhost URL should resolve");
        let probe_v6 = discovery::probe_local_osmat_hub_sessions_at(&ep_v6, 500);
        let _ = srv_v6.join();
        assert!(probe_v6.hub_reachable);
        assert_eq!(probe_v6.session_count, 2);
    }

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
            let body =
                format!(r#"{{"ok":true,"count":7,"sessions":[{{"id":"s1","title":"{pad}"}}]}}"#);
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
    assert!(!runner_401.reachable);
    assert!(!runner_401.starting);
    assert!(!runner_401.port_occupied_by_other);

    let runner_403 = serve_once(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 25\r\n\r\n{\"error\":\"csrf_required\"}",
    );
    assert!(!runner_403.reachable);
    assert!(!runner_403.starting);
    assert!(!runner_403.port_occupied_by_other);

    let runner_200 = serve_once(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 54\r\n\r\n{\"type\":\"status\",\"result\":{\"host_generation\":\"gen-1\"}}",
    );
    assert!(runner_200.reachable);
    assert!(!runner_200.port_occupied_by_other);
    assert_eq!(runner_200.host_generation.as_deref(), Some("gen-1"));
}
