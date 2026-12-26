// Author: Tanner
// Pure cooldown-and-reset watchdog state machine for Osmat desktop `osmat-runner` supervision.

use crate::process_probe::{
    format_port_conflict_message, DetectedRunnerProcess, LocalRunnerLiveProbe,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const FAST_BACKOFFS_MS: [u64; 4] = [2_000, 5_000, 15_000, 30_000];
pub const COOLDOWN_RETRY_SECS: u64 = 300;
pub const HEALTHY_RESET_SECS: u64 = 60;
pub const MANAGED_PROBE_FAILURE_THRESHOLD: u32 = 3;
pub const MANAGED_STARTING_GRACE_SECS: u64 = 30;
pub const COOLDOWN_LAST_ERROR_MSG: &str =
    "osmat-runner 连续重启 4 次均未就绪，已进入 300 秒冷却期（可点击手动启动立即重置）";
pub const MANAGED_UNRESPONSIVE_LAST_ERROR_MSG: &str =
    "osmat-runner 进程存活但本地 HTTP 状态接口无响应";

/// Classifies the desktop runner lifecycle state into the 4 stable protocol values
/// (`managed_running`, `external_running`, `stopped`, `binary_missing`).
/// A live managed PID requires HTTP reachability to be classified as `managed_running`;
/// when `managed_pid.is_some()` and `!http_reachable`, it returns `stopped` so callers
/// surface `running: false` and can reap/restart the hung child.
pub fn classify_runner_lifecycle_state(
    managed_pid: Option<u32>,
    http_reachable: bool,
    http_unauthorized: bool,
    external_pid: Option<u32>,
    port_conflict: bool,
    binary_found: bool,
) -> &'static str {
    if managed_pid.is_some() {
        if http_reachable {
            "managed_running"
        } else {
            "stopped"
        }
    } else if !port_conflict && (http_reachable || http_unauthorized || external_pid.is_some()) {
        "external_running"
    } else if binary_found {
        "stopped"
    } else {
        "binary_missing"
    }
}

/// Validates preconditions before `takeover_legacy_runner` terminates any legacy process.
/// Returns the verified legacy processes to stop, or `(error_code, message)` if takeover must abort.
pub fn validate_legacy_takeover_preconditions(
    live: &LocalRunnerLiveProbe,
) -> Result<Vec<DetectedRunnerProcess>, (&'static str, String)> {
    if live.port_occupied_by_other {
        return Err((
            "RUNNER_PORT_CONFLICT",
            format_port_conflict_message(live.port),
        ));
    }
    if live
        .running_processes
        .iter()
        .any(|p| p.kind != "legacy-agenthub-runner")
    {
        return Err((
            "NON_LEGACY_PORT_OCCUPANT",
            "检测到非旧版 agenthub-runner 进程正在运行，为安全起见未自动终止".to_string(),
        ));
    }
    let legacy_procs: Vec<DetectedRunnerProcess> = live
        .running_processes
        .iter()
        .filter(|p| p.kind == "legacy-agenthub-runner")
        .cloned()
        .collect();
    if legacy_procs.is_empty()
        && (live.http_reachable
            || live.http_starting
            || live.http_host_not_running
            || live.http_unauthorized)
    {
        return Err((
            "NON_LEGACY_PORT_OCCUPANT",
            "端口被非旧版 agenthub-runner 进程占用，为安全起见未自动终止".to_string(),
        ));
    }
    Ok(legacy_procs)
}

/// Resolves `last_error` for desktop runner status, returning `(effective_last_error, should_clear_stored)`.
pub fn resolve_runner_status_last_error(
    managed_pid: Option<u32>,
    http_reachable: bool,
    http_starting: bool,
    port_conflict: bool,
    conflict_msg: &str,
    prev_error: Option<String>,
) -> (Option<String>, bool) {
    if port_conflict {
        return (Some(conflict_msg.to_string()), false);
    }
    if managed_pid.is_some() && !http_reachable && !http_starting {
        return (Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG.to_string()), false);
    }
    if prev_error.as_deref() == Some(conflict_msg)
        || prev_error.as_deref() == Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG)
    {
        return (None, true);
    }
    (prev_error, false)
}

/// Returns `true` only when wake/focus/boot auto-ensure is permitted to start or arm
/// `osmat-runner`. Respects shutdown, explicit user stop requests, env override (`"0"`),
/// and the persisted `auto_start_with_osmat` preference.
pub fn should_auto_ensure_runner_online(
    shutting_down: bool,
    stop_requested: bool,
    env_auto_start: Option<&str>,
    auto_start_with_osmat: bool,
) -> bool {
    !shutting_down && !stop_requested && env_auto_start != Some("0") && auto_start_with_osmat
}

/// Preserves the underlying failure root cause when entering cooldown without duplicating the prefix.
pub fn format_cooldown_last_error(root_cause: Option<&str>) -> String {
    let cause = root_cause.map(str::trim).filter(|s| !s.is_empty());
    match cause {
        Some(c) if c.contains(COOLDOWN_LAST_ERROR_MSG) => c.to_string(),
        Some(c) => format!("{COOLDOWN_LAST_ERROR_MSG}；最近错误：{c}"),
        None => COOLDOWN_LAST_ERROR_MSG.to_string(),
    }
}

/// Sleeps up to `total` in bounded `slice` steps, returning `true` immediately when `should_wake` triggers.
pub fn sleep_interruptible(
    total: Duration,
    slice: Duration,
    mut should_wake: impl FnMut() -> bool,
) -> bool {
    let step = if slice.is_zero() {
        Duration::from_millis(50)
    } else {
        slice
    };
    let deadline = Instant::now() + total;
    while !should_wake() {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        if remaining.is_zero() {
            return false;
        }
        std::thread::sleep(remaining.min(step));
    }
    true
}

/// Clears `stop_requested` when auto-start is re-enabled, unless the app is shutting down.
pub fn try_clear_stop_on_auto_start(
    enabled: bool,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
) -> bool {
    if !enabled || shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    stop_requested.store(false, Ordering::SeqCst);
    true
}

/// Arms the watchdog and clears `stop_requested` for explicit manual actions,
/// unless the app is shutting down.
pub fn try_arm_watchdog_and_clear_stop(
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
) -> bool {
    if shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    stop_requested.store(false, Ordering::SeqCst);
    watchdog_armed.store(true, Ordering::SeqCst);
    true
}

/// Arms the watchdog for automatic paths without ever clearing `stop_requested`.
/// Returns `false` if the app is shutting down or a manual stop was requested.
pub fn try_arm_watchdog_if_not_stopped(
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
) -> bool {
    if shutting_down.load(Ordering::SeqCst) || stop_requested.load(Ordering::SeqCst) {
        return false;
    }
    watchdog_armed.store(true, Ordering::SeqCst);
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoEnsureAction {
    Skipped,
    ArmedWatchdog,
    StartedRunner,
}

/// Orchestrates wake/focus/boot auto-ensure with `lock`-serialized re-validation so a
/// concurrent manual stop, shutdown, or auto-start disable arriving during `probe_status`
/// cannot be overwritten by arming the watchdog or starting the runner.
pub fn run_auto_ensure_runner_online<S, FGuard, FProbe, FMeta, FArm, FStart>(
    lock: &Mutex<()>,
    mut can_auto_ensure: FGuard,
    mut probe_status: FProbe,
    status_meta: FMeta,
    mut arm_watchdog_locked: FArm,
    mut start_runner_locked: FStart,
) -> (S, AutoEnsureAction)
where
    FGuard: FnMut() -> bool,
    FProbe: FnMut() -> S,
    FMeta: Fn(&S) -> (bool, bool),
    FArm: FnMut(),
    FStart: FnMut() -> S,
{
    if !can_auto_ensure() {
        return (probe_status(), AutoEnsureAction::Skipped);
    }
    let current = probe_status();
    let (binary_found, running) = status_meta(&current);
    if !binary_found {
        return (current, AutoEnsureAction::Skipped);
    }
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if !can_auto_ensure() {
        drop(_guard);
        return (probe_status(), AutoEnsureAction::Skipped);
    }
    if running {
        arm_watchdog_locked();
        return (current, AutoEnsureAction::ArmedWatchdog);
    }
    let started = start_runner_locked();
    (started, AutoEnsureAction::StartedRunner)
}

/// Disarms the watchdog and records a user stop request unless the active runner
/// is an externally started process (`external_running`), which must stay protected
/// without losing future automatic takeover once it exits.
pub fn try_disarm_watchdog_for_stop(
    state: &str,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
) -> bool {
    if state == "external_running" {
        return false;
    }
    stop_requested.store(true, Ordering::SeqCst);
    watchdog_armed.store(false, Ordering::SeqCst);
    true
}

/// Verifies under `runner_lock` that the watchdog is still allowed to reap the exact
/// managed child PID that failed HTTP liveness probing.
pub fn should_reap_unresponsive_managed_pid(
    probed_pid: u32,
    current_managed_pid: Option<u32>,
    shutting_down: bool,
    stop_requested: bool,
    watchdog_armed: bool,
    auto_start_enabled: bool,
    epoch_changed: bool,
) -> bool {
    !shutting_down
        && !stop_requested
        && watchdog_armed
        && auto_start_enabled
        && !epoch_changed
        && current_managed_pid == Some(probed_pid)
}

/// Arms the watchdog after a failed auto-start boot so transient errors
/// (`RUNNER_START_TIMEOUT`, `RUNNER_PORT_CONFLICT`, `RUNNER_SPAWN_FAILED`, etc.)
/// enter bounded backoff recovery instead of leaving the runner permanently stopped.
/// Never clears `stop_requested`.
pub fn try_arm_watchdog_after_failed_boot(
    error_code: Option<&str>,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
) -> bool {
    if shutting_down.load(Ordering::SeqCst)
        || stop_requested.load(Ordering::SeqCst)
        || matches!(
            error_code,
            Some("RUNNER_BINARY_NOT_FOUND") | Some("RUNNER_STOP_REQUESTED")
        )
    {
        return false;
    }
    watchdog_armed.store(true, Ordering::SeqCst);
    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchdogRestartDecision {
    pub delay: Duration,
    pub is_cooldown_retry: bool,
    pub entered_cooldown: bool,
    pub cooldown_message: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct RunnerWatchdogState {
    consecutive_restarts: usize,
    idle_streak: u32,
    managed_probe_failures: u32,
    starting_since: Option<(u32, Instant)>,
    healthy_since: Instant,
    last_seen_gen: u64,
    in_cooldown: bool,
}

impl RunnerWatchdogState {
    pub fn new(now: Instant, initial_gen: u64) -> Self {
        Self {
            consecutive_restarts: 0,
            idle_streak: 0,
            managed_probe_failures: 0,
            starting_since: None,
            healthy_since: now,
            last_seen_gen: initial_gen,
            in_cooldown: false,
        }
    }

    pub fn consecutive_restarts(&self) -> usize {
        self.consecutive_restarts
    }

    pub fn in_cooldown(&self) -> bool {
        self.in_cooldown
    }

    pub fn idle_streak(&self) -> u32 {
        self.idle_streak
    }

    pub fn managed_probe_failures(&self) -> u32 {
        self.managed_probe_failures
    }

    pub fn last_seen_gen(&self) -> u64 {
        self.last_seen_gen
    }

    /// Adaptive poll interval: 5s -> 15s -> 30s when stably idle/healthy.
    pub fn poll_interval(&self) -> Duration {
        let secs = if self.idle_streak >= 3 {
            30
        } else if self.idle_streak >= 1 {
            15
        } else {
            5
        };
        Duration::from_secs(secs)
    }

    /// Resets retry budget and cooldown state immediately when a manual start,
    /// restart, or legacy takeover bumps the atomic reset epoch.
    pub fn sync_reset_epoch(&mut self, reset_gen: u64, now: Instant) -> bool {
        if reset_gen != self.last_seen_gen {
            self.last_seen_gen = reset_gen;
            self.consecutive_restarts = 0;
            self.managed_probe_failures = 0;
            self.starting_since = None;
            self.in_cooldown = false;
            self.healthy_since = now;
            return true;
        }
        false
    }

    /// Called when watchdog is disarmed, stop was requested, or auto-start is disabled.
    pub fn record_idle(&mut self) {
        self.managed_probe_failures = 0;
        self.starting_since = None;
        self.idle_streak = self.idle_streak.saturating_add(1);
    }

    /// Called when the runner is observed healthy (managed or external).
    /// Returns `true` if the watchdog transitioned out of cooldown and should clear cooldown `last_error`.
    pub fn record_healthy(&mut self, now: Instant, is_managed: bool) -> bool {
        self.managed_probe_failures = 0;
        self.starting_since = None;
        let exited_cooldown = self.in_cooldown;
        if exited_cooldown {
            self.in_cooldown = false;
            self.healthy_since = now;
        } else if now.saturating_duration_since(self.healthy_since)
            >= Duration::from_secs(HEALTHY_RESET_SECS)
        {
            self.consecutive_restarts = 0;
        }
        if is_managed {
            self.idle_streak = self.idle_streak.saturating_add(1);
        }
        exited_cooldown
    }

    /// Records a `daemon_starting` probe for `pid` with a bounded per-PID grace window
    /// (`MANAGED_STARTING_GRACE_SECS`). Returns `true` while `pid` is within grace (tightening
    /// polling to 5s and clearing probe failures so brief startups are not falsely killed),
    /// and `false` once grace expires so callers fall through to `record_managed_probe_failure()`.
    pub fn record_managed_starting(&mut self, pid: u32, now: Instant) -> bool {
        self.idle_streak = 0;
        let started_at = match self.starting_since {
            Some((tracked_pid, since)) if tracked_pid == pid => since,
            _ => {
                self.starting_since = Some((pid, now));
                now
            }
        };
        if now.saturating_duration_since(started_at)
            < Duration::from_secs(MANAGED_STARTING_GRACE_SECS)
        {
            self.managed_probe_failures = 0;
            true
        } else {
            false
        }
    }

    /// Records a failed HTTP liveness probe while the managed child PID is still alive.
    /// Drops `idle_streak` to `0` to tighten polling to 5s for confirmation, and returns
    /// `true` once consecutive failures reach `MANAGED_PROBE_FAILURE_THRESHOLD`.
    pub fn record_managed_probe_failure(&mut self) -> bool {
        self.idle_streak = 0;
        self.managed_probe_failures = self.managed_probe_failures.saturating_add(1);
        self.managed_probe_failures >= MANAGED_PROBE_FAILURE_THRESHOLD
    }

    /// Called when the managed child is no longer alive and we must probe/recover.
    pub fn record_unmanaged_check(&mut self) {
        self.idle_streak = 0;
        self.managed_probe_failures = 0;
        self.starting_since = None;
    }

    /// Computes the next restart delay. Uses fast backoffs (2s, 5s, 15s, 30s) for the first
    /// four consecutive failures, then switches to a 300-second cooldown retry interval.
    pub fn next_restart_decision(
        &mut self,
        now: Instant,
        reset_gen: u64,
    ) -> WatchdogRestartDecision {
        self.sync_reset_epoch(reset_gen, now);
        self.managed_probe_failures = 0;
        self.starting_since = None;
        if self.consecutive_restarts < FAST_BACKOFFS_MS.len() {
            let delay = Duration::from_millis(FAST_BACKOFFS_MS[self.consecutive_restarts]);
            self.consecutive_restarts += 1;
            self.in_cooldown = false;
            return WatchdogRestartDecision {
                delay,
                is_cooldown_retry: false,
                entered_cooldown: false,
                cooldown_message: None,
            };
        }
        let was_in_cooldown = self.in_cooldown;
        self.in_cooldown = true;
        WatchdogRestartDecision {
            delay: Duration::from_secs(COOLDOWN_RETRY_SECS),
            is_cooldown_retry: true,
            entered_cooldown: !was_in_cooldown,
            cooldown_message: Some(COOLDOWN_LAST_ERROR_MSG),
        }
    }

    /// Records the outcome of a watchdog-initiated restart attempt (which does NOT bump the reset epoch).
    /// If `current_gen` moved past `last_seen_gen`, a manual action occurred concurrently and resets budget.
    pub fn record_restart_outcome(
        &mut self,
        ok: bool,
        now: Instant,
        current_gen: u64,
    ) -> Option<&'static str> {
        if self.sync_reset_epoch(current_gen, now) {
            return None;
        }
        if ok {
            self.healthy_since = now;
            self.in_cooldown = false;
            self.managed_probe_failures = 0;
            self.starting_since = None;
            return None;
        }
        if self.consecutive_restarts >= FAST_BACKOFFS_MS.len() {
            self.in_cooldown = true;
            return Some(COOLDOWN_LAST_ERROR_MSG);
        }
        None
    }
}

#[cfg(test)]
#[path = "watchdog_tests.rs"]
mod tests;
