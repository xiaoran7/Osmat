// Author: Tanner
// Osmat — Unit tests for HTTP runner probing (extracted from process_probe.rs)

use super::probe_runner_http_api_status;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;
use std::time::Duration;

fn serve_bytes_once(
    payload: &'static [u8],
    delay_before_close_ms: u64,
) -> super::RunnerHttpStatusProbe {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 512];
            let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
            let _ = stream.read(&mut req);
            if !payload.is_empty() {
                let _ = stream.write_all(payload);
                let _ = stream.flush();
            }
            if delay_before_close_ms > 0 {
                thread::sleep(Duration::from_millis(delay_before_close_ms));
            }
        }
    });
    let probe = probe_runner_http_api_status(port, None, 150);
    let _ = srv.join();
    probe
}

#[test]
fn treats_read_timeout_without_non_http_data_as_probe_timeout() {
    let silent = serve_bytes_once(b"", 250);
    assert!(!silent.reachable);
    assert!(!silent.port_occupied_by_other);
    assert_eq!(silent.status_code, None);

    let partial_prefix = serve_bytes_once(b"HTTP/1.1", 250);
    assert!(!partial_prefix.reachable);
    assert!(!partial_prefix.port_occupied_by_other);
    assert_eq!(partial_prefix.status_code, None);

    let partial_headers = serve_bytes_once(b"HTTP/1.1 200 OK\r\n", 250);
    assert!(!partial_headers.reachable);
    assert!(!partial_headers.port_occupied_by_other);
    assert_eq!(partial_headers.status_code, Some(200));

    let partial_json_body = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"type\":\"sta",
        250,
    );
    assert!(!partial_json_body.reachable);
    assert!(!partial_json_body.port_occupied_by_other);
    assert_eq!(partial_json_body.status_code, Some(200));
}

#[test]
fn marks_immediate_close_and_short_non_http_banner_as_occupied() {
    let immediate_eof = serve_bytes_once(b"", 0);
    assert!(!immediate_eof.reachable);
    assert!(immediate_eof.port_occupied_by_other);
    assert_eq!(immediate_eof.status_code, None);

    let short_closed = serve_bytes_once(b"HELLO\r\n", 0);
    assert!(!short_closed.reachable);
    assert!(short_closed.port_occupied_by_other);
    assert_eq!(short_closed.status_code, None);

    let short_open_timeout = serve_bytes_once(b"HELLO\r\n", 250);
    assert!(!short_open_timeout.reachable);
    assert!(short_open_timeout.port_occupied_by_other);
    assert_eq!(short_open_timeout.status_code, None);
}

#[test]
fn classifies_daemon_starting_as_not_reachable_and_not_occupied() {
    let bare = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 49\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"daemon_starting\"}}",
        0,
    );
    assert!(!bare.reachable);
    assert!(bare.starting);
    assert!(!bare.port_occupied_by_other);
    assert_eq!(bare.status_code, Some(200));

    let enriched = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 78\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"daemon_starting\",\"remote_transport\":\"relay\"}}",
        0,
    );
    assert!(!enriched.reachable);
    assert!(enriched.starting);
    assert!(!enriched.port_occupied_by_other);
    assert_eq!(enriched.status_code, Some(200));
}

#[test]
fn expired_host_is_neither_ready_starting_nor_a_port_conflict() {
    let probe = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"host_not_running\",\"remote_transport\":\"relay\"}}",
        0,
    );
    assert!(!probe.reachable);
    assert!(!probe.starting);
    assert!(probe.host_not_running);
    assert!(!probe.port_occupied_by_other);
}

#[test]
fn keeps_other_errors_and_generic_json_occupied_and_genuine_status_reachable() {
    let other_err = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 45\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"other_err\"}}",
        0,
    );
    assert!(!other_err.reachable);
    assert!(other_err.port_occupied_by_other);

    let generic_ok = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
        0,
    );
    assert!(!generic_ok.reachable);
    assert!(generic_ok.port_occupied_by_other);

    let status = serve_bytes_once(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 54\r\n\r\n{\"type\":\"status\",\"result\":{\"host_generation\":\"gen-7\"}}",
        0,
    );
    assert!(status.reachable);
    assert!(!status.port_occupied_by_other);
    assert_eq!(status.host_generation.as_deref(), Some("gen-7"));
}
