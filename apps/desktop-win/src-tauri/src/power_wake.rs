// Author: Tanner
// Osmat — Debounced Win32 Power-Resume Wake Primitive for Hub Watchdog

use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const DEFAULT_RESUME_DEBOUNCE: Duration = Duration::from_secs(1);

struct WakeState {
    generation: u64,
    last_resume_at: Option<Instant>,
}

pub struct PowerWakeSignal {
    state: Mutex<WakeState>,
    cv: Condvar,
    debounce: Duration,
}

impl PowerWakeSignal {
    pub fn new(debounce: Duration) -> Self {
        Self {
            state: Mutex::new(WakeState {
                generation: 0,
                last_resume_at: None,
            }),
            cv: Condvar::new(),
            debounce,
        }
    }

    /// Signals a system power-resume event, coalescing back-to-back OS broadcasts
    /// within the configured debounce window. Returns `true` if waiters were woken.
    pub fn notify_resume(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if let Some(prev) = guard.last_resume_at {
            if now.saturating_duration_since(prev) < self.debounce {
                return false;
            }
        }
        guard.last_resume_at = Some(now);
        guard.generation = guard.generation.wrapping_add(1);
        self.cv.notify_all();
        true
    }

    /// Wakes all waiters immediately without debounce (used on shutdown/quit).
    pub fn notify_immediate(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        self.cv.notify_all();
    }

    /// Blocks until either `timeout` elapses or a wake signal arrives.
    /// Returns `true` if woken early by a signal, `false` if the timeout elapsed.
    pub fn wait_or_wake(&self, timeout: Duration) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let start_gen = guard.generation;
        let (guard, _wait_res) = self
            .cv
            .wait_timeout_while(guard, timeout, |st| st.generation == start_gen)
            .unwrap_or_else(|e| e.into_inner());
        guard.generation != start_gen
    }

    pub fn generation(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation
    }
}

pub fn global_wake() -> &'static PowerWakeSignal {
    static GLOBAL: OnceLock<PowerWakeSignal> = OnceLock::new();
    GLOBAL.get_or_init(|| PowerWakeSignal::new(DEFAULT_RESUME_DEBOUNCE))
}

pub fn notify_system_resumed() -> bool {
    global_wake().notify_resume()
}

pub fn notify_watchdog_wake() {
    global_wake().notify_immediate();
}

pub fn wait_or_wake(timeout: Duration) -> bool {
    global_wake().wait_or_wake(timeout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn notify_resume_wakes_waiter_well_under_100ms() {
        let signal = Arc::new(PowerWakeSignal::new(Duration::from_secs(1)));
        let waiter_sig = Arc::clone(&signal);
        let handle = thread::spawn(move || {
            let started = Instant::now();
            let woken = waiter_sig.wait_or_wake(Duration::from_secs(30));
            (woken, started.elapsed())
        });

        thread::sleep(Duration::from_millis(15));
        let trigger_at = Instant::now();
        assert!(signal.notify_resume());

        let (woken, total_elapsed) = handle.join().expect("waiter thread");
        let wake_latency = trigger_at.elapsed();
        assert!(woken, "waiter should be woken by notify_resume");
        assert!(
            wake_latency < Duration::from_millis(100),
            "expected wake latency < 100ms, got {wake_latency:?}"
        );
        assert!(
            total_elapsed < Duration::from_secs(1),
            "should not sleep anywhere near 30s, got {total_elapsed:?}"
        );
    }

    #[test]
    fn rapid_resume_broadcasts_are_coalesced_within_debounce_window() {
        let signal = PowerWakeSignal::new(Duration::from_millis(80));
        assert!(signal.notify_resume());
        let gen1 = signal.generation();
        assert!(!signal.notify_resume(), "second broadcast inside debounce should coalesce");
        assert_eq!(signal.generation(), gen1);

        thread::sleep(Duration::from_millis(95));
        assert!(signal.notify_resume(), "broadcast after debounce window should fire");
        assert_eq!(signal.generation(), gen1 + 1);
    }

    #[test]
    fn notify_immediate_bypasses_debounce_and_wakes_waiter() {
        let signal = Arc::new(PowerWakeSignal::new(Duration::from_secs(10)));
        assert!(signal.notify_resume());

        let waiter_sig = Arc::clone(&signal);
        let handle = thread::spawn(move || waiter_sig.wait_or_wake(Duration::from_secs(30)));
        thread::sleep(Duration::from_millis(15));

        let trigger_at = Instant::now();
        signal.notify_immediate();
        let woken = handle.join().expect("waiter thread");
        assert!(woken);
        assert!(trigger_at.elapsed() < Duration::from_millis(100));
    }
}
