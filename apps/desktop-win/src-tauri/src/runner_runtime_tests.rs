// Author: Tanner
// Unit tests for `runner_runtime` lifecycle guards and loopback probe wrapper.

use super::*;
use osmat_runner::{save_runner_prefs_to, try_clear_stop_on_auto_start};
use std::io::{Read, Write};
use std::net::TcpListener;

#[test]
fn probes_external_runner_status_and_formats_login_command() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 256];
            let _ = stream.read(&mut req);
            let body = r#"{"type":"status","result":{"host_generation":"gen-test"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    assert!(probe_runner_http_status(port, 400));
    let _ = srv.join();

    let base = env::temp_dir().join(format!("osmat-runner-prefs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    assert!(load_runner_prefs_from(&base).auto_start_with_osmat);
    assert!(save_runner_prefs_to(
        &base,
        &OsmatRunnerPrefs {
            auto_start_with_osmat: false,
        }
    ));
    assert!(!load_runner_prefs_from(&base).auto_start_with_osmat);
    assert_eq!(
        format_launch_at_login_command(Path::new("C:\\Program Files\\Osmat\\osmat-desktop.exe")),
        "\"C:\\Program Files\\Osmat\\osmat-desktop.exe\" --headless-tray"
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn reenabling_auto_start_clears_stop_flag_and_arms_watchdog_unless_shutting_down() {
    let shutting_down = AtomicBool::new(false);
    let stop_requested = AtomicBool::new(true);
    let watchdog_armed = AtomicBool::new(false);

    assert!(!try_clear_stop_on_auto_start(
        false,
        &shutting_down,
        &stop_requested
    ));
    assert!(stop_requested.load(Ordering::SeqCst));

    assert!(try_clear_stop_on_auto_start(
        true,
        &shutting_down,
        &stop_requested
    ));
    assert!(!stop_requested.load(Ordering::SeqCst));

    stop_requested.store(true, Ordering::SeqCst);
    assert!(try_arm_watchdog_and_clear_stop(
        &shutting_down,
        &stop_requested,
        &watchdog_armed
    ));
    assert!(!stop_requested.load(Ordering::SeqCst));
    assert!(watchdog_armed.load(Ordering::SeqCst));

    // APP_SHUTTING_DOWN=true must never clear RUNNER_STOP_REQUESTED or arm watchdog
    let closing = AtomicBool::new(true);
    let stop_closing = AtomicBool::new(true);
    let armed_closing = AtomicBool::new(false);
    assert!(!try_clear_stop_on_auto_start(true, &closing, &stop_closing));
    assert!(stop_closing.load(Ordering::SeqCst));
    assert!(!try_arm_watchdog_and_clear_stop(
        &closing,
        &stop_closing,
        &armed_closing
    ));
    assert!(stop_closing.load(Ordering::SeqCst));
    assert!(!armed_closing.load(Ordering::SeqCst));
}

#[test]
fn refuses_runner_start_when_app_shutdown_flag_is_set() {
    let inactive = AtomicBool::new(false);
    assert!(check_shutdown_guard(&inactive).is_none());

    let shutting_down = AtomicBool::new(true);
    let outcome = check_shutdown_guard(&shutting_down).expect("must refuse during app shutdown");
    assert!(!outcome.ok);
    assert_eq!(outcome.error.as_deref(), Some("APP_SHUTTING_DOWN"));
    assert!(
        shutting_down.load(Ordering::SeqCst),
        "shutdown flag must remain irreversible"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, Some(47524), false, true),
        "external_running"
    );
    assert_eq!(
        classify_runner_lifecycle_state(Some(100), true, false, Some(100), false, true),
        "managed_running"
    );
    assert_eq!(
        classify_runner_lifecycle_state(Some(100), false, false, Some(100), false, true),
        "stopped"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, None, false, true),
        "stopped"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, None, false, false),
        "binary_missing"
    );
    assert!(should_arm_runner_watchdog(true, true, true));
    assert!(!should_arm_runner_watchdog(false, true, true));
    assert!(!should_arm_runner_watchdog(true, false, true));
    assert!(!should_auto_ensure_runner_online(false, true, None, true));
}

#[test]
fn serializes_osmat_runner_status_with_port_conflict_and_extended_fields() {
    let status = OsmatRunnerStatus {
        state: "stopped".to_string(),
        running: false,
        managed_by_osmat: false,
        supervised_by: "tauri-host".to_string(),
        port_occupied_by_other: true,
        binary_found: true,
        binary_name: Some("osmat-runner.exe".to_string()),
        binary_path: Some("C:\\Osmat\\runner\\osmat-runner.exe".to_string()),
        running_binary_path: Some("C:\\Legacy\\agenthub-runner.exe".to_string()),
        running_binary_kind: "legacy-agenthub-runner".to_string(),
        port: 4200,
        console_url: "http://127.0.0.1:4200".to_string(),
        device_id: Some("dev-123".to_string()),
        device_name: Some("Workstation-A".to_string()),
        bound_gateway: Some("https://hub.example.test".to_string()),
        remote_connected: Some(false),
        remote_transport: Some("wss".to_string()),
        remote_endpoint: Some("wss://hub.example.test/v3/remote/ws".to_string()),
        config_dir: "C:\\Osmat\\test-home\\.Osmat\\runner".to_string(),
        config_source: "osmat-home".to_string(),
        unified_home_active: true,
        legacy_migration_available: false,
        legacy_autostart_entries: vec!["AgentHubRunner.lnk".to_string()],
        auto_start_with_osmat: true,
        launch_at_login: false,
        pid: None,
        last_error: Some("Port 4200 is occupied by another process".to_string()),
    };

    let json = serde_json::to_value(&status).expect("status must serialize to JSON");
    assert_eq!(json["portOccupiedByOther"], serde_json::json!(true));
    assert_eq!(
        json["runningBinaryKind"],
        serde_json::json!("legacy-agenthub-runner")
    );
    assert_eq!(
        json["runningBinaryPath"],
        serde_json::json!("C:\\Legacy\\agenthub-runner.exe")
    );
    assert_eq!(
        json["configDir"],
        serde_json::json!("C:\\Osmat\\test-home\\.Osmat\\runner")
    );
    assert_eq!(json["unifiedHomeActive"], serde_json::json!(true));
    assert_eq!(
        json["legacyAutostartEntries"],
        serde_json::json!(["AgentHubRunner.lnk"])
    );
}
