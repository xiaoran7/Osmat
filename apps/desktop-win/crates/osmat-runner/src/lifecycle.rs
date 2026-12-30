// Author: Tanner
// Pure lifecycle helpers for managed `osmat-runner` startup wait, atomic restart, and preference persistence.

use crate::config::{is_ephemeral_workspace_path, load_runner_prefs_from, save_runner_prefs_to};
use crate::process_probe::RunnerHttpStatusProbe;
use crate::watchdog::{
    try_arm_watchdog_after_failed_boot, try_clear_stop_on_auto_start, MANAGED_STARTING_GRACE_SECS,
};
use serde::Serialize;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[path = "lifecycle_guard.rs"]
mod lifecycle_guard;
pub use lifecycle_guard::{
    check_startup_generation, commit_spawned_runner_if_current, request_managed_runner_stop,
    wait_for_legacy_runner_release, LegacyTakeoverWaitOutcome, StartupCommitOutcome,
};

pub const RUNNER_PREFS_SAVE_FAILED_MSG: &str = "保存 osmat-runner 自动启动偏好失败";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerStatus {
    pub state: String,
    pub running: bool,
    pub managed_by_osmat: bool,
    pub supervised_by: String,
    pub port_occupied_by_other: bool,
    pub runner_starting: bool,
    pub host_not_running: bool,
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

pub fn resolve_runner_starting(
    http_reachable: bool,
    http_starting: bool,
    port_conflict: bool,
) -> bool {
    !http_reachable && !port_conflict && http_starting
}

pub fn is_within_starting_grace(
    managed_pid: Option<u32>,
    started_at: Option<(u32, Instant)>,
    now: Instant,
) -> bool {
    match (managed_pid, started_at) {
        (Some(pid), Some((tracked_pid, since))) if pid == tracked_pid => {
            now.saturating_duration_since(since) < Duration::from_secs(MANAGED_STARTING_GRACE_SECS)
        }
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunnerStartWaitOutcome {
    Ready,
    ShuttingDown,
    StopRequested,
    ChildExited,
    TimedOut,
}

/// Only a live daemon reporting initialization may exceed the normal timeout.
/// The watchdog grace starts once, never renewed by a later probe.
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
    FProbe: FnMut() -> RunnerHttpStatusProbe,
    FSleep: FnMut(Duration),
{
    let start = Instant::now();
    let grace = Duration::from_secs(MANAGED_STARTING_GRACE_SECS);
    let mut check_child = || {
        if shutting_down.load(Ordering::SeqCst) {
            Some(RunnerStartWaitOutcome::ShuttingDown)
        } else if stop_requested.load(Ordering::SeqCst) {
            Some(RunnerStartWaitOutcome::StopRequested)
        } else if !is_managed_alive() {
            Some(RunnerStartWaitOutcome::ChildExited)
        } else {
            None
        }
    };
    loop {
        if let Some(outcome) = check_child() {
            return outcome;
        }
        let probe = probe_http();
        if let Some(outcome) = check_child() {
            return outcome;
        }
        if probe.reachable {
            return RunnerStartWaitOutcome::Ready;
        }
        let budget = if probe.starting {
            timeout.max(grace)
        } else {
            timeout
        };
        let remaining = budget.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return RunnerStartWaitOutcome::TimedOut;
        }
        sleep(poll_interval.min(remaining));
    }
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
    use std::sync::atomic::AtomicU64;

    fn unique_temp_path(name: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("{name}-{}-{nanos}", std::process::id()))
    }

    fn ready_probe() -> RunnerHttpStatusProbe {
        RunnerHttpStatusProbe {
            reachable: true,
            ..Default::default()
        }
    }

    #[test]
    fn only_a_starting_daemon_can_outlive_the_normal_timeout() {
        for starting in [false, true] {
            let mut polls = 0;
            let outcome = wait_for_managed_runner_ready(
                Duration::ZERO,
                Duration::ZERO,
                &AtomicBool::new(false),
                &AtomicBool::new(false),
                || true,
                || {
                    polls += 1;
                    if polls == 1 {
                        RunnerHttpStatusProbe {
                            starting,
                            ..Default::default()
                        }
                    } else {
                        ready_probe()
                    }
                },
                |_| {},
            );
            assert_eq!(
                outcome,
                if starting {
                    RunnerStartWaitOutcome::Ready
                } else {
                    RunnerStartWaitOutcome::TimedOut
                }
            );
        }
    }

    #[test]
    fn startup_requires_a_live_child_before_and_after_probing() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        for alive_at_start in [false, true] {
            let mut checks = 0;
            let mut probes = 0;
            let outcome = wait_for_managed_runner_ready(
                Duration::ZERO,
                Duration::ZERO,
                &shutting_down,
                &stop_requested,
                || {
                    checks += 1;
                    alive_at_start && checks == 1
                },
                || {
                    probes += 1;
                    ready_probe()
                },
                |_| {},
            );
            assert_eq!(outcome, RunnerStartWaitOutcome::ChildExited);
            assert_eq!(probes, usize::from(alive_at_start));
        }

        // A live child answering on the final probe succeeds.
        let ready_outcome = wait_for_managed_runner_ready(
            Duration::ZERO,
            Duration::from_millis(5),
            &shutting_down,
            &stop_requested,
            || true,
            ready_probe,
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
                RunnerHttpStatusProbe::default()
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

    #[test]
    fn request_managed_runner_stop_completes_promptly_while_slow_probe_runs() {
        let state_lock = Mutex::new(());
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let watchdog_armed = AtomicBool::new(true);
        let lifecycle_gen = AtomicU64::new(0);
        let mut wake_calls = 0usize;
        let mut reap_calls = 0usize;

        let started = Instant::now();
        let next_gen = request_managed_runner_stop(
            &state_lock,
            &shutting_down,
            &stop_requested,
            &watchdog_armed,
            &lifecycle_gen,
            || wake_calls += 1,
            || reap_calls += 1,
        );
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "stop must complete promptly when state_lock is not held by slow probes"
        );
        assert_eq!(next_gen, 1);
        assert_eq!(lifecycle_gen.load(Ordering::SeqCst), 1);
        assert!(shutting_down.load(Ordering::SeqCst));
        assert!(stop_requested.load(Ordering::SeqCst));
        assert!(!watchdog_armed.load(Ordering::SeqCst));
        assert_eq!(wake_calls, 1);
        assert_eq!(reap_calls, 2);

        // Even if state_lock is artificially held, stop never blocks indefinitely.
        let _held = state_lock.lock().unwrap();
        let blocked_started = Instant::now();
        let next_gen_2 = request_managed_runner_stop(
            &state_lock,
            &shutting_down,
            &stop_requested,
            &watchdog_armed,
            &lifecycle_gen,
            || wake_calls += 1,
            || reap_calls += 1,
        );
        assert!(
            blocked_started.elapsed() < Duration::from_millis(300),
            "stop must remain bounded even if state_lock is contended"
        );
        assert_eq!(next_gen_2, 2);
    }

    #[test]
    fn commit_spawned_runner_reaps_immediately_when_generation_is_superseded() {
        let state_lock = Mutex::new(());
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let watchdog_armed = AtomicBool::new(true);
        let lifecycle_gen = AtomicU64::new(0);
        let start_gen = lifecycle_gen.load(Ordering::SeqCst);

        // Concurrent quit supersedes `start_gen` before commit.
        let _ = request_managed_runner_stop(
            &state_lock,
            &shutting_down,
            &stop_requested,
            &watchdog_armed,
            &lifecycle_gen,
            || {},
            || {},
        );

        let mut committed = None;
        let mut reaped = None;
        let outcome = commit_spawned_runner_if_current(
            &state_lock,
            start_gen,
            &shutting_down,
            &stop_requested,
            &lifecycle_gen,
            42u32,
            |v| committed = Some(v),
            |v| reaped = Some(v),
        );
        assert_eq!(outcome, StartupCommitOutcome::ShuttingDown);
        assert_eq!(committed, None, "stale child must never be committed");
        assert_eq!(reaped, Some(42), "stale child must be reaped immediately");
    }

    #[test]
    fn legacy_takeover_wait_exits_immediately_when_shutting_down() {
        let shutting_down = AtomicBool::new(false);
        let lifecycle_gen = AtomicU64::new(3);
        let mut probes = 0usize;
        let mut sleeps = 0usize;

        let outcome = wait_for_legacy_runner_release(
            Duration::from_secs(4),
            Duration::from_millis(120),
            3,
            &shutting_down,
            &lifecycle_gen,
            || {
                probes += 1;
                shutting_down.store(true, Ordering::SeqCst);
                true
            },
            |_| sleeps += 1,
        );
        assert_eq!(outcome, LegacyTakeoverWaitOutcome::ShuttingDown);
        assert_eq!(probes, 1);
        assert_eq!(sleeps, 0, "must exit before sleeping once shutdown is set");
    }

    #[test]
    fn resolves_runner_starting_and_serializes_camel_case_field() {
        assert!(resolve_runner_starting(false, true, false));
        assert!(!resolve_runner_starting(true, true, false));
        assert!(!resolve_runner_starting(false, true, true));
        assert!(!resolve_runner_starting(false, false, false));

        let t0 = Instant::now();
        assert!(is_within_starting_grace(
            Some(42),
            Some((42, t0)),
            t0 + Duration::from_secs(MANAGED_STARTING_GRACE_SECS - 1),
        ));
        assert!(!is_within_starting_grace(
            Some(42),
            Some((42, t0)),
            t0 + Duration::from_secs(MANAGED_STARTING_GRACE_SECS),
        ));
        assert!(!is_within_starting_grace(
            Some(99),
            Some((42, t0)),
            t0 + Duration::from_secs(1),
        ));
        assert!(!is_within_starting_grace(None, Some((42, t0)), t0));

        let status = OsmatRunnerStatus {
            state: "stopped".to_string(),
            running: false,
            managed_by_osmat: true,
            supervised_by: "tauri-host".to_string(),
            port_occupied_by_other: false,
            runner_starting: true,
            host_not_running: false,
            binary_found: true,
            binary_name: Some("osmat-runner.exe".to_string()),
            binary_path: Some("C:\\Osmat\\runner\\osmat-runner.exe".to_string()),
            running_binary_path: None,
            running_binary_kind: "none".to_string(),
            port: 4200,
            console_url: "http://127.0.0.1:4200".to_string(),
            device_id: None,
            device_name: None,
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
            pid: Some(42),
            last_error: None,
        };
        let json = serde_json::to_value(&status).expect("serialize OsmatRunnerStatus");
        assert_eq!(json["runnerStarting"], serde_json::json!(true));
    }
}
