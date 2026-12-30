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
