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

impl Default for WindowDestroyGate {
    fn default() -> Self {
        Self::new()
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
#[path = "window_lifecycle_tests.rs"]
mod tests;
