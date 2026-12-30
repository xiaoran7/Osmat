// Author: Tanner
// Unit tests for pre-lock lifecycle generation bump, takeover op_gen guard, and external runner protection.

use super::*;
use std::sync::Arc;

#[test]
fn prelock_generation_bump_cancels_in_flight_readiness_wait_without_prelock_stop_flag() {
    let op_lock = Arc::new(Mutex::new(()));
    let shutting_down = Arc::new(AtomicBool::new(false));
    let stop_requested = Arc::new(AtomicBool::new(false));
    let lifecycle_gen = Arc::new(AtomicU64::new(0));
    let wait_entered = Arc::new(AtomicBool::new(false));

    let op_bg = op_lock.clone();
    let sd_bg = shutting_down.clone();
    let stop_bg = stop_requested.clone();
    let gen_bg = lifecycle_gen.clone();
    let entered_bg = wait_entered.clone();

    let starter = thread::spawn(move || {
        let _guard = op_bg.lock().unwrap_or_else(|e| e.into_inner());
        let op_gen = gen_bg.load(Ordering::SeqCst);
        entered_bg.store(true, Ordering::SeqCst);
        let wait_res = wait_for_managed_runner_ready(
            Duration::from_secs(8),
            Duration::from_millis(20),
            &sd_bg,
            &stop_bg,
            || gen_bg.load(Ordering::SeqCst) == op_gen,
            || RunnerHttpStatusProbe {
                starting: true,
                ..Default::default()
            },
            thread::sleep,
        );
        let phase = check_startup_generation(op_gen, &sd_bg, &stop_bg, &gen_bg);
        (wait_res, phase)
    });

    while !wait_entered.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(5));
    }

    let started = Instant::now();
    // Mirrors `stop_osmat_runner_interactive`: bump generation BEFORE acquiring `op_lock`,
    // without touching `stop_requested` pre-lock.
    lifecycle_gen.fetch_add(1, Ordering::SeqCst);
    assert!(
        !stop_requested.load(Ordering::SeqCst),
        "stop_requested must remain false before acquiring op_lock"
    );
    let _stop_guard = op_lock.lock().unwrap_or_else(|e| e.into_inner());
    let stop_elapsed = started.elapsed();

    assert!(
        stop_elapsed < Duration::from_millis(250),
        "pre-lock generation bump must abort readiness polling within one poll interval, took {stop_elapsed:?}"
    );
    let (wait_res, phase) = starter.join().expect("starter thread must finish cleanly");
    assert_eq!(wait_res, RunnerStartWaitOutcome::ChildExited);
    assert_eq!(phase, StartupCommitOutcome::Superseded);
}

#[test]
fn prelock_generation_bump_cancels_legacy_takeover_and_aborts_before_start() {
    let op_lock = Arc::new(Mutex::new(()));
    let shutting_down = Arc::new(AtomicBool::new(false));
    let stop_requested = Arc::new(AtomicBool::new(false));
    let lifecycle_gen = Arc::new(AtomicU64::new(0));
    let wait_entered = Arc::new(AtomicBool::new(false));

    let op_bg = op_lock.clone();
    let sd_bg = shutting_down.clone();
    let gen_bg = lifecycle_gen.clone();
    let entered_bg = wait_entered.clone();

    let takeover = thread::spawn(move || {
        let _guard = op_bg.lock().unwrap_or_else(|e| e.into_inner());
        let op_gen = gen_bg.load(Ordering::SeqCst);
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

    let started = Instant::now();
    lifecycle_gen.fetch_add(1, Ordering::SeqCst);
    let _stop_guard = op_lock.lock().unwrap_or_else(|e| e.into_inner());
    assert!(
        started.elapsed() < Duration::from_millis(250),
        "pre-lock generation bump must abort legacy takeover wait promptly"
    );
    let wait_outcome = takeover
        .join()
        .expect("takeover thread must finish cleanly");
    assert_eq!(wait_outcome, LegacyTakeoverWaitOutcome::Superseded);

    // Even if legacy release polling returned `Released` right as stop bumped `lifecycle_gen`,
    // the pre-start `check_start_phase_guard(op_gen)` gate must abort with RUNNER_STOP_REQUESTED.
    let stale_op_gen = 0;
    let commit = check_startup_generation(
        stale_op_gen,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    );
    assert_eq!(commit, StartupCommitOutcome::Superseded);
    let abort = outcome_for_startup_abort(commit)
        .expect("superseded takeover must abort before calling start_osmat_runner_locked");
    assert!(!abort.ok);
    assert_eq!(abort.error.as_deref(), Some("RUNNER_STOP_REQUESTED"));
}

#[test]
fn prelock_generation_bump_preserves_external_runner_protected_on_stop() {
    let stop_requested = AtomicBool::new(false);
    let watchdog_armed = AtomicBool::new(true);
    let lifecycle_gen = AtomicU64::new(0);
    let child_slot: Mutex<Option<Child>> = Mutex::new(None);
    let cage_slot: Mutex<Option<SpyJobCage>> = Mutex::new(None);

    // Pre-lock bump does NOT set `stop_requested`.
    lifecycle_gen.fetch_add(1, Ordering::SeqCst);
    assert!(!stop_requested.load(Ordering::SeqCst));

    let mut recorded_err = None;
    let mut wake_called = false;
    let outcome = execute_interactive_stop(
        stub_runner_status("external_running", false),
        &stop_requested,
        &watchdog_armed,
        &child_slot,
        &cage_slot,
        |err| recorded_err = err,
        || wake_called = true,
        || panic!("external runner stop must not refresh after protection refusal"),
    );

    assert!(!outcome.ok);
    assert_eq!(outcome.error.as_deref(), Some("EXTERNAL_RUNNER_PROTECTED"));
    assert!(recorded_err.is_some());
    assert!(!wake_called);
    assert!(
        !stop_requested.load(Ordering::SeqCst),
        "EXTERNAL_RUNNER_PROTECTED must leave RUNNER_STOP_REQUESTED unchanged"
    );
    assert!(
        watchdog_armed.load(Ordering::SeqCst),
        "EXTERNAL_RUNNER_PROTECTED must leave WATCHDOG_ARMED unchanged"
    );
}

#[test]
fn manual_start_protects_starting_managed_child_within_grace_and_reaps_after_expiry() {
    let mut cmd = Command::new("cmd.exe");
    cmd.args(["/d", "/c", "ping", "-n", "6", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    let child = cmd.spawn().expect("spawn starting child");
    let pid = child.id();
    let terminated = Arc::new(Mutex::new(Vec::new()));
    let dropped = Arc::new(AtomicBool::new(false));
    let child_slot = Mutex::new(Some(child));
    let cage_slot = Mutex::new(Some(SpyJobCage {
        terminated_codes: terminated.clone(),
        dropped: dropped.clone(),
    }));
    let mut starting_status = stub_runner_status("stopped", false);
    starting_status.managed_by_osmat = true;
    starting_status.runner_starting = true;
    starting_status.pid = Some(pid);

    let mut armed = false;
    let protected = resolve_start_reap_or_reuse(
        true,
        true,
        &child_slot,
        &cage_slot,
        starting_status.clone(),
        false,
        || panic!("starting child within grace must not be reaped"),
        |_| armed = true,
        |_| panic!("managed starting child must not take external reuse branch"),
    );
    assert!(matches!(
        protected,
        StartReapResolution::ShortCircuit(o) if o.ok && o.status.runner_starting
    ));
    assert!(armed && child_slot.lock().unwrap().is_some() && terminated.lock().unwrap().is_empty());

    let mut reprobed = false;
    let expired = resolve_start_reap_or_reuse(
        true,
        false,
        &child_slot,
        &cage_slot,
        starting_status,
        false,
        || {
            reprobed = true;
            (stub_runner_status("stopped", false), false)
        },
        |_| panic!("expired starting grace must reap instead of reusing"),
        |_| panic!("re-probed status is stopped"),
    );
    assert!(matches!(
        expired,
        StartReapResolution::ReadyToSpawn(s, false) if s.state == "stopped"
    ));
    assert!(reprobed && child_slot.lock().unwrap().is_none() && dropped.load(Ordering::SeqCst));
}

fn stub_live_probe(
    port_occupied_by_other: bool,
    running_processes: Vec<osmat_runner::DetectedRunnerProcess>,
) -> osmat_runner::LocalRunnerLiveProbe {
    let first = running_processes.first().cloned();
    osmat_runner::LocalRunnerLiveProbe {
        port: 4200,
        http_reachable: first.is_some(),
        http_starting: false,
        http_host_not_running: false,
        http_unauthorized: false,
        port_occupied_by_other,
        remote_connected: None,
        remote_enabled: None,
        remote_endpoint: None,
        remote_transport: None,
        host_generation: None,
        advertised_workspaces: Vec::new(),
        running_processes,
        running_pid: first.as_ref().map(|p| p.pid),
        running_exe_path: first.as_ref().map(|p| p.exe_path.clone()),
        running_kind: first
            .as_ref()
            .map(|p| p.kind.clone())
            .unwrap_or_else(|| "none".to_string()),
        duplicate_runners_detected: false,
        legacy_autostart_entries: Vec::new(),
    }
}

fn stub_legacy_proc() -> osmat_runner::DetectedRunnerProcess {
    osmat_runner::DetectedRunnerProcess {
        pid: 4242,
        name: "agenthub-runner.exe".to_string(),
        exe_path: "C:\\Legacy\\agenthub-runner.exe".to_string(),
        kind: "legacy-agenthub-runner".to_string(),
    }
}

#[test]
fn takeover_clears_stale_stop_flag_after_preconditions_and_passes_start_guard() {
    let shutting_down = AtomicBool::new(false);
    let stop_requested = AtomicBool::new(true);
    let lifecycle_gen = AtomicU64::new(7);
    let op_gen = lifecycle_gen.load(Ordering::SeqCst);
    let live = stub_live_probe(false, vec![stub_legacy_proc()]);

    let procs = runner_takeover::prepare_legacy_takeover(
        &live,
        op_gen,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    )
    .expect("valid legacy takeover preconditions must succeed and clear stale stop flag");

    assert_eq!(procs.len(), 1);
    assert_eq!(procs[0].pid, 4242);
    assert!(
        !stop_requested.load(Ordering::SeqCst),
        "stale RUNNER_STOP_REQUESTED must be cleared right before legacy termination"
    );
    let commit = check_startup_generation(op_gen, &shutting_down, &stop_requested, &lifecycle_gen);
    assert_eq!(commit, StartupCommitOutcome::Committed);
    assert!(outcome_for_startup_abort(commit).is_none());
}

#[test]
fn takeover_failed_preconditions_leave_stop_flag_unchanged() {
    let shutting_down = AtomicBool::new(false);
    let stop_requested = AtomicBool::new(true);
    let lifecycle_gen = AtomicU64::new(3);
    let op_gen = lifecycle_gen.load(Ordering::SeqCst);

    let conflict_live = stub_live_probe(true, vec![stub_legacy_proc()]);
    let conflict_err = runner_takeover::prepare_legacy_takeover(
        &conflict_live,
        op_gen,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    )
    .expect_err("port conflict must fail takeover preconditions");
    assert!(matches!(
        conflict_err,
        runner_takeover::LegacyTakeoverPrepError::Precondition("RUNNER_PORT_CONFLICT", _)
    ));
    assert!(
        stop_requested.load(Ordering::SeqCst),
        "RUNNER_PORT_CONFLICT must leave RUNNER_STOP_REQUESTED unchanged"
    );

    let non_legacy_live = stub_live_probe(
        false,
        vec![osmat_runner::DetectedRunnerProcess {
            pid: 9001,
            name: "osmat-runner.exe".to_string(),
            exe_path: "C:\\Osmat\\osmat-runner.exe".to_string(),
            kind: "osmat-runner".to_string(),
        }],
    );
    let non_legacy_err = runner_takeover::prepare_legacy_takeover(
        &non_legacy_live,
        op_gen,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    )
    .expect_err("non-legacy occupant must fail takeover preconditions");
    assert!(matches!(
        non_legacy_err,
        runner_takeover::LegacyTakeoverPrepError::Precondition("NON_LEGACY_PORT_OCCUPANT", _)
    ));
    assert!(
        stop_requested.load(Ordering::SeqCst),
        "NON_LEGACY_PORT_OCCUPANT must leave RUNNER_STOP_REQUESTED unchanged"
    );
}

#[test]
fn takeover_concurrent_generation_bump_and_shutdown_still_abort() {
    let shutting_down = AtomicBool::new(false);
    let stop_requested = AtomicBool::new(true);
    let lifecycle_gen = AtomicU64::new(10);
    let op_gen = lifecycle_gen.load(Ordering::SeqCst);
    let live = stub_live_probe(false, vec![stub_legacy_proc()]);

    // Concurrent stop bumped lifecycle_gen before prepare_legacy_takeover ran:
    // must abort with Superseded (RUNNER_STOP_REQUESTED) without clearing stop_requested.
    lifecycle_gen.fetch_add(1, Ordering::SeqCst);
    let err = runner_takeover::prepare_legacy_takeover(
        &live,
        op_gen,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    )
    .expect_err("superseded op_gen must abort before terminating legacy runner");
    assert_eq!(
        err,
        runner_takeover::LegacyTakeoverPrepError::Lifecycle(StartupCommitOutcome::Superseded)
    );
    assert!(
        stop_requested.load(Ordering::SeqCst),
        "superseded takeover must leave RUNNER_STOP_REQUESTED unchanged"
    );
    let abort = outcome_for_startup_abort(StartupCommitOutcome::Superseded)
        .expect("superseded takeover must return abort outcome");
    assert_eq!(abort.error.as_deref(), Some("RUNNER_STOP_REQUESTED"));

    // Concurrent stop arriving AFTER stale stop_requested was cleared still aborts via op_gen.
    let op_gen2 = lifecycle_gen.load(Ordering::SeqCst);
    runner_takeover::prepare_legacy_takeover(
        &live,
        op_gen2,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    )
    .expect("matching op_gen should clear stale stop flag");
    assert!(!stop_requested.load(Ordering::SeqCst));

    lifecycle_gen.fetch_add(1, Ordering::SeqCst);
    let post_bump =
        check_startup_generation(op_gen2, &shutting_down, &stop_requested, &lifecycle_gen);
    assert_eq!(post_bump, StartupCommitOutcome::Superseded);
    let post_abort = outcome_for_startup_abort(post_bump)
        .expect("post-clear generation bump must still abort before start");
    assert_eq!(post_abort.error.as_deref(), Some("RUNNER_STOP_REQUESTED"));

    // App shutdown must abort with APP_SHUTTING_DOWN and leave stop_requested intact.
    stop_requested.store(true, Ordering::SeqCst);
    shutting_down.store(true, Ordering::SeqCst);
    let op_gen3 = lifecycle_gen.load(Ordering::SeqCst);
    let shutdown_err = runner_takeover::prepare_legacy_takeover(
        &live,
        op_gen3,
        &shutting_down,
        &stop_requested,
        &lifecycle_gen,
    )
    .expect_err("app shutdown must abort takeover");
    assert_eq!(
        shutdown_err,
        runner_takeover::LegacyTakeoverPrepError::Lifecycle(StartupCommitOutcome::ShuttingDown)
    );
    assert!(stop_requested.load(Ordering::SeqCst));
}
