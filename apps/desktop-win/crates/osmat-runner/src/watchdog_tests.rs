// Author: Tanner
// Unit tests for `RunnerWatchdogState` backoff, cooldown, reap guard, and lifecycle classification.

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
    assert_eq!(
        format_cooldown_last_error(Some("   ")),
        COOLDOWN_LAST_ERROR_MSG
    );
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
    assert!(
        elapsed < Duration::from_secs(2),
        "cooldown sleep must wake promptly: {elapsed:?}"
    );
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

    assert!(!try_arm_watchdog_after_failed_boot(
        Some("RUNNER_STOP_REQUESTED"),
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

#[test]
fn transient_managed_probe_failures_tighten_polling_and_reset_on_recovery() {
    let t0 = Instant::now();
    let mut wd = RunnerWatchdogState::new(t0, 0);
    for _ in 0..3 {
        let _ = wd.record_healthy(t0, true);
    }
    assert_eq!(wd.poll_interval(), Duration::from_secs(30));

    // 1st and 2nd failures tighten polling to 5s without triggering reap
    assert!(!wd.record_managed_probe_failure());
    assert_eq!(wd.managed_probe_failures(), 1);
    assert_eq!(wd.idle_streak(), 0);
    assert_eq!(wd.poll_interval(), Duration::from_secs(5));

    assert!(!wd.record_managed_probe_failure());
    assert_eq!(wd.managed_probe_failures(), 2);
    assert_eq!(wd.poll_interval(), Duration::from_secs(5));

    // Healthy probe resets consecutive failure counter
    let _ = wd.record_healthy(t0 + Duration::from_secs(5), true);
    assert_eq!(wd.managed_probe_failures(), 0);
    assert_eq!(wd.poll_interval(), Duration::from_secs(15));
}

#[test]
fn consecutive_managed_probe_failures_reach_threshold_and_enter_bounded_backoff() {
    let t0 = Instant::now();
    let mut wd = RunnerWatchdogState::new(t0, 0);

    for expected in 1..MANAGED_PROBE_FAILURE_THRESHOLD {
        assert!(!wd.record_managed_probe_failure());
        assert_eq!(wd.managed_probe_failures(), expected);
    }
    assert!(wd.record_managed_probe_failure());
    assert_eq!(wd.managed_probe_failures(), MANAGED_PROBE_FAILURE_THRESHOLD);

    // Entering recovery resets probe failure counter and uses bounded fast backoff
    wd.record_unmanaged_check();
    assert_eq!(wd.managed_probe_failures(), 0);
    let dec = wd.next_restart_decision(t0, 0);
    assert_eq!(dec.delay, Duration::from_millis(FAST_BACKOFFS_MS[0]));
    assert!(!dec.is_cooldown_retry);
}

#[test]
fn reset_epoch_bump_clears_managed_probe_failures() {
    let t0 = Instant::now();
    let mut wd = RunnerWatchdogState::new(t0, 1);
    assert!(!wd.record_managed_probe_failure());
    assert!(!wd.record_managed_probe_failure());
    assert_eq!(wd.managed_probe_failures(), 2);

    assert!(wd.sync_reset_epoch(2, t0));
    assert_eq!(wd.managed_probe_failures(), 0);
}

#[test]
fn classifies_hung_managed_child_as_stopped_while_preserving_external_running() {
    assert_eq!(
        classify_runner_lifecycle_state(Some(100), true, false, Some(100), false, true),
        "managed_running"
    );
    assert_eq!(
        classify_runner_lifecycle_state(Some(100), false, false, Some(100), false, true),
        "stopped"
    );
    assert_eq!(
        classify_runner_lifecycle_state(Some(100), false, false, None, false, false),
        "stopped"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, Some(47524), false, true),
        "external_running"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, true, false, None, false, true),
        "external_running"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, None, false, true),
        "stopped"
    );
    assert_eq!(
        classify_runner_lifecycle_state(None, false, false, None, false, false),
        "binary_missing"
    );

    // Status last_error surfaces unresponsive error for hung managed child and clears once healthy
    let (hung_err, clear_hung) =
        resolve_runner_status_last_error(Some(100), false, false, false, "conflict", None);
    assert_eq!(
        hung_err.as_deref(),
        Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG)
    );
    assert!(!clear_hung);

    let (healthy_err, clear_healthy) = resolve_runner_status_last_error(
        Some(100),
        true,
        false,
        false,
        "conflict",
        Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG.to_string()),
    );
    assert!(healthy_err.is_none());
    assert!(clear_healthy);
}

#[test]
fn watchdog_reap_guard_requires_matching_pid_epoch_and_active_supervision() {
    assert!(should_reap_unresponsive_managed_pid(
        100,
        Some(100),
        false,
        false,
        true,
        true,
        false
    ));
    // Concurrent Start/Restart replaced PID or bumped reset epoch -> must NOT reap new child
    assert!(!should_reap_unresponsive_managed_pid(
        100,
        Some(200),
        false,
        false,
        true,
        true,
        false
    ));
    assert!(!should_reap_unresponsive_managed_pid(
        100,
        Some(100),
        false,
        false,
        true,
        true,
        true
    ));
    // Managed child already exited -> nothing to reap
    assert!(!should_reap_unresponsive_managed_pid(
        100, None, false, false, true, true, false
    ));
    // Shutdown, manual stop, disarmed watchdog, or auto-start disabled -> must NOT reap
    assert!(!should_reap_unresponsive_managed_pid(
        100,
        Some(100),
        true,
        false,
        true,
        true,
        false
    ));
    assert!(!should_reap_unresponsive_managed_pid(
        100,
        Some(100),
        false,
        true,
        true,
        true,
        false
    ));
    assert!(!should_reap_unresponsive_managed_pid(
        100,
        Some(100),
        false,
        false,
        false,
        true,
        false
    ));
    assert!(!should_reap_unresponsive_managed_pid(
        100,
        Some(100),
        false,
        false,
        true,
        false,
        false
    ));
}
