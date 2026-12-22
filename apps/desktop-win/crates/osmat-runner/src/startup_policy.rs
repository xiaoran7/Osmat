// Author: Tanner
// Osmat Native Runner Core — Pure Startup Reuse Policy & Watchdog Flag Transitions
// Upstream protocol attribution: xiaoran7/agenthub (MIT)

use std::sync::atomic::{AtomicBool, Ordering};

/// Lifecycle state classification for local `osmat-runner` status probing.
pub fn classify_runner_lifecycle_state(
    managed_pid: Option<u32>,
    http_reachable: bool,
    external_pid: Option<u32>,
    binary_found: bool,
) -> &'static str {
    if managed_pid.is_some() {
        "managed_running"
    } else if http_reachable || external_pid.is_some() {
        "external_running"
    } else if binary_found {
        "stopped"
    } else {
        "binary_missing"
    }
}

/// Whether the runner watchdog should be armed for an already-running (managed or external) runner.
pub fn should_arm_runner_watchdog(auto_start: bool, binary_found: bool, running: bool) -> bool {
    auto_start && binary_found && running
}

/// Inputs for deciding what `ensure_osmat_runner_online_if_enabled` should do on startup
/// or when auto-start is re-enabled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunnerStartupInput<'a> {
    pub app_shutting_down: bool,
    pub env_auto_start_disabled: bool,
    pub auto_start_with_osmat: bool,
    pub binary_found: bool,
    pub state: &'a str,
    pub running: bool,
    pub running_binary_kind: &'a str,
}

/// Pure startup decision for `ensure_osmat_runner_online_if_enabled`.
///
/// Automatic legacy takeover is intentionally absent: any active external runner
/// (including `legacy-agenthub-runner`) enters read-only reuse until the user
/// explicitly invokes `osmat_runner_takeover_legacy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunnerStartupDecision {
    Skip,
    ArmWatchdogReuse,
    StartManagedRunner,
}

pub fn decide_runner_startup_action(input: RunnerStartupInput<'_>) -> RunnerStartupDecision {
    if input.app_shutting_down
        || input.env_auto_start_disabled
        || !input.auto_start_with_osmat
        || !input.binary_found
    {
        return RunnerStartupDecision::Skip;
    }
    if input.state == "external_running"
        || input.state == "managed_running"
        || should_arm_runner_watchdog(true, input.binary_found, input.running)
    {
        return RunnerStartupDecision::ArmWatchdogReuse;
    }
    RunnerStartupDecision::StartManagedRunner
}

/// Arms `watchdog_armed` and clears `stop_requested` when `app_shutting_down` is false.
/// Returns `true` if the watchdog was armed and should be spawned.
pub fn arm_watchdog_and_clear_stop_request(
    app_shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
) -> bool {
    if app_shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    stop_requested.store(false, Ordering::SeqCst);
    watchdog_armed.store(true, Ordering::SeqCst);
    true
}

/// Clears `stop_requested` when auto-start is enabled and the app is not shutting down.
/// Returns `true` if `stop_requested` was cleared.
pub fn reset_stop_request_on_auto_start(
    enabled: bool,
    app_shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
) -> bool {
    if !enabled || app_shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    stop_requested.store(false, Ordering::SeqCst);
    true
}

/// Whether the runner watchdog loop should remain idle on the current tick.
pub fn should_watchdog_stay_idle(
    watchdog_armed: bool,
    stop_requested: bool,
    auto_start_with_osmat: bool,
) -> bool {
    !watchdog_armed || stop_requested || !auto_start_with_osmat
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_runner_lifecycle_states() {
        assert_eq!(classify_runner_lifecycle_state(Some(100), false, Some(100), true), "managed_running");
        assert_eq!(classify_runner_lifecycle_state(None, false, Some(47524), true), "external_running");
        assert_eq!(classify_runner_lifecycle_state(None, true, None, true), "external_running");
        assert_eq!(classify_runner_lifecycle_state(None, false, None, true), "stopped");
        assert_eq!(classify_runner_lifecycle_state(None, false, None, false), "binary_missing");
    }

    #[test]
    fn external_legacy_runner_enters_readonly_reuse_without_takeover() {
        let decision = decide_runner_startup_action(RunnerStartupInput {
            app_shutting_down: false,
            env_auto_start_disabled: false,
            auto_start_with_osmat: true,
            binary_found: true,
            state: "external_running",
            running: true,
            running_binary_kind: "legacy-agenthub-runner",
        });
        assert_eq!(decision, RunnerStartupDecision::ArmWatchdogReuse);
    }

    #[test]
    fn external_osmat_and_managed_runners_reuse_and_stopped_starts_managed() {
        for (state, kind) in [
            ("external_running", "osmat-runner"),
            ("external_running", "unknown"),
            ("managed_running", "osmat-runner"),
        ] {
            let decision = decide_runner_startup_action(RunnerStartupInput {
                app_shutting_down: false,
                env_auto_start_disabled: false,
                auto_start_with_osmat: true,
                binary_found: true,
                state,
                running: true,
                running_binary_kind: kind,
            });
            assert_eq!(decision, RunnerStartupDecision::ArmWatchdogReuse);
        }

        let start = decide_runner_startup_action(RunnerStartupInput {
            app_shutting_down: false,
            env_auto_start_disabled: false,
            auto_start_with_osmat: true,
            binary_found: true,
            state: "stopped",
            running: false,
            running_binary_kind: "none",
        });
        assert_eq!(start, RunnerStartupDecision::StartManagedRunner);
    }

    #[test]
    fn skips_startup_when_disabled_shutting_down_or_binary_missing() {
        let cases = [
            (true, false, true, true),
            (false, true, true, true),
            (false, false, false, true),
            (false, false, true, false),
        ];
        for (shutting_down, env_disabled, auto_start, binary_found) in cases {
            let decision = decide_runner_startup_action(RunnerStartupInput {
                app_shutting_down: shutting_down,
                env_auto_start_disabled: env_disabled,
                auto_start_with_osmat: auto_start,
                binary_found,
                state: "stopped",
                running: false,
                running_binary_kind: "none",
            });
            assert_eq!(decision, RunnerStartupDecision::Skip);
        }
    }

    #[test]
    fn stop_and_reenable_clears_stop_flag_and_arms_watchdog_for_handoff() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(true);
        let watchdog_armed = AtomicBool::new(false);

        // Before re-enable: watchdog is idle because stop was requested and watchdog disarmed.
        assert!(should_watchdog_stay_idle(
            watchdog_armed.load(Ordering::SeqCst),
            stop_requested.load(Ordering::SeqCst),
            true,
        ));

        // Disabling auto-start must not clear stop_requested.
        assert!(!reset_stop_request_on_auto_start(false, &shutting_down, &stop_requested));
        assert!(stop_requested.load(Ordering::SeqCst));

        // Re-enabling auto-start clears stop_requested and arming watchdog activates recovery.
        assert!(reset_stop_request_on_auto_start(true, &shutting_down, &stop_requested));
        assert!(!stop_requested.load(Ordering::SeqCst));

        // Even if stop_requested was still set when ensure_osmat_runner_online_if_enabled runs,
        // arm_watchdog_and_clear_stop_request clears it and arms watchdog.
        stop_requested.store(true, Ordering::SeqCst);
        assert!(arm_watchdog_and_clear_stop_request(&shutting_down, &stop_requested, &watchdog_armed));
        assert!(!stop_requested.load(Ordering::SeqCst));
        assert!(watchdog_armed.load(Ordering::SeqCst));
        assert!(!should_watchdog_stay_idle(
            watchdog_armed.load(Ordering::SeqCst),
            stop_requested.load(Ordering::SeqCst),
            true,
        ));
    }

    #[test]
    fn shutdown_flag_prevents_clearing_stop_request_or_arming_watchdog() {
        let shutting_down = AtomicBool::new(true);
        let stop_requested = AtomicBool::new(true);
        let watchdog_armed = AtomicBool::new(false);

        assert!(!reset_stop_request_on_auto_start(true, &shutting_down, &stop_requested));
        assert!(stop_requested.load(Ordering::SeqCst));

        assert!(!arm_watchdog_and_clear_stop_request(&shutting_down, &stop_requested, &watchdog_armed));
        assert!(stop_requested.load(Ordering::SeqCst));
        assert!(!watchdog_armed.load(Ordering::SeqCst));
        assert!(should_watchdog_stay_idle(
            watchdog_armed.load(Ordering::SeqCst),
            stop_requested.load(Ordering::SeqCst),
            true,
        ));
    }
}
