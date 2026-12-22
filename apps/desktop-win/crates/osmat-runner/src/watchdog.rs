// Author: Tanner
// Pure cooldown-and-reset watchdog state machine for Osmat desktop `osmat-runner` supervision.

use std::time::{Duration, Instant};

pub const FAST_BACKOFFS_MS: [u64; 4] = [2_000, 5_000, 15_000, 30_000];
pub const COOLDOWN_RETRY_SECS: u64 = 300;
pub const HEALTHY_RESET_SECS: u64 = 60;
pub const COOLDOWN_LAST_ERROR_MSG: &str =
    "osmat-runner 连续重启 4 次均未就绪，已进入 300 秒冷却期（可点击手动启动立即重置）";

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

    /// Resets retry budget and cooldown state immediately when an external manual start,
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

    /// Records the outcome of a watchdog-initiated restart attempt.
    /// `expected_self_gen` is the epoch value expected from this watchdog's own `start_osmat_runner` call;
    /// if `gen_after` moved past `expected_self_gen`, an external reset occurred concurrently.
    /// Returns `Some(COOLDOWN_LAST_ERROR_MSG)` if the watchdog is now in cooldown after a failed attempt.
    pub fn record_restart_outcome(
        &mut self,
        ok: bool,
        now: Instant,
        expected_self_gen: u64,
        gen_after: u64,
    ) -> Option<&'static str> {
        if gen_after != expected_self_gen {
            self.last_seen_gen = gen_after;
            self.consecutive_restarts = 0;
            self.in_cooldown = false;
            self.healthy_since = now;
            return None;
        }
        self.last_seen_gen = gen_after;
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

    #[test]
    fn fast_backoffs_transition_to_300s_cooldown_without_5s_spin() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 0);
        let expected_fast = [2_000u64, 5_000, 15_000, 30_000];
        let mut gen = 0u64;

        for (idx, ms) in expected_fast.iter().enumerate() {
            let dec = wd.next_restart_decision(t0, gen);
            assert_eq!(dec.delay, Duration::from_millis(*ms));
            assert!(!dec.is_cooldown_retry);
            assert!(!dec.entered_cooldown);
            assert!(dec.cooldown_message.is_none());
            assert_eq!(wd.consecutive_restarts(), idx + 1);

            gen += 1;
            let cooldown_msg = wd.record_restart_outcome(false, t0, gen, gen);
            if idx < 3 {
                assert!(cooldown_msg.is_none());
                assert!(!wd.in_cooldown());
            } else {
                assert_eq!(cooldown_msg, Some(COOLDOWN_LAST_ERROR_MSG));
                assert!(wd.in_cooldown());
            }
        }

        // Subsequent exhausted attempts must sleep 300s (never 5s spin)
        let cd1 = wd.next_restart_decision(t0, gen);
        assert_eq!(cd1.delay, Duration::from_secs(300));
        assert!(cd1.is_cooldown_retry);
        assert!(!cd1.entered_cooldown); // already entered after 4th failure
        assert_eq!(cd1.cooldown_message, Some(COOLDOWN_LAST_ERROR_MSG));

        gen += 1;
        assert_eq!(
            wd.record_restart_outcome(false, t0, gen, gen),
            Some(COOLDOWN_LAST_ERROR_MSG)
        );

        let cd2 = wd.next_restart_decision(t0, gen);
        assert_eq!(cd2.delay, Duration::from_secs(300));
        assert!(cd2.is_cooldown_retry);
        assert_eq!(wd.consecutive_restarts(), 4);
    }

    #[test]
    fn resets_retry_budget_on_manual_epoch_bump() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 1);
        let mut gen = 1u64;
        for _ in 0..4 {
            let _ = wd.next_restart_decision(t0, gen);
            gen += 1;
            let _ = wd.record_restart_outcome(false, t0, gen, gen);
        }
        assert!(wd.in_cooldown());
        assert_eq!(wd.consecutive_restarts(), 4);

        // External manual start / restart / takeover bumps epoch
        gen += 1;
        assert!(wd.sync_reset_epoch(gen, t0));
        assert!(!wd.in_cooldown());
        assert_eq!(wd.consecutive_restarts(), 0);

        let next = wd.next_restart_decision(t0, gen);
        assert_eq!(next.delay, Duration::from_millis(2_000));
        assert!(!next.is_cooldown_retry);
    }

    #[test]
    fn resets_retry_budget_after_60s_healthy_uptime_and_clears_cooldown_on_recovery() {
        let t0 = Instant::now();
        let mut wd = RunnerWatchdogState::new(t0, 0);
        let mut gen = 0u64;
        for _ in 0..4 {
            let _ = wd.next_restart_decision(t0, gen);
            gen += 1;
            let _ = wd.record_restart_outcome(false, t0, gen, gen);
        }
        assert!(wd.in_cooldown());

        // Cooldown retry succeeds
        let cd = wd.next_restart_decision(t0 + Duration::from_secs(300), gen);
        assert_eq!(cd.delay, Duration::from_secs(300));
        gen += 1;
        let msg = wd.record_restart_outcome(true, t0 + Duration::from_secs(300), gen, gen);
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
        // Watchdog expected gen=1, but an external call bumped it to gen=2
        let msg = wd.record_restart_outcome(false, t0, 1, 2);
        assert!(msg.is_none());
        assert_eq!(wd.consecutive_restarts(), 0);
        assert_eq!(wd.last_seen_gen(), 2);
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
}
