// Author: Tanner
// Osmat — Unit tests for authenticated single-instance loopback IPC and bind-retry handoff

use super::*;
use std::env;
use std::sync::atomic::{AtomicBool, AtomicUsize};

#[test]
fn authenticated_ipc_parser_enforces_token_and_command_allowlist() {
    let tok = generate_instance_token();
    assert!(is_valid_instance_token(&tok));

    assert_eq!(
        parse_authenticated_ipc_line(&format!("SHOW {tok}\n"), &tok),
        Some("SHOW")
    );
    assert_eq!(
        parse_authenticated_ipc_line(&format!("quit {tok}\r\n"), &tok),
        Some("quit")
    );
    assert_eq!(parse_authenticated_ipc_line("SHOW\n", &tok), None);
    assert_eq!(
        parse_authenticated_ipc_line("SHOW wrongtoken\n", &tok),
        None
    );
    assert_eq!(
        parse_authenticated_ipc_line(&format!("EXEC {tok}\n"), &tok),
        None
    );
}

#[test]
fn non_osmat_port_occupant_fails_handshake_instead_of_false_positive() {
    let fake_server = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = fake_server.local_addr().expect("local_addr").port();
    let server_thread = thread::spawn(move || {
        if let Ok((mut conn, _)) = fake_server.accept() {
            let _ = conn.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        }
    });

    let tok = generate_instance_token();
    assert_eq!(send_authenticated_command_to_port(port, "SHOW", &tok), None);
    let _ = server_thread.join();
}

#[test]
fn eager_listener_buffers_show_before_attach_and_replays_on_attach() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = listener.local_addr().expect("local_addr").port();
    let tok = generate_instance_token();
    let server = SingleInstanceServer::start(listener, tok.clone());

    assert_eq!(
        send_authenticated_command_to_port(port, "PING", "wrongtoken"),
        None
    );
    let ping_ack = send_authenticated_command_to_port(port, "PING", &tok);
    assert_eq!(
        ping_ack,
        Some(SingleInstanceAck {
            host_pid: Some(std::process::id())
        })
    );

    // Send SHOW twice before callbacks are attached; both ACK immediately and coalesce.
    assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());
    assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());

    let (show_tx, show_rx) = mpsc::channel();
    let show_count = Arc::new(AtomicUsize::new(0));
    let show_count_cb = Arc::clone(&show_count);
    let quit_called = Arc::new(AtomicBool::new(false));
    let quit_called_cb = Arc::clone(&quit_called);

    server.attach_callbacks(
        move || {
            show_count_cb.fetch_add(1, Ordering::SeqCst);
            let _ = show_tx.send(());
        },
        move || {
            quit_called_cb.store(true, Ordering::SeqCst);
        },
    );

    show_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("buffered SHOW should replay on attach");
    assert_eq!(show_count.load(Ordering::SeqCst), 1);

    // Post-attach SHOW still delivers normally.
    assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());
    show_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("post-attach SHOW should deliver");
    assert_eq!(show_count.load(Ordering::SeqCst), 2);

    // Post-attach QUIT triggers callback and exits accept loop.
    assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());
    for _ in 0..40 {
        if quit_called.load(Ordering::SeqCst) {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert!(quit_called.load(Ordering::SeqCst));
}

#[test]
fn eager_listener_buffers_quit_before_attach_and_takes_precedence_over_show() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = listener.local_addr().expect("local_addr").port();
    let tok = generate_instance_token();
    let server = SingleInstanceServer::start(listener, tok.clone());

    assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());
    assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());

    let show_called = Arc::new(AtomicBool::new(false));
    let show_called_cb = Arc::clone(&show_called);
    let quit_called = Arc::new(AtomicBool::new(false));
    let quit_called_cb = Arc::clone(&quit_called);

    server.attach_callbacks(
        move || {
            show_called_cb.store(true, Ordering::SeqCst);
        },
        move || {
            quit_called_cb.store(true, Ordering::SeqCst);
        },
    );

    assert!(quit_called.load(Ordering::SeqCst));
    thread::sleep(Duration::from_millis(50));
    assert!(!show_called.load(Ordering::SeqCst));
}

#[test]
fn atomic_token_write_produces_valid_token_without_temp_files() {
    let base = env::temp_dir().join(format!("osmat-single-inst-tok-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);

    let created = load_or_create_instance_token_in(&base);
    assert!(is_valid_instance_token(&created));
    assert_eq!(load_or_create_instance_token_in(&base), created);

    let token_file = instance_token_path_in(&base);
    assert_eq!(
        read_instance_token_from(&token_file).as_deref(),
        Some(created.as_str())
    );

    let leftover_tmp = fs::read_dir(&base)
        .expect("read_dir")
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().contains(".tmp."));
    assert!(
        !leftover_tmp,
        "atomic write must not leave temporary files behind"
    );

    // Replacing an existing token atomically overwrites cleanly.
    let replacement = generate_instance_token();
    write_instance_token_atomic(&token_file, &replacement).expect("atomic overwrite");
    assert_eq!(
        read_instance_token_from(&token_file).as_deref(),
        Some(replacement.as_str())
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn probe_retry_backoff_succeeds_when_listener_and_token_become_ready() {
    let probe_listener = TcpListener::bind("127.0.0.1:0").expect("reserve ephemeral port");
    let port = probe_listener.local_addr().expect("local_addr").port();
    drop(probe_listener);

    let base = env::temp_dir().join(format!("osmat-single-inst-retry-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let token_path = instance_token_path_in(&base);
    let token_dir_for_srv = base.clone();

    let srv = thread::spawn(move || {
        thread::sleep(Duration::from_millis(80));
        let listener =
            TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).expect("delayed bind");
        let tok = load_or_create_instance_token_in(&token_dir_for_srv);
        let server = SingleInstanceServer::start(listener, tok);
        thread::sleep(Duration::from_millis(300));
        drop(server);
    });

    let ack = send_authenticated_command_with_retry(
        port,
        "PING",
        || read_instance_token_from(&token_path),
        &[50, 80, 120],
    );
    assert_eq!(
        ack,
        Some(SingleInstanceAck {
            host_pid: Some(std::process::id())
        })
    );

    let _ = srv.join();
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn handoff_failure_dialog_gates_on_interactive_failure_and_explains_causes() {
    assert!(should_notify_handoff_failure(false, false));
    assert!(!should_notify_handoff_failure(false, true));
    assert!(!should_notify_handoff_failure(true, false));
    assert!(!should_notify_handoff_failure(true, true));

    let (title, body) = format_handoff_failure_dialog(SINGLE_INSTANCE_PORT);
    assert!(title.contains("Osmat"));
    assert!(body.contains(&SINGLE_INSTANCE_PORT.to_string()));
    assert!(body.contains("instance.token"));
}

#[test]
fn shutdown_immediately_stops_acks_and_releases_listener_port() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = listener.local_addr().expect("local_addr").port();
    let tok = generate_instance_token();
    let server = SingleInstanceServer::start(listener, tok.clone());

    assert!(send_authenticated_command_to_port(port, "PING", &tok).is_some());

    server.shutdown();
    // Second call is idempotent.
    server.shutdown();

    assert_eq!(send_authenticated_command_to_port(port, "PING", &tok), None);
    assert_eq!(send_authenticated_command_to_port(port, "SHOW", &tok), None);

    // Port must be immediately rebindable by a relaunched host instance.
    let rebound = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .expect("port should be released immediately after shutdown");
    drop(rebound);
}

#[test]
fn concurrent_quit_callback_and_external_shutdown_do_not_deadlock() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = listener.local_addr().expect("local_addr").port();
    let tok = generate_instance_token();
    let server = Arc::new(SingleInstanceServer::start(listener, tok.clone()));
    register_active_single_instance_server(Arc::clone(&server));

    let (quit_entered_tx, quit_entered_rx) = mpsc::channel();
    let (shutdown_started_tx, shutdown_started_rx) = mpsc::channel();
    let (shutdown_done_tx, shutdown_done_rx) = mpsc::channel();
    let quit_completed = Arc::new(AtomicBool::new(false));
    let quit_completed_cb = Arc::clone(&quit_completed);

    server.attach_callbacks(
        || {},
        move || {
            let _ = quit_entered_tx.send(());
            let _ = shutdown_started_rx.recv_timeout(Duration::from_secs(2));
            // Give the external thread time to enter `shutdown_active_single_instance_server()`
            // and block on `handle.join()` before the accept thread calls it too.
            thread::sleep(Duration::from_millis(30));
            shutdown_active_single_instance_server();
            quit_completed_cb.store(true, Ordering::SeqCst);
        },
    );

    let external_shutdown = thread::spawn(move || {
        quit_entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("accept thread should enter QUIT callback");
        let _ = shutdown_started_tx.send(());
        shutdown_active_single_instance_server();
        let _ = shutdown_done_tx.send(());
    });

    assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());

    shutdown_done_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("external shutdown must not deadlock with accept-thread QUIT callback");
    external_shutdown
        .join()
        .expect("external shutdown thread should exit cleanly");
    assert!(quit_completed.load(Ordering::SeqCst));

    // Port must be released and immediately rebindable after concurrent quit/shutdown.
    let rebound = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .expect("port should be released after concurrent quit/shutdown");
    drop(rebound);
}

#[test]
fn quit_releases_listener_port_before_ack_even_while_quit_callback_blocks() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = listener.local_addr().expect("local_addr").port();
    let tok = generate_instance_token();
    let server = SingleInstanceServer::start(listener, tok.clone());

    let (quit_entered_tx, quit_entered_rx) = mpsc::channel();
    let (release_quit_tx, release_quit_rx) = mpsc::channel();

    server.attach_callbacks(
        || {},
        move || {
            let _ = quit_entered_tx.send(());
            let _ = release_quit_rx.recv_timeout(Duration::from_secs(2));
        },
    );

    assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());

    // Immediately after QUIT returns OSMAT_ACK (while deferred_quit_cb is still blocked),
    // the port must already be unbound so a quick relaunch can bind cleanly.
    let rebound = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .expect("port must be immediately rebindable after QUIT ACK");
    rebound
        .set_nonblocking(true)
        .expect("set_nonblocking on rebound listener");

    quit_entered_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("deferred_quit_cb should run after QUIT ACK");
    let _ = release_quit_tx.send(());

    // Concurrent/subsequent shutdown must not probe the newly rebound listener.
    server.shutdown();
    match rebound.accept() {
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
        other => {
            panic!("unexpected connection on rebound listener after old server shutdown: {other:?}")
        }
    }
    drop(rebound);
}

#[test]
fn bind_retry_recovers_when_transient_occupant_releases_port_during_handoff() {
    let occupant = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = occupant.local_addr().expect("local_addr").port();
    let mut occupant = Some(occupant);

    let outcome = bind_single_instance_or_handoff(port, || {
        // Simulate an exiting host dropping its listener while the new instance probes.
        occupant.take();
        false
    });

    match outcome {
        SingleInstanceBindOutcome::Bound(listener) => {
            assert_eq!(listener.local_addr().expect("local_addr").port(), port);
        }
        other => panic!("expected Bound after transient AddrInUse recovery, got {other:?}"),
    }
}

#[test]
fn bind_retry_returns_blocked_when_non_osmat_occupant_persists() {
    let fake_server = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = fake_server.local_addr().expect("local_addr").port();
    let (done_tx, done_rx) = mpsc::channel();
    let server_thread = thread::spawn(move || {
        if let Ok((mut conn, _)) = fake_server.accept() {
            let _ = conn.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        }
        // Keep listener bound until after bind_single_instance_or_handoff finishes retry.
        let _ = done_rx.recv_timeout(Duration::from_secs(2));
        drop(fake_server);
    });

    let tok = generate_instance_token();
    let outcome = bind_single_instance_or_handoff(port, || {
        send_authenticated_command_to_port(port, "PING", &tok).is_some()
    });
    let _ = done_tx.send(());
    let _ = server_thread.join();

    assert!(
        matches!(outcome, SingleInstanceBindOutcome::Blocked),
        "expected Blocked for persistent non-Osmat occupant, got {outcome:?}"
    );
}

#[test]
fn bind_retry_returns_handed_off_when_handoff_succeeds() {
    let occupant = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
    let port = occupant.local_addr().expect("local_addr").port();

    let outcome = bind_single_instance_or_handoff(port, || true);
    drop(occupant);

    assert!(
        matches!(outcome, SingleInstanceBindOutcome::HandedOff),
        "expected HandedOff when handoff succeeds, got {outcome:?}"
    );
}
