// Author: Tanner
// Osmat — Managed `osmat-runner` Watchdog Supervision Loop (extracted from runner_runtime.rs)

use super::*;

pub(super) fn spawn_runner_watchdog_once() {
    if WATCHDOG_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    thread::spawn(|| {
        let mut wd =
            RunnerWatchdogState::new(Instant::now(), WATCHDOG_RESET_GEN.load(Ordering::SeqCst));
        loop {
            if !APP_SHUTTING_DOWN.load(Ordering::SeqCst)
                && WATCHDOG_RESET_GEN.load(Ordering::SeqCst) == wd.last_seen_gen()
            {
                let _ = global_wake().wait_or_wake(wd.poll_interval());
            }
            if APP_SHUTTING_DOWN.load(Ordering::SeqCst) {
                break;
            }
            wd.sync_reset_epoch(WATCHDOG_RESET_GEN.load(Ordering::SeqCst), Instant::now());
            if !WATCHDOG_ARMED.load(Ordering::SeqCst)
                || RUNNER_STOP_REQUESTED.load(Ordering::SeqCst)
                || !load_runner_prefs().auto_start_with_osmat
            {
                wd.record_idle();
                continue;
            }
            if let Some(probed_pid) = is_managed_runner_alive() {
                let port = configured_runner_port();
                let probe = probe_runner_http_api(port, 1_500);
                let probe_now = Instant::now();
                if probe.reachable {
                    if wd.record_healthy(probe_now, true)
                        || get_last_error().as_deref() == Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG)
                    {
                        set_last_error(None);
                    }
                    continue;
                }
                if probe.starting && wd.record_managed_starting(probed_pid, probe_now) {
                    if get_last_error().as_deref() == Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG) {
                        set_last_error(None);
                    }
                    continue;
                }
                if !wd.record_managed_probe_failure() {
                    continue;
                }
                let reaped = {
                    let _guard = runner_lock().lock().unwrap_or_else(|e| e.into_inner());
                    let epoch_changed = wd.sync_reset_epoch(
                        WATCHDOG_RESET_GEN.load(Ordering::SeqCst),
                        Instant::now(),
                    );
                    let current_pid = is_managed_runner_alive();
                    if !should_reap_unresponsive_managed_pid(
                        probed_pid,
                        current_pid,
                        APP_SHUTTING_DOWN.load(Ordering::SeqCst),
                        RUNNER_STOP_REQUESTED.load(Ordering::SeqCst),
                        WATCHDOG_ARMED.load(Ordering::SeqCst),
                        load_runner_prefs().auto_start_with_osmat,
                        epoch_changed,
                    ) {
                        if current_pid != Some(probed_pid) {
                            wd.record_unmanaged_check();
                        }
                        false
                    } else {
                        let confirm = probe_runner_http_api(port, 500);
                        let confirm_now = Instant::now();
                        if confirm.reachable {
                            if wd.record_healthy(confirm_now, true)
                                || get_last_error().as_deref()
                                    == Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG)
                            {
                                set_last_error(None);
                            }
                            false
                        } else if confirm.starting
                            && wd.record_managed_starting(probed_pid, confirm_now)
                        {
                            if get_last_error().as_deref()
                                == Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG)
                            {
                                set_last_error(None);
                            }
                            false
                        } else {
                            set_last_error(Some(MANAGED_UNRESPONSIVE_LAST_ERROR_MSG.to_string()));
                            reap_managed_runner_locked();
                            true
                        }
                    }
                };
                if !reaped {
                    continue;
                }
            }
            wd.record_unmanaged_check();
            let port = configured_runner_port();
            let live_now = probe_local_runner_live(
                port,
                &osmat_runner_home_dir(),
                &legacy_agenthub_home_dir(),
            );
            let conflict_now = live_now.port_occupied_by_other;
            if !conflict_now && (live_now.http_unauthorized || live_now.http_host_not_running) {
                wd.record_idle();
                continue;
            }
            if !conflict_now && (live_now.http_reachable || live_now.running_pid.is_some()) {
                if wd.record_healthy(Instant::now(), false) {
                    set_last_error(None);
                }
                continue;
            }
            if conflict_now {
                set_last_error(Some(format_port_conflict_message(port)));
            }
            let decision =
                wd.next_restart_decision(Instant::now(), WATCHDOG_RESET_GEN.load(Ordering::SeqCst));
            if decision.cooldown_message.is_some() && !conflict_now {
                set_last_error(Some(format_cooldown_last_error(
                    get_last_error().as_deref(),
                )));
            }
            if !APP_SHUTTING_DOWN.load(Ordering::SeqCst)
                && !RUNNER_STOP_REQUESTED.load(Ordering::SeqCst)
                && WATCHDOG_RESET_GEN.load(Ordering::SeqCst) == wd.last_seen_gen()
            {
                let _ = global_wake().wait_or_wake(decision.delay);
            }
            if APP_SHUTTING_DOWN.load(Ordering::SeqCst)
                || RUNNER_STOP_REQUESTED.load(Ordering::SeqCst)
            {
                continue;
            }
            if wd.sync_reset_epoch(WATCHDOG_RESET_GEN.load(Ordering::SeqCst), Instant::now()) {
                continue;
            }
            let live_after = probe_local_runner_live(
                port,
                &osmat_runner_home_dir(),
                &legacy_agenthub_home_dir(),
            );
            if !live_after.port_occupied_by_other
                && (live_after.http_unauthorized || live_after.http_host_not_running)
            {
                wd.record_idle();
                continue;
            }
            if !live_after.port_occupied_by_other
                && (live_after.http_reachable || live_after.running_pid.is_some())
            {
                if wd.record_healthy(Instant::now(), false) {
                    set_last_error(None);
                }
                continue;
            }
            let res = start_osmat_runner_inner(None, false, false);
            let gen_after = WATCHDOG_RESET_GEN.load(Ordering::SeqCst);
            if wd
                .record_restart_outcome(res.ok, Instant::now(), gen_after)
                .is_some()
                && res.error.as_deref() != Some("RUNNER_PORT_CONFLICT")
            {
                set_last_error(Some(format_cooldown_last_error(Some(&res.message))));
            }
        }
    });
}
