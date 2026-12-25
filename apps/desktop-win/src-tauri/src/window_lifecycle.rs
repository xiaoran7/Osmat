// Author: Tanner
// Osmat — Bounded Main Window Teardown Gate & Authenticated Single-Instance IPC ACK Parsing

use std::env;
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::thread::ThreadId;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const FALLBACK_UNCLOAK_TIMEOUT_MS: u64 = 1200;
pub const WINDOW_DESTROY_TIMEOUT: Duration = Duration::from_millis(1500);
pub const SINGLE_INSTANCE_ACK_PREFIX: &str = "OSMAT_ACK";

static PENDING_ACTIVATE_FOCUS: AtomicBool = AtomicBool::new(false);
static UI_THREAD_ID: OnceLock<ThreadId> = OnceLock::new();

pub fn register_ui_thread() {
    let _ = UI_THREAD_ID.set(std::thread::current().id());
}

pub fn is_ui_thread() -> bool {
    UI_THREAD_ID
        .get()
        .is_some_and(|&id| id == std::thread::current().id())
}

pub fn reset_pending_activate_focus(activate_focus: bool) {
    PENDING_ACTIVATE_FOCUS.store(activate_focus, Ordering::SeqCst);
}

pub fn merge_pending_activate_focus(activate_focus: bool) {
    PENDING_ACTIVATE_FOCUS.fetch_or(activate_focus, Ordering::SeqCst);
}

pub fn take_pending_activate_focus() -> bool {
    PENDING_ACTIVATE_FOCUS.swap(false, Ordering::SeqCst)
}

pub fn resolve_reveal_focus(activate_focus: bool) -> bool {
    let pending = take_pending_activate_focus();
    activate_focus || pending
}

/// Tracks which `WINDOW_GEN` has already been scheduled for reveal so late
/// `osmat_first_frame_ready` signals or fallback timers never unminimize a revealed window.
pub struct RevealGuard {
    revealed_gen: AtomicU64,
}

impl RevealGuard {
    pub const fn new() -> Self {
        Self {
            revealed_gen: AtomicU64::new(0),
        }
    }

    pub fn reset(&self) {
        self.revealed_gen.store(0, Ordering::SeqCst);
    }

    pub fn is_revealed(&self, window_gen: u64) -> bool {
        window_gen != 0 && self.revealed_gen.load(Ordering::SeqCst) == window_gen
    }

    pub fn mark_revealed(&self, window_gen: u64) -> bool {
        if window_gen == 0 {
            return false;
        }
        self.revealed_gen.swap(window_gen, Ordering::SeqCst) != window_gen
    }

    pub fn should_skip_initial_reveal(&self, quit_requested: bool, window_gen: u64) -> bool {
        quit_requested || window_gen == 0 || self.is_revealed(window_gen)
    }
}

static MAIN_REVEAL_GUARD: RevealGuard = RevealGuard::new();

pub fn reset_revealed_window_gen() {
    MAIN_REVEAL_GUARD.reset();
}

pub fn is_window_gen_revealed(window_gen: u64) -> bool {
    MAIN_REVEAL_GUARD.is_revealed(window_gen)
}

pub fn mark_window_gen_revealed(window_gen: u64) -> bool {
    MAIN_REVEAL_GUARD.mark_revealed(window_gen)
}

pub fn should_skip_initial_reveal(quit_requested: bool, window_gen: u64) -> bool {
    MAIN_REVEAL_GUARD.should_skip_initial_reveal(quit_requested, window_gen)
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
    fn pending_activate_focus_consumes_once_and_merges_with_logical_or() {
        reset_pending_activate_focus(true);
        assert!(take_pending_activate_focus());
        assert!(!take_pending_activate_focus());

        // Background open followed by foreground wake while still cloaked preserves focus.
        reset_pending_activate_focus(false);
        merge_pending_activate_focus(true);
        merge_pending_activate_focus(false);
        assert!(take_pending_activate_focus());
        assert!(!take_pending_activate_focus());

        // Self-test unfocused open stays unfocused.
        reset_pending_activate_focus(false);
        assert!(!take_pending_activate_focus());

        assert_eq!(FALLBACK_UNCLOAK_TIMEOUT_MS, 1200);
        assert!(FALLBACK_UNCLOAK_TIMEOUT_MS < 1500);
    }

    #[test]
    fn ui_thread_guard_distinguishes_registered_thread_from_worker_threads() {
        register_ui_thread();
        assert!(is_ui_thread());
        let worker_saw_ui = thread::spawn(is_ui_thread).join().expect("worker thread");
        assert!(!worker_saw_ui);
    }

    #[test]
    fn reveal_guard_fences_late_first_frame_per_generation_and_respects_quit() {
        let guard = RevealGuard::new();
        assert!(guard.should_skip_initial_reveal(false, 0));
        assert!(!guard.should_skip_initial_reveal(false, 1));
        assert!(guard.should_skip_initial_reveal(true, 1));

        // First reveal for generation 1 succeeds; subsequent late first-frame/reload is skipped.
        assert!(guard.mark_revealed(1));
        assert!(guard.is_revealed(1));
        assert!(guard.should_skip_initial_reveal(false, 1));
        assert!(!guard.mark_revealed(1));

        // New window generation is not yet revealed until explicitly marked.
        assert!(!guard.is_revealed(2));
        assert!(!guard.should_skip_initial_reveal(false, 2));
        assert!(guard.mark_revealed(2));
        assert!(guard.is_revealed(2));
        assert!(!guard.is_revealed(1));

        // Reset clears revealed state (e.g. on webview release).
        guard.reset();
        assert!(!guard.is_revealed(2));
        assert!(!guard.should_skip_initial_reveal(false, 2));
    }

    #[test]
    fn resolve_reveal_focus_merges_caller_and_concurrent_pending_focus() {
        // Concurrent open_or_focus_main_window(&app, true) merges focus before UI closure runs.
        reset_pending_activate_focus(false);
        merge_pending_activate_focus(true);
        assert!(resolve_reveal_focus(false));
        assert!(!take_pending_activate_focus());

        // Explicit caller focus still consumes and clears pending flag.
        reset_pending_activate_focus(true);
        assert!(resolve_reveal_focus(true));
        assert!(!take_pending_activate_focus());

        // Unfocused open with no concurrent focus stays unfocused.
        reset_pending_activate_focus(false);
        assert!(!resolve_reveal_focus(false));
    }
}
