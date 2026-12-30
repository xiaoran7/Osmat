// Author: Tanner
// Osmat — Legacy `agenthub-runner.exe` Cutover & Shutdown-Aware Release Wait (extracted from runner_runtime.rs)

use super::*;

fn enter_legacy_takeover_guard(
    op_gen: u64,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    lifecycle_gen: &AtomicU64,
) -> Result<(), StartupCommitOutcome> {
    if shutting_down.load(Ordering::SeqCst) {
        return Err(StartupCommitOutcome::ShuttingDown);
    }
    if lifecycle_gen.load(Ordering::SeqCst) != op_gen {
        return Err(StartupCommitOutcome::Superseded);
    }
    stop_requested.store(false, Ordering::SeqCst);
    match check_startup_generation(op_gen, shutting_down, stop_requested, lifecycle_gen) {
        StartupCommitOutcome::Committed => Ok(()),
        StartupCommitOutcome::ShuttingDown => {
            stop_requested.store(true, Ordering::SeqCst);
            Err(StartupCommitOutcome::ShuttingDown)
        }
        abort => Err(abort),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum LegacyTakeoverPrepError {
    Precondition(&'static str, String),
    Lifecycle(StartupCommitOutcome),
}

/// Validates shutdown, legacy takeover preconditions, and `op_gen` right before terminating
/// legacy processes, then clears any stale `RUNNER_STOP_REQUESTED` flag from an earlier stop.
pub(super) fn prepare_legacy_takeover(
    live: &osmat_runner::LocalRunnerLiveProbe,
    op_gen: u64,
    shutting_down: &AtomicBool,
    stop_requested: &AtomicBool,
    lifecycle_gen: &AtomicU64,
) -> Result<Vec<osmat_runner::DetectedRunnerProcess>, LegacyTakeoverPrepError> {
    if shutting_down.load(Ordering::SeqCst) {
        return Err(LegacyTakeoverPrepError::Lifecycle(
            StartupCommitOutcome::ShuttingDown,
        ));
    }
    let legacy_procs = validate_legacy_takeover_preconditions(live)
        .map_err(|(code, msg)| LegacyTakeoverPrepError::Precondition(code, msg))?;
    enter_legacy_takeover_guard(op_gen, shutting_down, stop_requested, lifecycle_gen)
        .map_err(LegacyTakeoverPrepError::Lifecycle)?;
    Ok(legacy_procs)
}

/// Safely cuts over this machine from an external standalone `agenthub-runner.exe` to
/// Osmat-managed `osmat-runner.exe` using the unified `~/.Osmat/runner/` store.
pub fn takeover_legacy_runner(disable_legacy_autostart: bool) -> RunnerActionOutcome {
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    WATCHDOG_RESET_GEN.fetch_add(1, Ordering::SeqCst);
    notify_runner_watchdog_wake();
    let _guard = runner_op_lock().lock().unwrap_or_else(|e| e.into_inner());
    let op_gen = RUNNER_LIFECYCLE_GEN.load(Ordering::SeqCst);
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    if is_managed_runner_alive().is_some() {
        return RunnerActionOutcome {
            ok: true,
            status: get_osmat_runner_status(),
            message: "当前已由 Osmat 托管 osmat-runner，无需接管".to_string(),
            error: None,
        };
    }
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));
    if discover_osmat_runner_binary(exe_dir.as_deref()).is_none() {
        return runner_err_refresh(
            "RUNNER_BINARY_NOT_FOUND",
            "未找到内置 osmat-runner 可执行文件，拒绝停止现有外部 Runner".to_string(),
        );
    }

    let port = configured_runner_port();
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let live = probe_local_runner_live(port, &osmat_dir, &legacy_dir);
    let legacy_procs = match prepare_legacy_takeover(
        &live,
        op_gen,
        &APP_SHUTTING_DOWN,
        &RUNNER_STOP_REQUESTED,
        &RUNNER_LIFECYCLE_GEN,
    ) {
        Ok(procs) => procs,
        Err(LegacyTakeoverPrepError::Precondition(code, msg)) => {
            return runner_err_refresh(code, msg);
        }
        Err(LegacyTakeoverPrepError::Lifecycle(abort)) => {
            return outcome_for_startup_abort(abort).unwrap_or_else(|| {
                runner_err(
                    "RUNNER_STOP_REQUESTED",
                    "接管过程中已收到停止请求，已中止接管旧版 Runner".to_string(),
                    get_osmat_runner_status(),
                )
            });
        }
    };

    let terminated_pids: Vec<u32> = legacy_procs.iter().map(|p| p.pid).collect();
    for proc in &legacy_procs {
        if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
            return outcome;
        }
        if let Err(err) = terminate_verified_legacy_runner(proc.pid, Path::new(&proc.exe_path)) {
            set_last_error(Some(err.clone()));
            return runner_err(
                "LEGACY_STOP_FAILED",
                format!("停止旧版 agenthub-runner 失败: {err}"),
                get_osmat_runner_status(),
            );
        }
    }

    if !terminated_pids.is_empty() {
        match wait_for_legacy_runner_release(
            Duration::from_secs(4),
            Duration::from_millis(120),
            op_gen,
            &APP_SHUTTING_DOWN,
            &RUNNER_LIFECYCLE_GEN,
            || {
                let http = probe_runner_http_api(port, 150);
                let http_active =
                    http.reachable || http.starting || http.host_not_running || http.unauthorized;
                let pid_alive = list_running_runner_processes()
                    .iter()
                    .any(|p| terminated_pids.contains(&p.pid));
                http_active || pid_alive
            },
            thread::sleep,
        ) {
            LegacyTakeoverWaitOutcome::Released => {}
            LegacyTakeoverWaitOutcome::ShuttingDown => {
                return runner_err(
                    "APP_SHUTTING_DOWN",
                    "Osmat 正在退出，已中止接管旧版 Runner".to_string(),
                    get_osmat_runner_status(),
                );
            }
            LegacyTakeoverWaitOutcome::Superseded => {
                return runner_err(
                    "RUNNER_STOP_REQUESTED",
                    "接管过程中已收到停止请求，已中止接管旧版 Runner".to_string(),
                    get_osmat_runner_status(),
                );
            }
            LegacyTakeoverWaitOutcome::TimedOut => {
                return runner_err_refresh(
                    "LEGACY_STOP_FAILED",
                    "旧版 agenthub-runner 进程或本地端口在超时内未完全退出，已中止接管".to_string(),
                );
            }
        }
    }

    if let Some(outcome) = check_start_phase_guard(op_gen) {
        return outcome;
    }

    let mut outcome = start_osmat_runner_locked(None, false, true);
    if outcome.ok && outcome.status.managed_by_osmat && disable_legacy_autostart {
        let startup_dir = default_windows_startup_dir();
        let backup_dir = osmat_dir.join("legacy-startup-backup");
        if let Err(err) =
            disable_legacy_startup_after_start(true, true, startup_dir.as_deref(), &backup_dir)
        {
            return runner_err_refresh(
                "LEGACY_STARTUP_BACKUP_FAILED",
                format!("osmat-runner 已启动，但禁用旧版自启动项失败: {err}"),
            );
        }
        outcome.status = get_osmat_runner_status();
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::super::outcome_for_startup_abort;
    use super::enter_legacy_takeover_guard;
    use osmat_runner::{
        check_startup_generation, wait_for_legacy_runner_release, LegacyTakeoverWaitOutcome,
        StartupCommitOutcome,
    };
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    #[test]
    fn stop_then_takeover_clears_stale_stop_flag_and_passes_start_phase_guard() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(true);
        let lifecycle_gen = AtomicU64::new(1);

        let op_gen = lifecycle_gen.load(Ordering::SeqCst);
        enter_legacy_takeover_guard(op_gen, &shutting_down, &stop_requested, &lifecycle_gen)
            .expect("prior stop must not block takeover entry");
        assert_eq!(op_gen, 1);
        assert!(
            !stop_requested.load(Ordering::SeqCst),
            "takeover entry must clear stale RUNNER_STOP_REQUESTED"
        );

        let mut polls = 0u32;
        let wait_outcome = wait_for_legacy_runner_release(
            Duration::from_secs(1),
            Duration::from_millis(1),
            op_gen,
            &shutting_down,
            &lifecycle_gen,
            || {
                polls += 1;
                polls < 2
            },
            |_| {},
        );
        assert_eq!(wait_outcome, LegacyTakeoverWaitOutcome::Released);

        let commit =
            check_startup_generation(op_gen, &shutting_down, &stop_requested, &lifecycle_gen);
        assert_eq!(commit, StartupCommitOutcome::Committed);
        assert!(outcome_for_startup_abort(commit).is_none());
    }

    #[test]
    fn concurrent_stop_during_release_wait_supersedes_takeover_after_entry_reset() {
        let op_lock = Arc::new(Mutex::new(()));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let stop_requested = Arc::new(AtomicBool::new(true));
        let lifecycle_gen = Arc::new(AtomicU64::new(1));
        let wait_entered = Arc::new(AtomicBool::new(false));

        let op_bg = op_lock.clone();
        let sd_bg = shutting_down.clone();
        let stop_bg = stop_requested.clone();
        let gen_bg = lifecycle_gen.clone();
        let entered_bg = wait_entered.clone();

        let takeover = thread::spawn(move || {
            let _guard = op_bg.lock().unwrap_or_else(|e| e.into_inner());
            let op_gen = gen_bg.load(Ordering::SeqCst);
            enter_legacy_takeover_guard(op_gen, &sd_bg, &stop_bg, &gen_bg)
                .expect("stale stop flag must be cleared on takeover entry");
            entered_bg.store(true, Ordering::SeqCst);
            wait_for_legacy_runner_release(
                Duration::from_secs(4),
                Duration::from_millis(20),
                op_gen,
                &sd_bg,
                &gen_bg,
                || true,
                thread::sleep,
            )
        });

        while !wait_entered.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            !stop_requested.load(Ordering::SeqCst),
            "entry reset must have cleared stale stop flag before wait"
        );

        let started = Instant::now();
        lifecycle_gen.fetch_add(1, Ordering::SeqCst);
        let _stop_guard = op_lock.lock().unwrap_or_else(|e| e.into_inner());
        assert!(
            started.elapsed() < Duration::from_millis(250),
            "concurrent stop must abort legacy release wait promptly"
        );
        let wait_outcome = takeover
            .join()
            .expect("takeover thread must finish cleanly");
        assert_eq!(wait_outcome, LegacyTakeoverWaitOutcome::Superseded);
    }

    #[test]
    fn concurrent_stop_before_start_phase_guard_aborts_with_stop_requested() {
        let shutting_down = AtomicBool::new(false);
        let stop_requested = AtomicBool::new(true);
        let lifecycle_gen = AtomicU64::new(2);

        let op_gen = lifecycle_gen.load(Ordering::SeqCst);
        enter_legacy_takeover_guard(op_gen, &shutting_down, &stop_requested, &lifecycle_gen)
            .expect("stale stop flag must be cleared on takeover entry");
        assert!(!stop_requested.load(Ordering::SeqCst));

        let wait_outcome = wait_for_legacy_runner_release(
            Duration::from_secs(1),
            Duration::from_millis(1),
            op_gen,
            &shutting_down,
            &lifecycle_gen,
            || false,
            |_| {},
        );
        assert_eq!(wait_outcome, LegacyTakeoverWaitOutcome::Released);

        // Concurrent interactive Stop bumps lifecycle_gen right before check_start_phase_guard.
        lifecycle_gen.fetch_add(1, Ordering::SeqCst);
        let commit =
            check_startup_generation(op_gen, &shutting_down, &stop_requested, &lifecycle_gen);
        assert_eq!(commit, StartupCommitOutcome::Superseded);
        let abort = outcome_for_startup_abort(commit)
            .expect("superseded takeover must abort before starting osmat-runner");
        assert!(!abort.ok);
        assert_eq!(abort.error.as_deref(), Some("RUNNER_STOP_REQUESTED"));
    }

    #[test]
    fn takeover_entry_refuses_shutdown_without_clearing_stop_flag() {
        let shutting_down = AtomicBool::new(true);
        let stop_requested = AtomicBool::new(true);
        let lifecycle_gen = AtomicU64::new(3);

        let abort = enter_legacy_takeover_guard(3, &shutting_down, &stop_requested, &lifecycle_gen)
            .expect_err("APP_SHUTTING_DOWN must refuse takeover entry");
        let err = outcome_for_startup_abort(abort).unwrap();
        assert!(!err.ok);
        assert_eq!(err.error.as_deref(), Some("APP_SHUTTING_DOWN"));
        assert!(
            stop_requested.load(Ordering::SeqCst),
            "APP_SHUTTING_DOWN=true must never clear RUNNER_STOP_REQUESTED"
        );
    }
}
