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
    assert!(probe_runner_http_api(port, 400).reachable);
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
        host_not_running: false,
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

#[derive(Default)]
struct SpyJobCage {
    terminated_codes: std::sync::Arc<Mutex<Vec<u32>>>,
    dropped: std::sync::Arc<AtomicBool>,
}

impl runner_process_hygiene::ReapableJobCage for SpyJobCage {
    fn terminate_cage(&self, exit_code: u32) {
        self.terminated_codes.lock().unwrap().push(exit_code);
    }
}

impl Drop for SpyJobCage {
    fn drop(&mut self) {
        self.dropped.store(true, Ordering::SeqCst);
    }
}

fn stub_runner_status(state: &str, port_conflict: bool) -> OsmatRunnerStatus {
    OsmatRunnerStatus {
        state: state.to_string(),
        running: state == "managed_running" || state == "external_running",
        managed_by_osmat: state == "managed_running",
        supervised_by: "tauri-host".to_string(),
        port_occupied_by_other: port_conflict,
        host_not_running: false,
        binary_found: true,
        binary_name: Some("osmat-runner.exe".to_string()),
        binary_path: Some("C:\\Osmat\\runner\\osmat-runner.exe".to_string()),
        running_binary_path: None,
        running_binary_kind: "none".to_string(),
        port: 4200,
        console_url: "http://127.0.0.1:4200".to_string(),
        device_id: Some("dev-test".to_string()),
        device_name: Some("Workstation".to_string()),
        bound_gateway: None,
        remote_connected: None,
        remote_transport: None,
        remote_endpoint: None,
        config_dir: "C:\\Osmat\\.Osmat\\runner".to_string(),
        config_source: "osmat-home".to_string(),
        unified_home_active: true,
        legacy_migration_available: false,
        legacy_autostart_entries: Vec::new(),
        auto_start_with_osmat: true,
        launch_at_login: false,
        pid: None,
        last_error: None,
    }
}

#[test]
fn poll_managed_child_reaps_job_cage_eagerly_on_dead_child() {
    let mut cmd = Command::new("cmd.exe");
    cmd.args(["/d", "/c", "exit", "0"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd.spawn().expect("spawn short-lived child");
    let _ = child.wait();

    let terminated = std::sync::Arc::new(Mutex::new(Vec::new()));
    let dropped = std::sync::Arc::new(AtomicBool::new(false));
    let child_slot = Mutex::new(Some(child));
    let cage_slot = Mutex::new(Some(SpyJobCage {
        terminated_codes: terminated.clone(),
        dropped: dropped.clone(),
    }));

    assert!(poll_managed_child_or_reap_cage(&child_slot, &cage_slot).is_none());
    assert!(
        child_slot.lock().unwrap().is_none(),
        "dead child handle must be cleared"
    );
    assert!(
        cage_slot.lock().unwrap().is_none(),
        "job cage must be taken and dropped"
    );
    assert_eq!(*terminated.lock().unwrap(), vec![1]);
    assert!(dropped.load(Ordering::SeqCst));
}

#[test]
fn reaps_orphaned_job_cage_before_port_conflict_and_reprobes_status() {
    let terminated = std::sync::Arc::new(Mutex::new(Vec::new()));
    let dropped = std::sync::Arc::new(AtomicBool::new(false));
    let child_slot: Mutex<Option<Child>> = Mutex::new(None);
    let cage_slot = Mutex::new(Some(SpyJobCage {
        terminated_codes: terminated.clone(),
        dropped: dropped.clone(),
    }));

    let mut reprobed = false;
    let (status, conflict) = reap_stale_runner_before_port_conflict(
        &child_slot,
        &cage_slot,
        stub_runner_status("stopped", true),
        true,
        || {
            reprobed = true;
            (stub_runner_status("stopped", false), false)
        },
    );

    assert!(
        reprobed,
        "must re-probe status after reaping orphaned job cage"
    );
    assert!(!conflict);
    assert!(!status.port_occupied_by_other);
    assert!(cage_slot.lock().unwrap().is_none());
    assert_eq!(*terminated.lock().unwrap(), vec![1]);
    assert!(dropped.load(Ordering::SeqCst));
}

#[test]
fn interactive_stop_protects_external_runner_and_reaps_lingering_cage_when_stopped() {
    let terminated = std::sync::Arc::new(Mutex::new(Vec::new()));
    let dropped = std::sync::Arc::new(AtomicBool::new(false));
    let child_slot: Mutex<Option<Child>> = Mutex::new(None);
    let cage_slot = Mutex::new(Some(SpyJobCage {
        terminated_codes: terminated.clone(),
        dropped: dropped.clone(),
    }));
    let stop_requested = AtomicBool::new(false);
    let watchdog_armed = AtomicBool::new(true);
    let mut recorded_err = None;
    let mut woke = false;

    let external_res = execute_interactive_stop(
        stub_runner_status("external_running", false),
        &stop_requested,
        &watchdog_armed,
        &child_slot,
        &cage_slot,
        |err| recorded_err = err,
        || woke = true,
        || stub_runner_status("external_running", false),
    );
    assert!(!external_res.ok);
    assert_eq!(
        external_res.error.as_deref(),
        Some("EXTERNAL_RUNNER_PROTECTED")
    );
    assert!(recorded_err.is_some());
    assert!(!woke);
    assert!(
        cage_slot.lock().unwrap().is_some(),
        "external stop must not reap cage"
    );
    assert!(terminated.lock().unwrap().is_empty());

    let mut refreshed = false;
    let stopped_res = execute_interactive_stop(
        stub_runner_status("stopped", true),
        &stop_requested,
        &watchdog_armed,
        &child_slot,
        &cage_slot,
        |_| {},
        || woke = true,
        || {
            refreshed = true;
            stub_runner_status("stopped", false)
        },
    );
    assert!(stopped_res.ok);
    assert!(woke);
    assert!(
        refreshed,
        "reaping lingering cage should refresh returned status"
    );
    assert!(!stopped_res.status.port_occupied_by_other);
    assert!(cage_slot.lock().unwrap().is_none());
    assert_eq!(*terminated.lock().unwrap(), vec![1]);
    assert!(dropped.load(Ordering::SeqCst));
}

#[test]
fn launch_env_hygiene_strips_agent_platform_identity_and_handles_empty_node_binary() {
    use std::ffi::OsStr;

    assert!(!runner_process_hygiene::has_effective_env_value(None));
    assert!(!runner_process_hygiene::has_effective_env_value(Some(
        OsStr::new("")
    )));
    assert!(!runner_process_hygiene::has_effective_env_value(Some(
        OsStr::new("   \t ")
    )));
    assert!(runner_process_hygiene::has_effective_env_value(Some(
        OsStr::new("C:\\node\\node.exe")
    )));

    let bundled = Path::new("C:\\Osmat\\resources\\node\\node.exe");
    let mut cmd_empty_node = Command::new("cmd.exe");
    apply_runner_launch_env_hygiene(
        &mut cmd_empty_node,
        Some(OsStr::new("   ")),
        Some(bundled),
        Some("C:\\Users\\tanner\\.Osmat\\runner\\identity.json"),
    );
    let envs_empty: Vec<_> = cmd_empty_node.get_envs().collect();
    assert!(envs_empty.contains(&(
        OsStr::new("NODE_BINARY"),
        Some(OsStr::new("C:\\Osmat\\resources\\node\\node.exe"))
    )));
    assert!(envs_empty.contains(&(
        OsStr::new("AGENT_PLATFORM_IDENTITY"),
        Some(OsStr::new(
            "C:\\Users\\tanner\\.Osmat\\runner\\identity.json"
        ))
    )));

    let mut cmd_strip_only = Command::new("cmd.exe");
    apply_runner_launch_env_hygiene(&mut cmd_strip_only, Some(OsStr::new("")), None, None);
    let envs_strip: Vec<_> = cmd_strip_only.get_envs().collect();
    assert!(envs_strip.contains(&(OsStr::new("AGENT_PLATFORM_IDENTITY"), None)));
    assert!(envs_strip.contains(&(OsStr::new("NODE_BINARY"), None)));

    let mut cmd_explicit_node = Command::new("cmd.exe");
    apply_runner_launch_env_hygiene(
        &mut cmd_explicit_node,
        Some(OsStr::new("C:\\custom\\node.exe")),
        Some(bundled),
        None,
    );
    let envs_explicit: Vec<_> = cmd_explicit_node.get_envs().collect();
    assert!(
        !envs_explicit
            .iter()
            .any(|(k, _)| *k == OsStr::new("NODE_BINARY")),
        "non-empty inherited NODE_BINARY must be preserved"
    );
    assert!(envs_explicit.contains(&(OsStr::new("AGENT_PLATFORM_IDENTITY"), None)));
}
