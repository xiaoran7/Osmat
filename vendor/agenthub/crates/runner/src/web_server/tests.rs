use super::*;
use crate::daemon_protocol::DaemonResponse;

struct MockHandler;

impl DaemonRequestHandler for MockHandler {
    fn handle(&self, request: DaemonRequest) -> DaemonResponse {
        match request {
            DaemonRequest::GetStatus => DaemonResponse::Status {
                host_generation: "test-gen-123".into(),
                workspaces: vec![PathBuf::from("/test/workspace")],
                remote_enabled: true,
                remote_connected: false,
            },
            _ => DaemonResponse::Error {
                code: "not_implemented".into(),
            },
        }
    }
}

#[test]
fn index_html_stamps_layout_once_and_versions_assets() {
    let html = render_index_html(4321, "test-csrf");
    let marker = r#"<script id="app-layout-data" type="application/json">{"#;
    let stamped = html.find(marker).expect("stamped layout data tag");
    assert_eq!(html.matches(marker).count(), 1);
    assert!(
        !html.contains("<script>"),
        "index html must not contain inline executable <script> tags"
    );
    let script_tag = html
        .find("/dashboard.js?v=")
        .expect("external dashboard script");
    assert!(stamped < script_tag);
    assert!(html.contains(r#""webPort":4321"#));
    assert!(!html.contains("__ASSETS_VERSION__"));
    assert!(html.contains(&format!("/dashboard.css?v={ASSETS_VERSION}")));
    assert!(html.contains(&format!("/dashboard.js?v={ASSETS_VERSION}")));
    // a real JSON object, not a fragment the page has to repair
    let json = app_layout_json(4321, "test-csrf");
    let parsed: serde_json::Value = serde_json::from_str(&json).expect("layout json");
    assert_eq!(parsed["webPort"], 4321);
    assert_eq!(parsed["csrfToken"], "test-csrf");
}

#[test]
fn only_the_consoles_own_origin_may_drive_the_daemon() {
    // a CLI, the tray, a probe: no Origin at all
    assert!(origin_allowed(None, Some("127.0.0.1:4200")));
    assert!(origin_allowed(None, None));
    // the console the daemon serves itself
    assert!(origin_allowed(
        Some("http://127.0.0.1:4200"),
        Some("127.0.0.1:4200")
    ));
    assert!(origin_allowed(
        Some("http://localhost:4200/"),
        Some("localhost:4200")
    ));
    // any other page, including one on a loopback port of its own
    assert!(!origin_allowed(
        Some("http://evil.example"),
        Some("127.0.0.1:4200")
    ));
    assert!(!origin_allowed(
        Some("http://127.0.0.1:3000"),
        Some("127.0.0.1:4200")
    ));
    assert!(!origin_allowed(
        Some("https://127.0.0.1:4200"),
        Some("127.0.0.1:4200")
    ));
    // an Origin without a Host cannot be matched to this daemon
    assert!(!origin_allowed(Some("http://127.0.0.1:4200"), None));
    // "null" is what a sandboxed frame and a file:// page send
    assert!(!origin_allowed(Some("null"), Some("127.0.0.1:4200")));
}

#[test]
fn test_parse_path_and_query() {
    let (path, query) = parse_path_and_query("/api/events?after=10&limit=50");
    assert_eq!(path, "/api/events");
    assert_eq!(query.get("after").map(String::as_str), Some("10"));
    assert_eq!(query.get("limit").map(String::as_str), Some("50"));

    let (conv_path, conv_query) =
        parse_path_and_query("/api/conversation?session_id=foo%2Fbar+baz%3A1&agent=claude");
    assert_eq!(conv_path, "/api/conversation");
    assert_eq!(
        conv_query.get("session_id").map(String::as_str),
        Some("foo/bar baz:1")
    );

    let (path_plain, query_empty) = parse_path_and_query("/api/status");
    assert_eq!(path_plain, "/api/status");
    assert!(query_empty.is_empty());
}

const TEST_AUTH_TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn test_web_config(port: u16, token: Option<&str>) -> (tempfile::TempDir, WebServerConfig) {
    let dir = tempfile::tempdir().expect("tempdir for web server test");
    let cfg = WebServerConfig {
        port,
        open_browser: false,
        enable_tray: false,
        identity_path: dir.path().join("runner-identity.json"),
        auth_token: token.map(str::to_owned),
    };
    (dir, cfg)
}

fn bearer_header() -> String {
    format!("Bearer {TEST_AUTH_TOKEN}")
}

fn extract_csrf_from_root(root_html: &str) -> String {
    let marker = r#"<script id="app-layout-data" type="application/json">"#;
    let start = root_html.find(marker).expect("AppLayout in html") + marker.len();
    let end = root_html[start..].find("</script>").expect("end script") + start;
    let parsed: serde_json::Value =
        serde_json::from_str(&root_html[start..end]).expect("valid AppLayout json");
    parsed["csrfToken"]
        .as_str()
        .expect("csrfToken present")
        .to_string()
}

#[test]
fn test_web_server_serves_html_and_api() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));

    let bound_port = serve(config, handler, stopped.clone()).expect("server should bind");
    let bearer = bearer_header();

    // 测试请求 /api/status
    let url = format!("http://127.0.0.1:{}/api/status", bound_port);
    let resp = ureq::get(&url)
        .header("Authorization", &bearer)
        .call()
        .expect("should connect to web server");
    assert_eq!(resp.status().as_u16(), 200);

    // 测试请求 / 返回内置 HTML
    let root_url = format!("http://127.0.0.1:{}/", bound_port);
    let mut root_resp = ureq::get(&root_url)
        .header("Authorization", &bearer)
        .call()
        .expect("should connect to root html");
    assert_eq!(root_resp.status().as_u16(), 200);
    let root_html = root_resp.body_mut().read_to_string().unwrap();
    let csrf = extract_csrf_from_root(&root_html);

    // 测试 GET /api/capabilities
    let cap_url = format!("http://127.0.0.1:{}/api/capabilities", bound_port);
    let cap_resp = ureq::get(&cap_url)
        .header("Authorization", &bearer)
        .call()
        .expect("should connect to /api/capabilities");
    assert_eq!(cap_resp.status().as_u16(), 200);

    // 测试 POST /api/capabilities/sync (需携带鉴权 + CSRF + JSON Content-Type)
    let sync_url = format!("http://127.0.0.1:{}/api/capabilities/sync", bound_port);
    let sync_resp = ureq::post(&sync_url)
        .header("Authorization", &bearer)
        .header("X-AgentHub-Csrf", &csrf)
        .content_type("application/json")
        .send("{}")
        .expect("should connect to /api/capabilities/sync");
    assert_eq!(sync_resp.status().as_u16(), 200);

    stopped.store(true, Ordering::Relaxed);
}

/// The change stream is the console's only long connection. It must
/// answer with `text/event-stream`, send its opening frame at once, and
/// deliver a `change` frame when the daemon publishes — without waiting
/// for a poll.
#[test]
fn the_change_stream_answers_with_events_and_follows_publishes() {
    use std::io::{BufRead, BufReader, Write as _};

    let stopped = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));
    let port = serve(config, handler, stopped.clone()).expect("server should bind");

    let mut stream =
        std::net::TcpStream::connect(format!("127.0.0.1:{port}")).expect("connect to the stream");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(
        stream,
        "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: {}\r\n\r\n",
        bearer_header()
    )
    .unwrap();

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let mut headers = String::new();
    loop {
        line.clear();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" || line.is_empty() {
            break;
        }
        headers.push_str(&line);
    }
    assert!(
        headers.starts_with("HTTP/1.1 200"),
        "stream must answer 200: {headers}"
    );
    assert!(
        headers
            .to_lowercase()
            .contains("content-type: text/event-stream"),
        "stream must be an event stream: {headers}"
    );

    // The opening `ready` frame names the version the page should start
    // from, so a page that only just connected has nothing to re-read.
    let mut opening = String::new();
    for _ in 0..6 {
        line.clear();
        reader.read_line(&mut line).unwrap();
        opening.push_str(&line);
        if line.starts_with("data:") {
            break;
        }
    }
    assert!(
        opening.contains("event: ready"),
        "first frame is ready: {opening}"
    );

    crate::live::publish();
    let mut change = String::new();
    for _ in 0..8 {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(error) => panic!("stream closed before a change frame: {error}"),
        }
        change.push_str(&line);
        if line.starts_with("data:") && change.contains("event: change") {
            break;
        }
    }
    assert!(
        change.contains("event: change"),
        "a publish must reach the stream at once: {change}"
    );

    stopped.store(true, Ordering::Relaxed);
}

/// A page on another origin must not be able to drive the daemon, and the
/// gate has to sit before the body is read: a drive-by `POST` is refused
/// whatever it asks for. Requests with no `Origin` (the tray, a CLI) are
/// still served, and so is the console's own origin.
#[test]
fn a_foreign_origin_cannot_post_to_the_daemon() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));
    let port = serve(config, handler, stopped.clone()).expect("server should bind");
    let url = format!("http://127.0.0.1:{}/api/capabilities/sync", port);
    let bearer = bearer_header();

    let agent = ureq::Agent::config_builder()
        .max_idle_connections(0)
        .build()
        .new_agent();

    let foreign = agent
        .post(&url)
        .header("Origin", "https://evil.example")
        .send_empty();
    let refused = match foreign {
        Err(ureq::Error::StatusCode(code)) => code,
        Ok(resp) => resp.status().as_u16(),
        Err(other) => panic!("unexpected transport error: {other}"),
    };
    assert_eq!(refused, 403, "another page may not drive the daemon");

    // a sandboxed frame or a file:// page sends the literal "null"
    let nulled = agent.post(&url).header("Origin", "null").send_empty();
    let code = match nulled {
        Err(ureq::Error::StatusCode(code)) => code,
        Ok(resp) => resp.status().as_u16(),
        Err(other) => panic!("unexpected transport error: {other}"),
    };
    assert_eq!(code, 403, "\"null\" is not this console");

    let root_html = agent
        .get(&format!("http://127.0.0.1:{port}/"))
        .header("Authorization", &bearer)
        .call()
        .unwrap()
        .body_mut()
        .read_to_string()
        .unwrap();
    let csrf = extract_csrf_from_root(&root_html);

    // the console's own origin, and a caller that sends no origin at all (with auth + CSRF + JSON)
    for origin in [Some(format!("http://127.0.0.1:{port}")), None] {
        let mut req = agent
            .post(&url)
            .header("Authorization", &bearer)
            .header("X-AgentHub-Csrf", &csrf)
            .content_type("application/json");
        if let Some(origin) = origin {
            req = req.header("Origin", &origin);
        }
        let resp = req.send("{}").expect("the console and the tray are served");
        assert_eq!(resp.status().as_u16(), 200);
    }

    // Missing CSRF token or wrong Content-Type must be rejected before routing
    let missing_csrf = agent
        .post(&url)
        .header("Authorization", &bearer)
        .header("Origin", &format!("http://127.0.0.1:{port}"))
        .content_type("application/json")
        .send("{}");
    assert!(matches!(missing_csrf, Err(ureq::Error::StatusCode(403))));

    let wrong_ct = agent
        .post(&url)
        .header("Authorization", &bearer)
        .header("Origin", &format!("http://127.0.0.1:{port}"))
        .header("X-AgentHub-Csrf", &csrf)
        .content_type("text/plain")
        .send("{}");
    assert!(matches!(wrong_ct, Err(ureq::Error::StatusCode(415))));

    // DNS rebinding Host or cross-site Sec-Fetch-Site must be blocked
    let rebind_host = agent
        .get(&format!("http://127.0.0.1:{port}/api/status"))
        .header("Authorization", &bearer)
        .header("Host", "evil.example:4200")
        .call();
    assert!(matches!(rebind_host, Err(ureq::Error::StatusCode(403))));

    let cross_fetch = agent
        .get(&format!("http://127.0.0.1:{port}/api/status"))
        .header("Authorization", &bearer)
        .header("Sec-Fetch-Site", "cross-site")
        .call();
    assert!(matches!(cross_fetch, Err(ureq::Error::StatusCode(403))));

    // no response hands a foreign page a grant to skip the check next time
    let resp = agent
        .get(&format!("http://127.0.0.1:{port}/api/status"))
        .header("Origin", "https://evil.example")
        .call();
    if let Ok(resp) = resp {
        assert!(
            resp.headers().get("access-control-allow-origin").is_none(),
            "no CORS grant may be sent"
        );
    }

    stopped.store(true, Ordering::Relaxed);
}

#[test]
fn plugin_routes_expose_local_state_and_validate_inputs() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));
    let port = serve(config, handler, stopped.clone()).expect("server should bind");
    let agent = ureq::Agent::new_with_defaults();
    let bearer = bearer_header();

    let list_resp: serde_json::Value = agent
        .get(&format!("http://127.0.0.1:{port}/api/plugins"))
        .header("Authorization", &bearer)
        .call()
        .expect("/api/plugins should respond")
        .body_mut()
        .read_json()
        .expect("json response");
    assert_eq!(list_resp["ok"], true);
    assert!(list_resp["plugins"].is_array());
    assert!(list_resp["registry_url"].is_string());

    let missing_icon = agent
        .get(&format!(
            "http://127.0.0.1:{port}/api/plugins/icon/nonexistent-plugin"
        ))
        .header("Authorization", &bearer)
        .call();
    assert!(matches!(missing_icon, Err(ureq::Error::StatusCode(404))));

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind header check");
    let check_port = listener.local_addr().unwrap().port();
    let h = thread::spawn(move || {
        let (mut srv, _) = listener.accept().unwrap();
        super::http_io::send_sandboxed_response(
            &mut srv,
            200,
            "OK",
            "image/svg+xml",
            b"<svg/>",
            None,
        )
        .unwrap();
    });
    let mut cli = TcpStream::connect(("127.0.0.1", check_port)).unwrap();
    let mut raw_http = String::new();
    cli.read_to_string(&mut raw_http).unwrap();
    h.join().unwrap();
    assert!(
        raw_http.contains("Content-Security-Policy: default-src 'none'; sandbox"),
        "expected sandbox CSP header, got: {raw_http}"
    );

    stopped.store(true, Ordering::Relaxed);
}

#[test]
fn oversized_content_length_returns_413_without_oom() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));
    let port = serve(config, handler, stopped.clone()).expect("server should bind");

    let mut conn = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    conn.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    conn.write_all(
        b"POST /api/capabilities/sync HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 99999999999\r\n\r\n",
    )
    .unwrap();
    conn.flush().unwrap();

    let mut resp = String::new();
    conn.read_to_string(&mut resp).unwrap();
    assert!(
        resp.starts_with("HTTP/1.1 413"),
        "expected 413 Payload Too Large, got: {resp}"
    );

    let mut long_hdr = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    long_hdr
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let huge = "A".repeat(MAX_HTTP_LINE_BYTES + 128);
    let long_req = format!("GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Huge: {huge}\r\n\r\n");
    if let Err(err) = long_hdr.write_all(long_req.as_bytes()) {
        assert!(
            matches!(
                err.kind(),
                std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
            ),
            "unexpected write error: {err}"
        );
    }
    let _ = long_hdr.flush();
    let mut resp2 = String::new();
    if let Err(err) = long_hdr.read_to_string(&mut resp2) {
        assert_eq!(
            err.kind(),
            std::io::ErrorKind::ConnectionReset,
            "unexpected read error: {err}"
        );
    }
    assert!(
        resp2.starts_with("HTTP/1.1 431"),
        "expected 431 Request Header Fields Too Large, got: {resp2}"
    );

    stopped.store(true, Ordering::Relaxed);
}

#[test]
fn cursor_paginated_events_endpoint_returns_json_instead_of_sse() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler: Arc<dyn DaemonRequestHandler> = Arc::new(|request| match request {
        DaemonRequest::GetEvents { after_cursor, .. } => {
            DaemonResponse::Events(crate::remote_journal::EventsAfter::Events {
                events: vec![],
                cursor: after_cursor,
            })
        }
        _ => DaemonResponse::Error {
            code: "not_implemented".into(),
        },
    });
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));
    let port = serve(config, handler, stopped.clone()).expect("server should bind");
    let agent = ureq::Agent::new_with_defaults();

    let mut resp = agent
        .get(&format!(
            "http://127.0.0.1:{port}/api/events?after=42&limit=10"
        ))
        .header("Authorization", &bearer_header())
        .header("Accept", "application/json")
        .call()
        .expect("cursor events request should succeed");
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        content_type.contains("application/json"),
        "expected json response, got content-type: {content_type}"
    );
    let body: serde_json::Value = resp.body_mut().read_json().expect("valid json");
    assert_eq!(body["type"], "events");
    assert_eq!(body["result"]["cursor"], 42);

    stopped.store(true, Ordering::Relaxed);
}
#[test]
fn dashboard_cache_clears_ghost_sessions_once_store_is_ready_and_empty() {
    let has_session = Arc::new(AtomicBool::new(true));
    let flag = Arc::clone(&has_session);
    let handler: Arc<dyn DaemonRequestHandler> = Arc::new(move |request| match request {
        DaemonRequest::Discover => {
            if flag.load(Ordering::Relaxed) {
                DaemonResponse::Discovery(json!({
                    "candidates": [{
                        "provider_session_id": "claude_ghost-1",
                        "provider": "claude_code",
                        "workspace_path": "/tmp/ws"
                    }]
                }))
            } else {
                DaemonResponse::Discovery(json!({ "candidates": [] }))
            }
        }
        DaemonRequest::GetStatus => DaemonResponse::Status {
            host_generation: "gen-1".into(),
            workspaces: vec![],
            remote_enabled: false,
            remote_connected: false,
        },
        _ => DaemonResponse::Error {
            code: "not_implemented".into(),
        },
    });
    let identity = crate::device_name::default_identity_path();
    let cache = RwLock::new(None);

    let (bytes1, _) =
        build_cached_dashboard_payload_with_store_ready(&handler, 44299, &identity, true, &cache);
    let v1: serde_json::Value = serde_json::from_slice(&bytes1).unwrap();
    assert_eq!(v1["stats"]["total_sessions"], 1);

    // Delete last session; while store is still loading, previous cached session is kept.
    has_session.store(false, Ordering::Relaxed);
    let (bytes_loading, _) =
        build_cached_dashboard_payload_with_store_ready(&handler, 44298, &identity, false, &cache);
    let v_loading: serde_json::Value = serde_json::from_slice(&bytes_loading).unwrap();
    assert_eq!(v_loading["stats"]["total_sessions"], 1);
    assert_eq!(v_loading["sessions_loading"], true);

    // Once store is ready and returns 0 sessions, cache must clear and serve empty list.
    let (bytes2, _) =
        build_cached_dashboard_payload_with_store_ready(&handler, 44297, &identity, true, &cache);
    let v2: serde_json::Value = serde_json::from_slice(&bytes2).unwrap();
    assert_eq!(v2["stats"]["total_sessions"], 0);
    assert!(v2["sessions"].as_array().unwrap().is_empty());
}

#[test]
fn http_server_rejects_duplicate_security_headers_and_enforces_slowloris_deadline() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler: Arc<dyn DaemonRequestHandler> = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(0, Some(TEST_AUTH_TOKEN));
    let port = serve(config, handler, stopped.clone()).expect("server should bind");

    // Duplicate `Host` header must be rejected with 400 Bad Request.
    let mut dup = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    dup.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    write!(
        dup,
        "GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nHost: evil.example\r\n\r\n"
    )
    .unwrap();
    dup.flush().unwrap();
    let mut resp = String::new();
    dup.read_to_string(&mut resp).unwrap();
    assert!(
        resp.starts_with("HTTP/1.1 400"),
        "expected 400 on duplicate Host header, got: {resp}"
    );

    // Non-empty Transfer-Encoding must be rejected with 501 Not Implemented.
    let mut te = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    te.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    write!(
        te,
        "POST /api/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: chunked\r\n\r\n"
    )
    .unwrap();
    te.flush().unwrap();
    let mut resp_te = String::new();
    te.read_to_string(&mut resp_te).unwrap();
    assert!(
        resp_te.starts_with("HTTP/1.1 501"),
        "expected 501 on Transfer-Encoding, got: {resp_te}"
    );

    stopped.store(true, Ordering::Relaxed);

    // Slowloris deadline check directly on `read_bounded_line`: trickle bytes slower than deadline.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let client_thread = std::thread::spawn(move || {
        let mut c = TcpStream::connect(addr).unwrap();
        let _ = c.write_all(b"GET ");
        let _ = c.flush();
        std::thread::sleep(Duration::from_millis(80));
        let _ = c.write_all(b"/slow ");
        let _ = c.flush();
        std::thread::sleep(Duration::from_millis(300));
    });
    let (server_stream, _) = listener.accept().unwrap();
    let mut reader = BufReader::new(server_stream);
    let start = Instant::now();
    let err = read_bounded_line(
        &mut reader,
        MAX_HTTP_LINE_BYTES,
        Instant::now() + Duration::from_millis(160),
    )
    .expect_err("slowloris request line must time out at cumulative deadline");
    assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    assert!(start.elapsed() < Duration::from_secs(2));
    let _ = client_thread.join();
}

#[test]
fn unauthenticated_requests_are_rejected_and_root_hides_csrf() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler: Arc<dyn DaemonRequestHandler> = Arc::new(MockHandler);
    let (tmp, config) = test_web_config(0, None);
    let port = serve(config, handler, stopped.clone()).expect("server should bind");

    let token_path = tmp.path().join("local-web.token");
    let persisted = std::fs::read_to_string(&token_path)
        .expect("local-web.token should be written beside identity_path");
    assert_eq!(persisted.trim().len(), 64);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&token_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "local-web.token must be 0600 on Unix");
    }

    let agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .new_agent();

    for path in [
        "/api/status",
        "/api/conversation?session_id=abc&agent=claude",
        "/api/events",
    ] {
        let mut res = agent
            .get(&format!("http://127.0.0.1:{port}{path}"))
            .call()
            .unwrap();
        assert_eq!(
            res.status().as_u16(),
            401,
            "{path} must return 401 without auth"
        );
        let json_body: serde_json::Value = res.body_mut().read_json().unwrap();
        assert_eq!(json_body["error"], "unauthorized");
    }

    let mut shutdown_res = agent
        .post(&format!("http://127.0.0.1:{port}/api/shutdown"))
        .content_type("application/json")
        .send("{}")
        .unwrap();
    assert_eq!(shutdown_res.status().as_u16(), 401);
    let shutdown_json: serde_json::Value = shutdown_res.body_mut().read_json().unwrap();
    assert_eq!(shutdown_json["error"], "unauthorized");
    assert!(
        !stopped.load(Ordering::Relaxed),
        "unauthenticated shutdown must not stop daemon"
    );

    let mut root_res = agent
        .get(&format!("http://127.0.0.1:{port}/"))
        .call()
        .unwrap();
    assert_eq!(root_res.status().as_u16(), 200);
    let root_body = root_res.body_mut().read_to_string().unwrap();
    assert!(
        !root_body.contains("csrfToken") && !root_body.contains("app-layout-data"),
        "unauthenticated GET / must never leak csrfToken or dashboard layout"
    );
    assert!(root_body.contains("local-web.token"));
    assert!(root_body.contains("/auth/unlock"));

    // Static icons and stylesheets remain accessible for the unlock page & browser chrome.
    for asset in ["/favicon.ico", "/icon.svg", "/dashboard.css"] {
        let res = agent
            .get(&format!("http://127.0.0.1:{port}{asset}"))
            .call()
            .unwrap();
        assert_eq!(
            res.status().as_u16(),
            200,
            "static asset {asset} should return 200"
        );
    }

    stopped.store(true, Ordering::Relaxed);
}

#[test]
fn bootstrap_and_unlock_set_strict_httponly_cookie_for_console_and_api() {
    let stopped = Arc::new(AtomicBool::new(false));
    let handler: Arc<dyn DaemonRequestHandler> = Arc::new(MockHandler);
    let (tmp, config) = test_web_config(0, None);
    let port = serve(config, handler, stopped.clone()).expect("server should bind");
    let token = std::fs::read_to_string(tmp.path().join("local-web.token"))
        .unwrap()
        .trim()
        .to_string();

    let agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .new_agent();

    let bad_boot = agent
        .get(&format!(
            "http://127.0.0.1:{port}/auth/bootstrap?token=wrong"
        ))
        .call()
        .unwrap();
    assert_eq!(bad_boot.status().as_u16(), 401);

    let boot = agent
        .get(&format!(
            "http://127.0.0.1:{port}/auth/bootstrap?token={token}"
        ))
        .call()
        .unwrap();
    assert_eq!(boot.status().as_u16(), 302);
    assert_eq!(
        boot.headers().get("location").and_then(|v| v.to_str().ok()),
        Some("/")
    );
    assert_eq!(
        boot.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let set_cookie = boot
        .headers()
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .expect("Set-Cookie header present")
        .to_string();
    assert!(set_cookie.starts_with("agenthub_local_session="));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    assert!(set_cookie.contains("Path=/"));
    assert!(!set_cookie.contains(&token));

    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

    let mut authed_root = agent
        .get(&format!("http://127.0.0.1:{port}/"))
        .header("Cookie", &cookie_pair)
        .call()
        .unwrap();
    assert_eq!(authed_root.status().as_u16(), 200);
    let root_html = authed_root.body_mut().read_to_string().unwrap();
    let csrf = extract_csrf_from_root(&root_html);

    let status_res = agent
        .get(&format!("http://127.0.0.1:{port}/api/status"))
        .header("Cookie", &cookie_pair)
        .call()
        .unwrap();
    assert_eq!(status_res.status().as_u16(), 200);

    let sync_res = agent
        .post(&format!("http://127.0.0.1:{port}/api/capabilities/sync"))
        .header("Cookie", &cookie_pair)
        .header("X-AgentHub-Csrf", &csrf)
        .content_type("application/json")
        .send("{}")
        .unwrap();
    assert_eq!(sync_res.status().as_u16(), 200);

    // POST /auth/unlock JSON flow also mints the session cookie.
    let unlock_res = agent
        .post(&format!("http://127.0.0.1:{port}/auth/unlock"))
        .content_type("application/json")
        .send(&serde_json::json!({ "token": token }).to_string())
        .unwrap();
    assert_eq!(unlock_res.status().as_u16(), 200);
    assert!(
        unlock_res
            .headers()
            .get("set-cookie")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|c| c.contains("HttpOnly") && c.contains("SameSite=Strict"))
    );

    stopped.store(true, Ordering::Relaxed);
}

#[test]
fn occupied_port_fails_closed_without_incrementing() {
    let blocker = TcpListener::bind("127.0.0.1:0").expect("bind blocker");
    let occupied_port = blocker.local_addr().unwrap().port();
    let stopped = Arc::new(AtomicBool::new(false));
    let handler: Arc<dyn DaemonRequestHandler> = Arc::new(MockHandler);
    let (_tmp, config) = test_web_config(occupied_port, Some(TEST_AUTH_TOKEN));

    let err = serve(config, handler, stopped).expect_err("occupied port must fail closed");
    assert!(
        err.to_string()
            .contains(&format!("failed_to_bind_web_server_port_{occupied_port}")),
        "unexpected error: {err}"
    );
    drop(blocker);
}

#[test]
fn explorer_select_raw_arg_quotes_commas_and_spaces_and_rejects_quotes() {
    assert_eq!(
        format_windows_explorer_select_raw_arg(Path::new(
            r"C:\Users\alice\Downloads\usage, 2026 (final).csv"
        )),
        Some(r#"/select,"C:\Users\alice\Downloads\usage, 2026 (final).csv""#.to_string())
    );
    assert_eq!(
        format_windows_explorer_select_raw_arg(Path::new(r#"C:\bad"quote\file.csv"#)),
        None
    );
    assert_eq!(
        format_windows_explorer_select_raw_arg(Path::new("C:\\bad\nline\\file.csv")),
        None
    );
}

#[test]
fn dashboard_summary_share_pct_uses_net_total_denominator() {
    let resp = crate::daemon_protocol::DaemonResponse::Discovery(json!({
        "candidates": [
            {
                "provider_session_id": "s1",
                "provider": "codex",
                "model": "gpt-6.2-astra",
                "input_tokens": 600_000,
                "prompt_tokens": 50_600_000,
                "completion_tokens": 150_000,
                "cache_read_tokens": 50_000_000,
                "total_tokens": 750_000,
                "request_count": 5
            },
            {
                "provider_session_id": "s2",
                "provider": "claude_code",
                "model": "claude-opus-4-6",
                "input_tokens": 50_000,
                "cache_write_tokens": 150_000,
                "prompt_tokens": 10_200_000,
                "completion_tokens": 50_000,
                "cache_read_tokens": 10_000_000,
                "total_tokens": 250_000,
                "request_count": 3
            }
        ]
    }));
    let stats = aggregate_dashboard_sessions(&resp);
    assert_eq!(stats.usage_summary["total_tokens"], 1_000_000);
    let models = stats.usage_summary["models"].as_array().unwrap();
    let model_share_sum: f64 = models
        .iter()
        .map(|m| m["share_pct"].as_f64().unwrap())
        .sum();
    assert!(
        (model_share_sum - 100.0).abs() < 0.2,
        "got {model_share_sum}"
    );
    assert_eq!(models[0]["share_pct"].as_f64().unwrap(), 75.0);
    assert_eq!(models[1]["share_pct"].as_f64().unwrap(), 25.0);
}

#[test]
fn dashboard_css_tokens_and_dynamic_assets_stay_intact() {
    use std::collections::HashSet;

    let css = dashboard_css_embedded();
    let js = dashboard_js_embedded();
    let html = INDEX_HTML;

    // 1. Chart series palette (--c1..--c7) must exist in BOTH light (:root) and dark (html.dark)
    let root_start = css.find(":root {").expect("missing :root block");
    let root_end = root_start + css[root_start..].find('}').expect("unclosed :root");
    let root_block = &css[root_start..=root_end];

    let dark_start = css.find("html.dark {").expect("missing html.dark block");
    let dark_end = dark_start + css[dark_start..].find('}').expect("unclosed html.dark");
    let dark_block = &css[dark_start..=dark_end];

    for i in 1..=7 {
        let token = format!("--c{i}:");
        assert!(root_block.contains(&token), "missing {token} in :root");
        assert!(dark_block.contains(&token), "missing {token} in html.dark");
        assert!(
            js.contains(&format!("var(--c{i},")),
            "expected static var(--c{i}, ...) reference in dashboard JS"
        );
    }
    assert!(
        !js.contains("var(--c${"),
        "avoid unguarded dynamic var(--c${{...}}) interpolation in dashboard JS"
    );

    // 2. Every var(--name) across CSS/JS/HTML must have a corresponding definition
    let mut defined: HashSet<String> = HashSet::new();
    for src in [css, js, html] {
        let bytes = src.as_bytes();
        let mut idx = 0;
        while let Some(pos) = src[idx..].find("--") {
            let start = idx + pos;
            let mut end = start + 2;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
            {
                end += 1;
            }
            if end > start + 2 {
                let rest = src[end..].trim_start();
                if rest.starts_with(':') {
                    defined.insert(src[start..end].to_string());
                }
            }
            idx = end;
        }
    }
    // JS runtime-written custom properties via setProperty("--foo", ...)
    for marker in ["setProperty(\"--", "setProperty('--"] {
        let mut idx = 0;
        while let Some(pos) = js[idx..].find(marker) {
            let start = idx + pos + marker.len() - 2;
            let bytes = js.as_bytes();
            let mut end = start + 2;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
            {
                end += 1;
            }
            defined.insert(js[start..end].to_string());
            idx = end;
        }
    }

    for (label, src) in [("css", css), ("js", js), ("html", html)] {
        let mut idx = 0;
        while let Some(pos) = src[idx..].find("var(--") {
            let start = idx + pos + 4;
            let bytes = src.as_bytes();
            let mut end = start + 2;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
            {
                end += 1;
            }
            let var_name = &src[start..end];
            assert!(
                defined.contains(var_name),
                "undefined CSS custom property {var_name} referenced in dashboard {label}"
            );
            idx = end;
        }
    }

    // 3. Every vendor icon referenced by AGENT_ICONS / MODEL_FAMILIES must be bundled
    for icon in [
        "claudecode-color",
        "claude-color",
        "codex-color",
        "antigravity-color",
        "deepseek-color",
        "openai",
        "gemini-color",
        "xai",
        "kimi",
        "zhipu-color",
        "chatglm-color",
        "qwen-color",
        "mistral-color",
        "minimax-color",
        "mimocode",
        "stepfun-color",
    ] {
        assert!(
            crate::console_icons::find(&format!("/icons/{icon}.svg")).is_some(),
            "missing bundled console icon /icons/{icon}.svg"
        );
    }
}

#[test]
fn dashboard_summary_excludes_gateway_plugins_and_emits_category() {
    let make_plugin = |id: &str,
                       category: &str,
                       capabilities: crate::plugins::PluginCapabilities|
     -> crate::plugins::PluginView {
        crate::plugins::PluginView {
            id: id.to_string(),
            name: id.to_string(),
            display_name: id.to_string(),
            category: category.to_string(),
            description: String::new(),
            version: "1.0.0".to_string(),
            installed_version: Some("1.0.0".to_string()),
            installed: true,
            enabled: true,
            runtime_status: "ready".to_string(),
            error: None,
            session_prefix: format!("{id}_"),
            session_prefixes: vec![format!("{id}_")],
            aliases: Vec::new(),
            icon: None,
            capabilities,
            available: Some(true),
            binary_path: None,
            source_url: None,
            min_runner_version: None,
            author: None,
            license: None,
            homepage: None,
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    };

    let legacy_agent = make_plugin(
        "legacy_acp",
        "agent",
        crate::plugins::PluginCapabilities::default(),
    );
    let readonly_tool = make_plugin(
        "readonly_tool",
        "tool",
        crate::plugins::PluginCapabilities {
            discover: true,
            launch: false,
            resume: false,
            models: false,
            history: true,
            approvals: false,
        },
    );
    let gateway_plugin = make_plugin(
        "feishu_gateway",
        "gateway",
        crate::plugins::PluginCapabilities {
            discover: false,
            launch: false,
            resume: false,
            models: false,
            history: false,
            approvals: false,
        },
    );

    let stats = aggregate_dashboard_sessions(&crate::daemon_protocol::DaemonResponse::Discovery(
        json!({ "candidates": [] }),
    ));
    let mut agents = Vec::new();
    let mut active_count = 0usize;
    append_dashboard_plugin_agents(
        &mut agents,
        &mut active_count,
        &stats,
        &[legacy_agent, readonly_tool, gateway_plugin],
    );

    assert_eq!(active_count, 2);
    assert_eq!(agents.len(), 2);
    let by_id: std::collections::HashMap<&str, &Value> = agents
        .iter()
        .filter_map(|v| Some((v.get("id")?.as_str()?, v)))
        .collect();
    assert!(!by_id.contains_key("feishu_gateway"));
    assert_eq!(by_id["legacy_acp"]["category"], "agent");
    assert_eq!(by_id["readonly_tool"]["category"], "tool");
}

#[test]
fn dashboard_plugin_install_requires_confirmation_and_defaults_disabled() {
    let js = dashboard_js_embedded();
    let install_start = js
        .find("async function installPluginById(")
        .expect("installPluginById must exist in embedded dashboard JS");
    let install_end = install_start
        + js[install_start..]
            .find("async function togglePluginById(")
            .expect("togglePluginById must follow installPluginById");
    let install_fn = &js[install_start..install_end];

    assert!(
        install_fn.contains("askQuestion("),
        "installPluginById must confirm via askQuestion before posting"
    );
    assert!(
        install_fn.contains("buildPluginInstallConfirm("),
        "installPluginById must build confirmation copy with plugin metadata and security warning"
    );
    assert!(
        js.contains("安全提示：插件会在本机以无沙箱宿主子进程方式运行，请仅从受信任来源安装。"),
        "embedded dashboard JS must include the unsandboxed host subprocess security warning"
    );
    assert!(
        !install_fn.contains("enable_after: true") && !install_fn.contains("enable_after:true"),
        "installPluginById must not hardcode enable_after: true"
    );
}

mod icons;
