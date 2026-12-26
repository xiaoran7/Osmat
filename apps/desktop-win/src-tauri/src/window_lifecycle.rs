// Author: Tanner
// Osmat — Bounded Main Window Teardown Gate & Authenticated Single-Instance IPC ACK Parsing

use std::env;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::thread::ThreadId;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const FALLBACK_UNCLOAK_TIMEOUT_MS: u64 = 1200;
pub const WINDOW_DESTROY_TIMEOUT: Duration = Duration::from_millis(1500);
pub const SINGLE_INSTANCE_ACK_PREFIX: &str = "OSMAT_ACK";

static UI_THREAD_ID: OnceLock<ThreadId> = OnceLock::new();

pub fn register_ui_thread() {
    let _ = UI_THREAD_ID.set(std::thread::current().id());
}

pub fn is_ui_thread() -> bool {
    UI_THREAD_ID
        .get()
        .is_some_and(|&id| id == std::thread::current().id())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowRevealState {
    Closed,
    Cloaked {
        generation: u64,
        pending_activate_focus: bool,
    },
    Revealed {
        generation: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingWindowAction {
    MergedIntoPendingReveal,
    RevealNow {
        generation: u64,
        activate_focus: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InitialRevealClaim {
    pub generation: u64,
    pub activate_focus: bool,
}

#[derive(Debug)]
pub struct WindowRevealMachine {
    next_generation: u64,
    state: WindowRevealState,
    pending_release_generation: Option<u64>,
}

impl Default for WindowRevealMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowRevealMachine {
    pub fn new() -> Self {
        Self {
            next_generation: 0,
            state: WindowRevealState::Closed,
            pending_release_generation: None,
        }
    }

    pub fn state(&self) -> WindowRevealState {
        self.state
    }

    pub fn current_generation(&self) -> u64 {
        self.next_generation
    }

    pub fn begin_window_create(&mut self, activate_focus: bool) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        let generation = self.next_generation;
        self.state = WindowRevealState::Cloaked {
            generation,
            pending_activate_focus: activate_focus,
        };
        self.pending_release_generation = None;
        generation
    }

    pub fn on_open_or_focus_existing(&mut self, activate_focus: bool) -> ExistingWindowAction {
        match self.state {
            WindowRevealState::Cloaked {
                generation,
                pending_activate_focus,
            } => {
                self.state = WindowRevealState::Cloaked {
                    generation,
                    pending_activate_focus: pending_activate_focus || activate_focus,
                };
                ExistingWindowAction::MergedIntoPendingReveal
            }
            WindowRevealState::Revealed { generation } => ExistingWindowAction::RevealNow {
                generation,
                activate_focus,
            },
            WindowRevealState::Closed => {
                let generation = self.next_generation;
                self.state = WindowRevealState::Revealed { generation };
                ExistingWindowAction::RevealNow {
                    generation,
                    activate_focus,
                }
            }
        }
    }

    pub fn claim_initial_reveal(
        &mut self,
        expected_generation: Option<u64>,
    ) -> Option<InitialRevealClaim> {
        let WindowRevealState::Cloaked {
            generation,
            pending_activate_focus,
        } = self.state
        else {
            return None;
        };
        if let Some(expected) = expected_generation {
            if expected != generation {
                return None;
            }
        }
        self.state = WindowRevealState::Revealed { generation };
        Some(InitialRevealClaim {
            generation,
            activate_focus: pending_activate_focus,
        })
    }

    fn active_generation(&self) -> Option<u64> {
        match self.state {
            WindowRevealState::Cloaked { generation, .. }
            | WindowRevealState::Revealed { generation } => Some(generation),
            WindowRevealState::Closed => None,
        }
    }

    pub fn try_schedule_release(&mut self) -> Option<u64> {
        let generation = self.active_generation()?;
        if self.pending_release_generation == Some(generation) {
            return None;
        }
        self.pending_release_generation = Some(generation);
        Some(generation)
    }

    pub fn begin_release_window(&mut self, expected_generation: Option<u64>) -> Option<u64> {
        if let Some(expected) = expected_generation {
            if self.active_generation() != Some(expected) {
                return None;
            }
        }
        Some(self.on_release_window())
    }

    pub fn restore_alive_after_release_failure(&mut self) {
        if matches!(self.state, WindowRevealState::Closed) {
            self.state = WindowRevealState::Revealed {
                generation: self.next_generation,
            };
            self.pending_release_generation = None;
        }
    }

    pub fn on_release_window(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        self.state = WindowRevealState::Closed;
        self.pending_release_generation = None;
        self.next_generation
    }
}

fn main_window_reveal_machine() -> &'static Mutex<WindowRevealMachine> {
    static MACHINE: OnceLock<Mutex<WindowRevealMachine>> = OnceLock::new();
    MACHINE.get_or_init(|| Mutex::new(WindowRevealMachine::new()))
}

pub fn begin_window_create(activate_focus: bool) -> u64 {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin_window_create(activate_focus)
}

pub fn on_open_or_focus_existing(activate_focus: bool) -> ExistingWindowAction {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_open_or_focus_existing(activate_focus)
}

pub fn claim_initial_reveal(expected_generation: Option<u64>) -> Option<InitialRevealClaim> {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .claim_initial_reveal(expected_generation)
}

pub fn try_schedule_release() -> Option<u64> {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .try_schedule_release()
}

pub fn begin_release_window(expected_generation: Option<u64>) -> Option<u64> {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin_release_window(expected_generation)
}

pub fn restore_alive_after_release_failure() {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .restore_alive_after_release_failure();
}

pub fn on_release_window() -> u64 {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .on_release_window()
}

pub fn current_window_generation() -> u64 {
    main_window_reveal_machine()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .current_generation()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitRequestedAction {
    PreventExit,
    RunCleanupAndAllowExit,
    AllowExit,
}

/// Evaluates whether `RunEvent::ExitRequested` should prevent exit while background
/// quit teardown is still running, run synchronous fallback cleanup, or allow exit.
pub fn decide_exit_requested(
    quit_requested: &AtomicBool,
    cleanup_started: &AtomicBool,
    cleanup_done: &AtomicBool,
) -> ExitRequestedAction {
    if !quit_requested.load(Ordering::SeqCst) {
        return ExitRequestedAction::PreventExit;
    }
    if cleanup_done.load(Ordering::SeqCst) {
        return ExitRequestedAction::AllowExit;
    }
    if !cleanup_started.swap(true, Ordering::SeqCst) {
        return ExitRequestedAction::RunCleanupAndAllowExit;
    }
    if cleanup_done.load(Ordering::SeqCst) {
        ExitRequestedAction::AllowExit
    } else {
        ExitRequestedAction::PreventExit
    }
}

pub fn write_recovery_crash_log(reason: &str) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let log_dir = env::temp_dir().join("osmat-desktop");
    let _ = fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("crash.log");
    let entry = format!("[{ts}] RecoveryBudget exhausted (max=1): {reason}\n");
    let _ = fs::write(log_path, entry);
}

#[derive(Default)]
struct DestroyGateState {
    next_token: u64,
    active_token: Option<u64>,
    destroyed: bool,
}

/// Serializes asynchronous `win.destroy()` teardown with concurrent window creation
/// so a rapid close-to-tray reopen waits for `WindowEvent::Destroyed` up to a strict timeout.
pub struct WindowDestroyGate {
    state: Mutex<DestroyGateState>,
    cvar: Condvar,
}

impl WindowDestroyGate {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DestroyGateState::default()),
            cvar: Condvar::new(),
        }
    }

    pub fn begin(&self) -> u64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.next_token = st.next_token.wrapping_add(1).max(1);
        let token = st.next_token;
        st.active_token = Some(token);
        st.destroyed = false;
        token
    }

    pub fn notify_destroyed(&self) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_token.is_some() {
            st.destroyed = true;
            self.cvar.notify_all();
            true
        } else {
            false
        }
    }

    pub fn cancel(&self, token: u64) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_token == Some(token) {
            st.active_token = None;
            st.destroyed = false;
            self.cvar.notify_all();
        }
    }

    pub fn wait_for(&self, token: u64, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.active_token != Some(token) {
                return false;
            }
            if st.destroyed {
                st.active_token = None;
                st.destroyed = false;
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                st.active_token = None;
                st.destroyed = false;
                return false;
            }
            let remaining = deadline.saturating_duration_since(now);
            let (guard, wait_res) = self
                .cvar
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = guard;
            if wait_res.timed_out() && !st.destroyed {
                if st.active_token == Some(token) {
                    st.active_token = None;
                    st.destroyed = false;
                }
                return false;
            }
        }
    }
}

fn main_window_destroy_gate() -> &'static WindowDestroyGate {
    static GATE: OnceLock<WindowDestroyGate> = OnceLock::new();
    GATE.get_or_init(WindowDestroyGate::new)
}

pub fn begin_main_window_destroy() -> u64 {
    main_window_destroy_gate().begin()
}

pub fn notify_main_window_destroyed() -> bool {
    main_window_destroy_gate().notify_destroyed()
}

pub fn cancel_main_window_destroy(token: u64) {
    main_window_destroy_gate().cancel(token);
}

pub fn wait_for_main_window_destroyed(token: u64, timeout: Duration) -> bool {
    main_window_destroy_gate().wait_for(token, timeout)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SingleInstanceAck {
    pub host_pid: Option<u32>,
}

pub fn format_single_instance_ack(host_pid: u32) -> String {
    format!("{SINGLE_INSTANCE_ACK_PREFIX} {host_pid}\n")
}

/// Parses an authenticated single-instance IPC reply (`OSMAT_ACK <host_pid>` or legacy `OSMAT_ACK`).
/// Rejects foreign responses and malformed/zero/sentinel PID values.
pub fn parse_single_instance_ack(raw: &str) -> Option<SingleInstanceAck> {
    let trimmed = raw.trim();
    if trimmed == SINGLE_INSTANCE_ACK_PREFIX {
        return Some(SingleInstanceAck { host_pid: None });
    }
    let rest = trimmed.strip_prefix(SINGLE_INSTANCE_ACK_PREFIX)?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let pid_str = rest.trim();
    if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let pid = pid_str.parse::<u32>().ok()?;
    if pid == 0 || pid == u32::MAX {
        return None;
    }
    Some(SingleInstanceAck {
        host_pid: Some(pid),
    })
}

#[cfg(test)]
mod tests {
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
            assert_eq!(parse_single_instance_ack(invalid), None, "should reject {invalid:?}");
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
        assert_eq!(machine.state(), WindowRevealState::Revealed { generation: gen1 });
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
        assert!(FALLBACK_UNCLOAK_TIMEOUT_MS < 1500);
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

        let closed_gen = machine.begin_release_window(Some(gen1)).expect("release gen1");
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

        let closed_gen2 = machine.begin_release_window(Some(gen2)).expect("release gen2");
        assert!(closed_gen2 > gen2);
        assert_eq!(machine.state(), WindowRevealState::Closed);
        assert_eq!(machine.begin_release_window(Some(gen2)), None);
    }

    #[test]
    fn begin_release_window_none_allows_unconditional_quit_teardown() {
        let mut machine = WindowRevealMachine::new();
        let gen1 = machine.begin_window_create(true);
        assert_eq!(machine.try_schedule_release(), Some(gen1));

        let quit_gen = machine.begin_release_window(None).expect("unconditional quit");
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

        let failed_gen = machine.begin_release_window(Some(gen1)).expect("begin release");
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
}
