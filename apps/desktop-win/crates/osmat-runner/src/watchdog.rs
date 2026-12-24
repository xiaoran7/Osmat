// Author: Tanner
// Pure cooldown-and-reset watchdog state machine for Osmat desktop `osmat-runner` supervision.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub const FAST_BACKOFFS_MS: [u64; 4] = [2_000, 5_000, 15_000, 30_000];
pub const COOLDOWN_RETRY_SECS: u64 = 300;
pub const HEALTHY_RESET_SECS: u64 = 60;
pub const COOLDOWN_LAST_ERROR_MSG: &str =
    "osmat-runner 连续重启 4 次均未就绪，已进入 300 秒冷却期（可点击手动启动立即重置）";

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

/// Arms the watchdog after a failed auto-start boot so transient errors
/// (`RUNNER_START_TIMEOUT`, `RUNNER_PORT_CONFLICT`, `RUNNER_SPAWN_FAILED`, etc.)
/// enter bounded backoff recovery instead of leaving the runner permanently stopped.
pub fn try_arm_watchdog_after_failed_boot(
    error_code: Option<&str>,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
) -> bool {
    if shutting_down.load(Ordering::SeqCst)
        || stop_requested.load(Ordering::SeqCst)
        || error_code == Some("RUNNER_BINARY_NOT_FOUND")
    {
        return false;
    }
    stop_requested.store(false, Ordering::SeqCst);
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
    healthy_since: Instant,
    last_seen_gen: u64,
    in_cooldown: bool,
}

impl RunnerWatchdogState {
    pub fn new(now: Instant, initial_gen: u64) -> Self {
        Self {
            consecutive_restarts: 0,
            idle_streak: 0,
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
            self.in_cooldown = false;
            self.healthy_since = now;
            return true;
        }
        false
    }

    /// Called when watchdog is disarmed, stop was requested, or auto-start is disabled.
    pub fn record_idle(&mut self) {
        self.idle_streak = self.idle_streak.saturating_add(1);
    }

    /// Called when the runner is observed healthy (managed or external).
    /// Returns `true` if the watchdog transitioned out of cooldown and should clear cooldown `last_error`.
    pub fn record_healthy(&mut self, now: Instant, is_managed: bool) -> bool {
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

    /// Called when the managed child is no longer alive and we must probe/recover.
    pub fn record_unmanaged_check(&mut self) {
        self.idle_streak = 0;
    }

    /// Computes the next restart delay. Uses fast backoffs (2s, 5s, 15s, 30s) for the first
    /// four consecutive failures, then switches to a 300-second cooldown retry interval.
    pub fn next_restart_decision(&mut self, now: Instant, reset_gen: u64) -> WatchdogRestartDecision {
        self.sync_reset_epoch(reset_gen, now);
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
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    #[test]
    fn fast_backoffs_transition_to_300s_cooldown_without_5s_spin() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 0);
        let expected_fast = [2_000u64, 5_000, 15_000, 30_000];

        for (idx, ms) in expected_fast.iter().enumerate() {
            let dec = wd.next_restart_decision(t0, 0);
            assert_eq!(dec.delay, Duration::from_millis(*ms));
            assert!(!dec.is_cooldown_retry);
            assert!(!dec.entered_cooldown);
            assert!(dec.cooldown_message.is_none());
            assert_eq!(wd.consecutive_restarts(), idx + 1);

            let cooldown_msg = wd.record_restart_outcome(false, t0, 0);
            if idx < 3 {
                assert!(cooldown_msg.is_none());
                assert!(!wd.in_cooldown());
            } else {
                assert_eq!(cooldown_msg, Some(COOLDOWN_LAST_ERROR_MSG));
                assert!(wd.in_cooldown());
            }
        }

        // Subsequent exhausted attempts must sleep 300s (never 5s spin)
        let cd1 = wd.next_restart_decision(t0, 0);
        assert_eq!(cd1.delay, Duration::from_secs(300));
        assert!(cd1.is_cooldown_retry);
        assert!(!cd1.entered_cooldown);
        assert_eq!(cd1.cooldown_message, Some(COOLDOWN_LAST_ERROR_MSG));

        assert_eq!(
            wd.record_restart_outcome(false, t0, 0),
            Some(COOLDOWN_LAST_ERROR_MSG)
        );

        let cd2 = wd.next_restart_decision(t0, 0);
        assert_eq!(cd2.delay, Duration::from_secs(300));
        assert!(cd2.is_cooldown_retry);
        assert_eq!(wd.consecutive_restarts(), 4);
    }

    #[test]
    fn resets_retry_budget_on_manual_epoch_bump() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 1);
        for _ in 0..4 {
            let _ = wd.next_restart_decision(t0, 1);
            let _ = wd.record_restart_outcome(false, t0, 1);
        }
        assert!(wd.in_cooldown());
        assert_eq!(wd.consecutive_restarts(), 4);

        // External manual start / restart / takeover bumps epoch
        assert!(wd.sync_reset_epoch(2, t0));
        assert!(!wd.in_cooldown());
        assert_eq!(wd.consecutive_restarts(), 0);

        let next = wd.next_restart_decision(t0, 2);
        assert_eq!(next.delay, Duration::from_millis(2_000));
        assert!(!next.is_cooldown_retry);
    }

    #[test]
    fn resets_retry_budget_after_60s_healthy_uptime_and_clears_cooldown_on_recovery() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 0);
        for _ in 0..4 {
            let _ = wd.next_restart_decision(t0, 0);
            let _ = wd.record_restart_outcome(false, t0, 0);
        }
        assert!(wd.in_cooldown());

        // Cooldown retry succeeds
        let cd = wd.next_restart_decision(t0 + Duration::from_secs(300), 0);
        assert_eq!(cd.delay, Duration::from_secs(300));
        let msg = wd.record_restart_outcome(true, t0 + Duration::from_secs(300), 0);
        assert!(msg.is_none());
        assert!(!wd.in_cooldown());
        assert_eq!(wd.consecutive_restarts(), 4);

        // 59s healthy: still not reset
        assert!(!wd.record_healthy(t0 + Duration::from_secs(359), true));
        assert_eq!(wd.consecutive_restarts(), 4);

        // 60s healthy: counter resets to 0
        assert!(!wd.record_healthy(t0 + Duration::from_secs(360), true));
        assert_eq!(wd.consecutive_restarts(), 0);
    }

    #[test]
    fn concurrent_external_epoch_bump_during_self_restart_resets_counter() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 0);
        let _ = wd.next_restart_decision(t0, 0);
        assert_eq!(wd.consecutive_restarts(), 1);
        let msg = wd.record_restart_outcome(false, t0, 1);
        assert!(msg.is_none());
        assert_eq!(wd.consecutive_restarts(), 0);
        assert_eq!(wd.last_seen_gen(), 1);
    }

    #[test]
    fn poll_interval_scales_with_idle_streak() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 0);
        assert_eq!(wd.poll_interval(), Duration::from_secs(5));
        wd.record_idle();
        assert_eq!(wd.poll_interval(), Duration::from_secs(15));
        wd.record_idle();
        assert_eq!(wd.poll_interval(), Duration::from_secs(15));
        wd.record_idle();
        assert_eq!(wd.poll_interval(), Duration::from_secs(30));
        wd.record_unmanaged_check();
        assert_eq!(wd.poll_interval(), Duration::from_secs(5));
    }

    #[test]
    fn cooldown_error_preserves_root_cause_without_duplication() {
        let with_cause = format_cooldown_last_error(Some("stderr: bind failed"));
        assert!(with_cause.contains(COOLDOWN_LAST_ERROR_MSG));
        assert!(with_cause.contains("stderr: bind failed"));

        let idempotent = format_cooldown_last_error(Some(&with_cause));
        assert_eq!(idempotent, with_cause);

        assert_eq!(format_cooldown_last_error(None), COOLDOWN_LAST_ERROR_MSG);
        assert_eq!(format_cooldown_last_error(Some("   ")), COOLDOWN_LAST_ERROR_MSG);
    }

    #[test]
    fn interruptible_sleep_wakes_promptly_on_epoch_bump() {
        let gen = Arc::new(AtomicU64::new(1));
        let bumper = Arc::clone(&gen);
        let start = Instant::now();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            bumper.fetch_add(1, Ordering::SeqCst);
        });
        let woke = sleep_interruptible(Duration::from_secs(300), Duration::from_millis(25), || {
            gen.load(Ordering::SeqCst) != 1
        });
        let elapsed = start.elapsed();
        let _ = handle.join();
        assert!(woke);
        assert!(elapsed < Duration::from_secs(2), "cooldown sleep must wake promptly: {elapsed:?}");
    }

    #[test]
    fn external_runner_stop_rejection_preserves_watchdog_and_stop_flags() {
        let stop_requested = AtomicBool::new(false);
        let watchdog_armed = AtomicBool::new(true);

        assert!(!try_disarm_watchdog_for_stop(
            "external_running",
            &stop_requested,
            &watchdog_armed
        ));
        assert!(!stop_requested.load(Ordering::SeqCst));
        assert!(watchdog_armed.load(Ordering::SeqCst));

        assert!(try_disarm_watchdog_for_stop(
            "managed_running",
            &stop_requested,
            &watchdog_armed
        ));
        assert!(stop_requested.load(Ordering::SeqCst));
        assert!(!watchdog_armed.load(Ordering::SeqCst));
    }

    #[test]
    fn failed_auto_start_arms_watchdog_only_for_transient_errors() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(false);
        let watchdog_armed = AtomicBool::new(false);

        assert!(!try_arm_watchdog_after_failed_boot(
            Some("RUNNER_BINARY_NOT_FOUND"),
            &shutting_down,
            &stop_requested,
            &watchdog_armed
        ));
        assert!(!watchdog_armed.load(Ordering::SeqCst));

        stop_requested.store(true, Ordering::SeqCst);
        assert!(!try_arm_watchdog_after_failed_boot(
            Some("RUNNER_START_TIMEOUT"),
            &shutting_down,
            &stop_requested,
            &watchdog_armed
        ));
        assert!(!watchdog_armed.load(Ordering::SeqCst));
        assert!(stop_requested.load(Ordering::SeqCst));

        stop_requested.store(false, Ordering::SeqCst);
        shutting_down.store(true, Ordering::SeqCst);
        assert!(!try_arm_watchdog_after_failed_boot(
            Some("RUNNER_PORT_CONFLICT"),
            &shutting_down,
            &stop_requested,
            &watchdog_armed
        ));
        assert!(!watchdog_armed.load(Ordering::SeqCst));

        shutting_down.store(false, Ordering::SeqCst);
        assert!(try_arm_watchdog_after_failed_boot(
            Some("RUNNER_START_TIMEOUT"),
            &shutting_down,
            &stop_requested,
            &watchdog_armed
        ));
        assert!(watchdog_armed.load(Ordering::SeqCst));
        assert!(!stop_requested.load(Ordering::SeqCst));
    }
}
