use super::*;
use std::sync::Arc;
use std::thread;

#[test]
fn window_destroy_gate_wakes_on_async_signal_and_handles_immediate_signal() {
    let gate = Arc::new(WindowDestroyGate::new());

    // Async signal before timeout.
    let token1 = gate.begin();
    let signal_gate = Arc::clone(&gate);
    let t = thread::spawn(move || {
        thread::sleep(Duration::from_millis(20));
        assert!(signal_gate.notify_destroyed());
    });
    let started = Instant::now();
    assert!(gate.wait_for(token1, Duration::from_millis(500)));
    assert!(started.elapsed() < Duration::from_millis(400));
    t.join().expect("signal thread");

    // Synchronous signal arriving before wait_for starts.
    let token2 = gate.begin();
    assert!(gate.notify_destroyed());
    assert!(gate.wait_for(token2, Duration::from_millis(500)));
    assert!(!gate.notify_destroyed());
}

#[test]
fn window_destroy_gate_times_out_and_clears_state_cleanly() {
    let gate = WindowDestroyGate::new();
    let token = gate.begin();
    let started = Instant::now();
    assert!(!gate.wait_for(token, Duration::from_millis(40)));
    assert!(started.elapsed() >= Duration::from_millis(30));
    assert!(!gate.notify_destroyed());

    // Cancel path clears active token immediately without waiting.
    let token2 = gate.begin();
    gate.cancel(token2);
    assert!(!gate.wait_for(token2, Duration::from_millis(200)));
    assert!(!gate.notify_destroyed());
}

#[test]
fn single_instance_ack_parses_host_pid_legacy_and_rejects_malformed() {
    let formatted = format_single_instance_ack(4242);
    assert_eq!(formatted, "OSMAT_ACK 4242\n");
    assert_eq!(
        parse_single_instance_ack(&formatted),
        Some(SingleInstanceAck {
            host_pid: Some(4242)
        })
    );
    assert_eq!(
        parse_single_instance_ack("OSMAT_ACK 9001\r\n"),
        Some(SingleInstanceAck {
            host_pid: Some(9001)
        })
    );
    // Backward-compatible legacy ACK without PID.
    assert_eq!(
        parse_single_instance_ack("OSMAT_ACK\n"),
        Some(SingleInstanceAck { host_pid: None })
    );
    assert_eq!(
        parse_single_instance_ack("OSMAT_ACK\r\n"),
        Some(SingleInstanceAck { host_pid: None })
    );

    // Malformed and foreign responses must be rejected.
    for invalid in [
        "",
        "HTTP/1.1 400 Bad Request\r\n",
        "OSMAT_ACK123\n",
        "OSMAT_ACK 0\n",
        "OSMAT_ACK -1\n",
        "OSMAT_ACK abc\n",
        "OSMAT_ACK 123 456\n",
        "OSMAT_ACK 4294967295\n",
        "OSMAT_ACK 999999999999\n",
    ] {
        assert_eq!(
            parse_single_instance_ack(invalid),
            None,
            "should reject {invalid:?}"
        );
    }
}

#[test]
fn reveal_state_machine_blocks_late_callbacks_and_webview_reloads() {
    let mut machine = WindowRevealMachine::new();
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.claim_initial_reveal(None), None);

    // Fallback claims initial reveal after 1200ms; late first-frame callback is ignored.
    let gen1 = machine.begin_window_create(true);
    assert_eq!(
        machine.claim_initial_reveal(Some(gen1)),
        Some(InitialRevealClaim {
            generation: gen1,
            activate_focus: true,
        })
    );
    assert_eq!(
        machine.state(),
        WindowRevealState::Revealed { generation: gen1 }
    );
    assert_eq!(machine.claim_initial_reveal(Some(gen1)), None);
    assert_eq!(machine.claim_initial_reveal(None), None);

    // WebView reload after initial first-frame reveal is also ignored.
    let gen2 = machine.begin_window_create(false);
    assert!(gen2 > gen1);
    assert_eq!(
        machine.claim_initial_reveal(Some(gen2)),
        Some(InitialRevealClaim {
            generation: gen2,
            activate_focus: false,
        })
    );
    assert_eq!(machine.claim_initial_reveal(Some(gen2)), None);
    assert_eq!(machine.claim_initial_reveal(None), None);

    assert_eq!(FALLBACK_UNCLOAK_TIMEOUT_MS, 1200);
    const { assert!(FALLBACK_UNCLOAK_TIMEOUT_MS < 1500) };
}

#[test]
fn reveal_state_machine_rejects_stale_cross_generation_callbacks() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    let release_gen = machine.on_release_window();
    assert!(release_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.claim_initial_reveal(Some(gen1)), None);

    let gen2 = machine.begin_window_create(false);
    assert!(gen2 > release_gen);
    // Stale gen1 callback must not reveal or mutate gen2's Cloaked state.
    assert_eq!(machine.claim_initial_reveal(Some(gen1)), None);
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen2,
            pending_activate_focus: false,
        }
    );
    assert_eq!(
        machine.claim_initial_reveal(Some(gen2)),
        Some(InitialRevealClaim {
            generation: gen2,
            activate_focus: false,
        })
    );
}

#[test]
fn reveal_state_machine_merges_cloaked_wakes_and_forwards_post_claim_wakes() {
    let mut machine = WindowRevealMachine::new();
    let gen = machine.begin_window_create(false);

    // Background open followed by foreground tray wake while cloaked merges focus.
    assert_eq!(
        machine.on_open_or_focus_existing(true),
        ExistingWindowAction::MergedIntoPendingReveal
    );
    assert_eq!(
        machine.on_open_or_focus_existing(false),
        ExistingWindowAction::MergedIntoPendingReveal
    );
    assert_eq!(
        machine.claim_initial_reveal(Some(gen)),
        Some(InitialRevealClaim {
            generation: gen,
            activate_focus: true,
        })
    );

    // Concurrent tray wake arriving immediately after claim transitions synchronously to Revealed.
    assert_eq!(
        machine.on_open_or_focus_existing(true),
        ExistingWindowAction::RevealNow {
            generation: gen,
            activate_focus: true,
        }
    );
    assert_eq!(
        machine.on_open_or_focus_existing(false),
        ExistingWindowAction::RevealNow {
            generation: gen,
            activate_focus: false,
        }
    );

    // Release resets state to Closed and invalidates the old generation.
    let next_gen = machine.on_release_window();
    assert!(next_gen > gen);
    assert_eq!(machine.current_generation(), next_gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn ui_thread_guard_distinguishes_registered_thread_from_worker_threads() {
    register_ui_thread();
    assert!(is_ui_thread());
    let worker_saw_ui = thread::spawn(is_ui_thread).join().expect("worker thread");
    assert!(!worker_saw_ui);
}

#[test]
fn exit_requested_prevents_exit_until_quit_cleanup_done_and_allows_after() {
    let quit_requested = AtomicBool::new(false);
    let cleanup_started = AtomicBool::new(false);
    let cleanup_done = AtomicBool::new(false);

    // Close-to-tray window destroy without app quit must prevent exit.
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::PreventExit
    );
    assert!(!cleanup_started.load(Ordering::SeqCst));

    // Background quit teardown in flight (e.g. win.destroy() inside release_main_webview)
    // must prevent premature exit until QUIT_CLEANUP_DONE becomes true.
    quit_requested.store(true, Ordering::SeqCst);
    cleanup_started.store(true, Ordering::SeqCst);
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::PreventExit
    );

    // Once background teardown completes and sets QUIT_CLEANUP_DONE, exit is allowed.
    cleanup_done.store(true, Ordering::SeqCst);
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::AllowExit
    );
}

#[test]
fn exit_requested_runs_synchronous_cleanup_when_quit_requested_without_worker() {
    let quit_requested = AtomicBool::new(true);
    let cleanup_started = AtomicBool::new(false);
    let cleanup_done = AtomicBool::new(false);

    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::RunCleanupAndAllowExit
    );
    assert!(cleanup_started.load(Ordering::SeqCst));

    // A second ExitRequested while synchronous cleanup has not finished still blocks exit.
    assert_eq!(
        decide_exit_requested(&quit_requested, &cleanup_started, &cleanup_done),
        ExitRequestedAction::PreventExit
    );
}

#[test]
fn release_scheduling_deduplicates_per_generation_and_skips_closed() {
    let mut machine = WindowRevealMachine::new();
    assert_eq!(machine.try_schedule_release(), None);

    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));
    assert_eq!(machine.try_schedule_release(), None);
    assert!(machine.claim_initial_reveal(Some(gen1)).is_some());
    assert_eq!(machine.try_schedule_release(), None);

    let gen2 = machine.begin_window_create(false);
    assert!(gen2 > gen1);
    assert!(machine.claim_initial_reveal(Some(gen2)).is_some());
    assert_eq!(machine.try_schedule_release(), Some(gen2));
    assert_eq!(machine.try_schedule_release(), None);
}

#[test]
fn begin_release_window_rejects_stale_generation_after_reopen() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));

    let closed_gen = machine
        .begin_release_window(Some(gen1))
        .expect("release gen1");
    assert!(closed_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);

    let gen2 = machine.begin_window_create(true);
    assert!(gen2 > closed_gen);
    assert_eq!(machine.begin_release_window(Some(gen1)), None);
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen2,
            pending_activate_focus: true,
        }
    );

    let closed_gen2 = machine
        .begin_release_window(Some(gen2))
        .expect("release gen2");
    assert!(closed_gen2 > gen2);
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.begin_release_window(Some(gen2)), None);
}

#[test]
fn begin_release_window_none_allows_unconditional_quit_teardown() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));

    let quit_gen = machine
        .begin_release_window(None)
        .expect("unconditional quit");
    assert!(quit_gen > gen1);
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.begin_release_window(Some(gen1)), None);

    let quit_gen2 = machine.begin_release_window(None).expect("idempotent quit");
    assert!(quit_gen2 > quit_gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}

#[test]
fn restore_alive_after_release_failure_reopens_retry_path_after_timeout() {
    let mut machine = WindowRevealMachine::new();
    let gen1 = machine.begin_window_create(true);
    assert_eq!(machine.try_schedule_release(), Some(gen1));

    machine.restore_alive_after_release_failure();
    assert_eq!(
        machine.state(),
        WindowRevealState::Cloaked {
            generation: gen1,
            pending_activate_focus: true,
        }
    );

    let failed_gen = machine
        .begin_release_window(Some(gen1))
        .expect("begin release");
    assert_eq!(machine.state(), WindowRevealState::Closed);
    assert_eq!(machine.try_schedule_release(), None);

    machine.restore_alive_after_release_failure();
    assert_eq!(
        machine.state(),
        WindowRevealState::Revealed {
            generation: failed_gen,
        }
    );
    assert_eq!(machine.try_schedule_release(), Some(failed_gen));
    assert_eq!(machine.try_schedule_release(), None);
    let retry_closed_gen = machine
        .begin_release_window(Some(failed_gen))
        .expect("retry release");
    assert!(retry_closed_gen > failed_gen);
    assert_eq!(machine.state(), WindowRevealState::Closed);
}
