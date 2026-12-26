// Author: Tanner
// Pure lifecycle helpers for managed `osmat-runner` startup wait, atomic restart, and preference persistence.

use crate::config::{is_ephemeral_workspace_path, load_runner_prefs_from, save_runner_prefs_to};
use crate::watchdog::{try_arm_watchdog_after_failed_boot, try_clear_stop_on_auto_start};
use serde::Serialize;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const RUNNER_PREFS_SAVE_FAILED_MSG: &str = "保存 osmat-runner 自动启动偏好失败";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerStatus {
    pub state: String,
    pub running: bool,
    pub managed_by_osmat: bool,
    pub supervised_by: String,
    pub port_occupied_by_other: bool,
    pub binary_found: bool,
    pub binary_name: Option<String>,
    pub binary_path: Option<String>,
    pub running_binary_path: Option<String>,
    pub running_binary_kind: String,
    pub port: u16,
    pub console_url: String,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub bound_gateway: Option<String>,
    pub remote_connected: Option<bool>,
    pub remote_transport: Option<String>,
    pub remote_endpoint: Option<String>,
    pub config_dir: String,
    pub config_source: String,
    pub unified_home_active: bool,
    pub legacy_migration_available: bool,
    pub legacy_autostart_entries: Vec<String>,
    pub auto_start_with_osmat: bool,
    pub launch_at_login: bool,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerActionOutcome {
    pub ok: bool,
    pub status: OsmatRunnerStatus,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationOutcome {
    pub ok: bool,
    pub migrated_files: Vec<String>,
    pub skipped_files: Vec<String>,
    pub errors: Vec<String>,
    pub target_dir: String,
    pub status: OsmatRunnerStatus,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliCommand {
    CodexControl { action: String },
    Doctor,
    LiveStatus,
    LaunchSpec { workspaces: Vec<PathBuf> },
    SystemStatus,
    RemoteControlStatus,
    Discover,
    MigrateLegacy { include_db: bool },
    Version,
    Usage,
}

/// Parses `osmat-runner-native` CLI arguments from raw `OsString`s without panicking on
/// non-UTF-8 arguments (such as workspace paths passed to `launch-spec`).
pub fn parse_cli_args<I>(args: I) -> CliCommand
where
    I: IntoIterator<Item = OsString>,
{
    let mut iter = args.into_iter().skip(1);
    let Some(cmd_os) = iter.next() else {
        return CliCommand::Doctor;
    };
    let Some(cmd) = cmd_os.to_str() else {
        return CliCommand::Usage;
    };
    match cmd {
        "codex-control" => {
            let action = iter
                .next()
                .map(|a| a.to_string_lossy().into_owned())
                .unwrap_or_else(|| "status".to_string());
            CliCommand::CodexControl { action }
        }
        "doctor" => CliCommand::Doctor,
        "live-status" => CliCommand::LiveStatus,
        "launch-spec" => CliCommand::LaunchSpec {
            workspaces: iter.map(PathBuf::from).collect(),
        },
        "system-status" => CliCommand::SystemStatus,
        "remote-control-status" => CliCommand::RemoteControlStatus,
        "discover" => CliCommand::Discover,
        "migrate-legacy" => CliCommand::MigrateLegacy {
            include_db: iter.any(|a| a == "--include-db"),
        },
        "--version" | "-V" | "version" => CliCommand::Version,
        _ => CliCommand::Usage,
    }
}

pub fn collect_requested_workspaces(workspace_path: Option<String>) -> Vec<PathBuf> {
    let mut requested_workspaces: Vec<PathBuf> = Vec::new();
    if let Some(ws) = workspace_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        requested_workspaces.push(PathBuf::from(ws));
    }
    if let Ok(cwd) = env::current_dir() {
        if cwd.is_dir() && !is_ephemeral_workspace_path(&cwd) {
            requested_workspaces.push(cwd);
        }
    }
    if requested_workspaces.is_empty() {
        if let Ok(home) = env::var("USERPROFILE") {
            requested_workspaces.push(PathBuf::from(home));
        }
    }
    requested_workspaces
}

pub fn read_runner_boot_log_tail(log_path: &Path) -> String {
    fs::read_to_string(log_path)
        .ok()
        .map(|s| {
            s.trim()
                .chars()
                .rev()
                .take(200)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "osmat-runner 启动超时未就绪".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunnerStartWaitOutcome {
    Ready,
    ShuttingDown,
    StopRequested,
    ChildExited,
    TimedOut,
}

/// Polls managed runner liveness and HTTP readiness until `timeout` expires.
/// Gates both in-loop and post-loop fallback readiness checks on `is_managed_alive()`
/// so a dead child never reports managed success, and distinguishes `ShuttingDown` /
/// `StopRequested` from `TimedOut`.
pub fn wait_for_managed_runner_ready<FAlive, FProbe, FSleep>(
    timeout: Duration,
    poll_interval: Duration,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    mut is_managed_alive: FAlive,
    mut probe_http: FProbe,
    mut sleep: FSleep,
) -> RunnerStartWaitOutcome
where
    FAlive: FnMut() -> bool,
    FProbe: FnMut() -> bool,
    FSleep: FnMut(Duration),
{
    let deadline = Instant::now() + timeout;
    let mut child_alive = true;
    while Instant::now() < deadline {
        if shutting_down.load(Ordering::SeqCst) {
            return RunnerStartWaitOutcome::ShuttingDown;
        }
        if stop_requested.load(Ordering::SeqCst) {
            return RunnerStartWaitOutcome::StopRequested;
        }
        if !is_managed_alive() {
            child_alive = false;
            break;
        }
        if probe_http() {
            if shutting_down.load(Ordering::SeqCst) {
                return RunnerStartWaitOutcome::ShuttingDown;
            }
            if stop_requested.load(Ordering::SeqCst) {
                return RunnerStartWaitOutcome::StopRequested;
            }
            if is_managed_alive() {
                return RunnerStartWaitOutcome::Ready;
            }
            child_alive = false;
            break;
        }
        sleep(poll_interval);
    }

    if shutting_down.load(Ordering::SeqCst) {
        return RunnerStartWaitOutcome::ShuttingDown;
    }
    if stop_requested.load(Ordering::SeqCst) {
        return RunnerStartWaitOutcome::StopRequested;
    }
    if !child_alive || !is_managed_alive() {
        return RunnerStartWaitOutcome::ChildExited;
    }
    if probe_http() {
        if shutting_down.load(Ordering::SeqCst) {
            return RunnerStartWaitOutcome::ShuttingDown;
        }
        if stop_requested.load(Ordering::SeqCst) {
            return RunnerStartWaitOutcome::StopRequested;
        }
        if is_managed_alive() {
            return RunnerStartWaitOutcome::Ready;
        }
        return RunnerStartWaitOutcome::ChildExited;
    }
    if shutting_down.load(Ordering::SeqCst) {
        return RunnerStartWaitOutcome::ShuttingDown;
    }
    if stop_requested.load(Ordering::SeqCst) {
        return RunnerStartWaitOutcome::StopRequested;
    }
    RunnerStartWaitOutcome::TimedOut
}

/// Executes stop and start atomically under a single `lock` acquisition.
/// When start fails with a transient error and auto-start is enabled, re-arms the
/// watchdog via `try_arm_watchdog_after_failed_boot` and wakes it.
#[allow(clippy::too_many_arguments)]
pub fn run_atomic_runner_restart<O, FStop, FStart, FOutcome, FAutoStart, FWake>(
    lock: &Mutex<()>,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
    mut stop_locked: FStop,
    mut start_locked: FStart,
    inspect_outcome: FOutcome,
    mut is_auto_start_enabled: FAutoStart,
    mut spawn_and_wake_watchdog: FWake,
) -> O
where
    FStop: FnMut() -> O,
    FStart: FnMut() -> O,
    FOutcome: Fn(&O) -> (bool, Option<&str>),
    FAutoStart: FnMut() -> bool,
    FWake: FnMut(),
{
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let stop_res = stop_locked();
    if !inspect_outcome(&stop_res).0 {
        return stop_res;
    }
    let start_res = start_locked();
    let (ok, error_code) = inspect_outcome(&start_res);
    if !ok
        && is_auto_start_enabled()
        && try_arm_watchdog_after_failed_boot(
            error_code,
            shutting_down,
            stop_requested,
            watchdog_armed,
        )
    {
        spawn_and_wake_watchdog();
    }
    start_res
}

/// Persists `auto_start_with_osmat` to `prefs_dir`. When persistence fails, skips
/// mutating `stop_requested`, reports the error via `on_error`, and returns `Err`.
pub fn apply_runner_auto_start_pref<S, FErr, FEnsure, FStatus>(
    prefs_dir: &Path,
    enabled: bool,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    mut on_error: FErr,
    mut ensure_online: FEnsure,
    mut get_status: FStatus,
) -> Result<S, String>
where
    FErr: FnMut(String),
    FEnsure: FnMut(),
    FStatus: FnMut() -> S,
{
    let mut prefs = load_runner_prefs_from(prefs_dir);
    prefs.auto_start_with_osmat = enabled;
    if !save_runner_prefs_to(prefs_dir, &prefs) {
        let msg = format!("{RUNNER_PREFS_SAVE_FAILED_MSG}: {}", prefs_dir.display());
        on_error(msg.clone());
        return Err(msg);
    }
    if try_clear_stop_on_auto_start(enabled, shutting_down, stop_requested) {
        ensure_online();
    }
    Ok(get_status())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn unique_temp_path(name: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("{name}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn wait_for_managed_runner_ready_rejects_dead_child_before_fallback_probe() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let mut alive_checks = 0usize;
        let mut probe_calls = 0usize;

        // Child exits during loop while another process answers the port -> must NOT probe fallback or report Ready.
        let outcome = wait_for_managed_runner_ready(
            Duration::from_millis(50),
            Duration::from_millis(5),
            &shutting_down,
            &stop_requested,
            || {
                alive_checks += 1;
                false
            },
            || {
                probe_calls += 1;
                true
            },
            |_| {},
        );
        assert_eq!(outcome, RunnerStartWaitOutcome::ChildExited);
        assert_eq!(alive_checks, 1);
        assert_eq!(probe_calls, 0);

        // Zero-duration timeout goes straight to post-loop fallback: dead child must skip fallback probe.
        let mut fallback_probes = 0usize;
        let fallback_outcome = wait_for_managed_runner_ready(
            Duration::ZERO,
            Duration::from_millis(5),
            &shutting_down,
            &stop_requested,
            || false,
            || {
                fallback_probes += 1;
                true
            },
            |_| {},
        );
        assert_eq!(fallback_outcome, RunnerStartWaitOutcome::ChildExited);
        assert_eq!(fallback_probes, 0);

        // Live child answering on post-loop fallback probe succeeds.
        let ready_outcome = wait_for_managed_runner_ready(
            Duration::ZERO,
            Duration::from_millis(5),
            &shutting_down,
            &stop_requested,
            || true,
            || true,
            |_| {},
        );
        assert_eq!(ready_outcome, RunnerStartWaitOutcome::Ready);
    }

    #[test]
    fn wait_for_managed_runner_ready_returns_stop_requested_instead_of_timeout() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let mut polls = 0usize;

        let outcome = wait_for_managed_runner_ready(
            Duration::from_millis(200),
            Duration::from_millis(1),
            &shutting_down,
            &stop_requested,
            || true,
            || {
                polls += 1;
                if polls == 1 {
                    stop_requested.store(true, Ordering::SeqCst);
                }
                false
            },
            |_| {},
        );
        assert_eq!(outcome, RunnerStartWaitOutcome::StopRequested);
        assert_eq!(polls, 1);
    }

    #[test]
    fn atomic_restart_holds_lock_continuously_and_rearms_watchdog_on_transient_failure() {
        #[derive(Debug, Clone, PartialEq, Eq)]
        struct MockOutcome {
            ok: bool,
            error: Option<&'static str>,
        }

        let lock = Mutex::new(());
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let watchdog_armed = AtomicBool::new(true);
        let mut wake_calls = 0usize;

        let res = run_atomic_runner_restart(
            &lock,
            &shutting_down,
            &stop_requested,
            &watchdog_armed,
            || {
                assert!(
                    lock.try_lock().is_err(),
                    "runner_lock must be held during stop"
                );
                stop_requested.store(true, Ordering::SeqCst);
                watchdog_armed.store(false, Ordering::SeqCst);
                MockOutcome {
                    ok: true,
                    error: None,
                }
            },
            || {
                assert!(
                    lock.try_lock().is_err(),
                    "runner_lock must remain held continuously into start"
                );
                stop_requested.store(false, Ordering::SeqCst);
                MockOutcome {
                    ok: false,
                    error: Some("RUNNER_START_TIMEOUT"),
                }
            },
            |o| (o.ok, o.error),
            || true,
            || wake_calls += 1,
        );
        assert_eq!(res.error, Some("RUNNER_START_TIMEOUT"));
        assert!(
            watchdog_armed.load(Ordering::SeqCst),
            "transient restart timeout with auto-start enabled must re-arm watchdog"
        );
        assert_eq!(wake_calls, 1);

        // When auto-start is disabled, transient failure must NOT re-arm watchdog.
        watchdog_armed.store(false, Ordering::SeqCst);
        let mut wake_disabled = 0usize;
        let _ = run_atomic_runner_restart(
            &lock,
            &shutting_down,
            &stop_requested,
            &watchdog_armed,
            || MockOutcome {
                ok: true,
                error: None,
            },
            || MockOutcome {
                ok: false,
                error: Some("RUNNER_START_TIMEOUT"),
            },
            |o| (o.ok, o.error),
            || false,
            || wake_disabled += 1,
        );
        assert!(!watchdog_armed.load(Ordering::SeqCst));
        assert_eq!(wake_disabled, 0);

        // When stop fails (e.g. EXTERNAL_RUNNER_PROTECTED), start must not run.
        let mut start_called = false;
        let protected = run_atomic_runner_restart(
            &lock,
            &shutting_down,
            &stop_requested,
            &watchdog_armed,
            || MockOutcome {
                ok: false,
                error: Some("EXTERNAL_RUNNER_PROTECTED"),
            },
            || {
                start_called = true;
                MockOutcome {
                    ok: true,
                    error: None,
                }
            },
            |o| (o.ok, o.error),
            || true,
            || {},
        );
        assert!(!protected.ok);
        assert_eq!(protected.error, Some("EXTERNAL_RUNNER_PROTECTED"));
        assert!(!start_called);
    }

    #[test]
    fn apply_runner_auto_start_pref_returns_err_and_preserves_stop_flag_on_write_failure() {
        let blocker_file = unique_temp_path("osmat-prefs-file-blocker");
        fs::write(&blocker_file, b"not-a-directory").expect("create blocker file");

        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(true);
        let mut recorded_error: Option<String> = None;
        let mut ensure_called = false;

        let res = apply_runner_auto_start_pref(
            &blocker_file,
            true,
            &shutting_down,
            &stop_requested,
            |err| recorded_error = Some(err),
            || ensure_called = true,
            || "ok",
        );

        let _ = fs::remove_file(&blocker_file);

        assert!(res.is_err());
        assert!(recorded_error.is_some());
        assert!(
            stop_requested.load(Ordering::SeqCst),
            "failed prefs persistence must not clear RUNNER_STOP_REQUESTED"
        );
        assert!(!ensure_called);

        // Valid directory persists pref, clears stop_requested when enabled, and invokes ensure_online.
        let valid_dir = unique_temp_path("osmat-prefs-valid-dir");
        let _ = fs::remove_dir_all(&valid_dir);
        let mut ensure_ok_called = false;
        let ok_res = apply_runner_auto_start_pref(
            &valid_dir,
            true,
            &shutting_down,
            &stop_requested,
            |_| panic!("unexpected error callback"),
            || ensure_ok_called = true,
            || "saved",
        );
        assert_eq!(ok_res, Ok("saved"));
        assert!(!stop_requested.load(Ordering::SeqCst));
        assert!(ensure_ok_called);
        assert!(load_runner_prefs_from(&valid_dir).auto_start_with_osmat);
        let _ = fs::remove_dir_all(&valid_dir);
    }
}
