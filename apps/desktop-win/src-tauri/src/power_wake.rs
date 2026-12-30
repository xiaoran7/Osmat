// Author: Tanner
// Osmat — Debounced Win32 Power-Resume Wake Primitives for Hub & Runner Watchdogs

use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const DEFAULT_RESUME_DEBOUNCE: Duration = Duration::from_secs(1);
pub const PBT_APMRESUMESUSPEND: u32 = 0x0007;
pub const PBT_APMRESUMEAUTOMATIC: u32 = 0x0012;
pub const POWER_RESUMED_EVENT: &str = "osmat:power-resumed";

pub fn build_power_resumed_bridge_script() -> String {
    format!("window.dispatchEvent(new CustomEvent('{POWER_RESUMED_EVENT}'))")
}

type ResumeCallback = Arc<dyn Fn() + Send + Sync>;

pub const fn is_power_resume_event(event_type: u32) -> bool {
    matches!(event_type, PBT_APMRESUMESUSPEND | PBT_APMRESUMEAUTOMATIC)
}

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

pub fn hub_wake() -> &'static PowerWakeSignal {
    static HUB: OnceLock<PowerWakeSignal> = OnceLock::new();
    HUB.get_or_init(|| PowerWakeSignal::new(DEFAULT_RESUME_DEBOUNCE))
}

pub fn runner_wake() -> &'static PowerWakeSignal {
    static RUNNER: OnceLock<PowerWakeSignal> = OnceLock::new();
    RUNNER.get_or_init(|| PowerWakeSignal::new(DEFAULT_RESUME_DEBOUNCE))
}

fn notify_system_resumed_with(hub: &PowerWakeSignal, runner: &PowerWakeSignal) -> bool {
    if hub.notify_resume() {
        runner.notify_immediate();
        return true;
    }
    false
}

pub fn notify_system_resumed() -> bool {
    notify_system_resumed_with(hub_wake(), runner_wake())
}

pub fn notify_hub_watchdog_wake() {
    hub_wake().notify_immediate();
}

pub fn notify_runner_watchdog_wake() {
    runner_wake().notify_immediate();
}

pub fn notify_all_watchdogs_wake() {
    hub_wake().notify_immediate();
    runner_wake().notify_immediate();
}

fn system_resume_callback() -> &'static Mutex<Option<ResumeCallback>> {
    static CB: OnceLock<Mutex<Option<ResumeCallback>>> = OnceLock::new();
    CB.get_or_init(|| Mutex::new(None))
}

pub fn set_system_resume_callback<F>(cb: F)
where
    F: Fn() + Send + Sync + 'static,
{
    let mut guard = system_resume_callback()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = Some(Arc::new(cb));
}

fn dispatch_system_resume_callback() {
    let cb = {
        let guard = system_resume_callback()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.clone()
    };
    if let Some(cb) = cb {
        cb();
    }
}

fn handle_power_event_with<F>(
    event_type: u32,
    hub: &PowerWakeSignal,
    runner: &PowerWakeSignal,
    on_resume: F,
) -> bool
where
    F: FnOnce(),
{
    if is_power_resume_event(event_type) && notify_system_resumed_with(hub, runner) {
        on_resume();
        return true;
    }
    false
}

pub fn handle_power_event(event_type: u32) -> bool {
    handle_power_event_with(
        event_type,
        hub_wake(),
        runner_wake(),
        dispatch_system_resume_callback,
    )
}

struct PowerNotificationSlot {
    handle: Mutex<Option<isize>>,
}

impl PowerNotificationSlot {
    fn new() -> Self {
        Self {
            handle: Mutex::new(None),
        }
    }

    fn register_with<F>(&self, register_fn: F) -> Result<bool, u32>
    where
        F: FnOnce() -> Result<isize, u32>,
    {
        let mut guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return Ok(false);
        }
        let raw = register_fn()?;
        if raw == 0 || raw == -1 {
            return Err(0);
        }
        *guard = Some(raw);
        Ok(true)
    }

    fn unregister_with<F>(&self, unregister_fn: F) -> Result<bool, u32>
    where
        F: FnOnce(isize) -> Result<(), u32>,
    {
        let raw = {
            let mut guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(raw) = guard.take() else {
                return Ok(false);
            };
            raw
        };
        unregister_fn(raw)?;
        Ok(true)
    }

    #[cfg(test)]
    fn is_registered(&self) -> bool {
        self.handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }
}

fn global_power_listener() -> &'static PowerNotificationSlot {
    static SLOT: OnceLock<PowerNotificationSlot> = OnceLock::new();
    SLOT.get_or_init(PowerNotificationSlot::new)
}

#[cfg(windows)]
unsafe extern "system" fn power_suspend_resume_callback(
    _context: *const std::ffi::c_void,
    event_type: u32,
    _setting: *const std::ffi::c_void,
) -> u32 {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = handle_power_event(event_type);
    }));
    windows::Win32::Foundation::ERROR_SUCCESS.0
}

#[cfg(windows)]
fn register_win32_power_listener() -> Result<isize, u32> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{ERROR_SUCCESS, HANDLE};
    use windows::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS,
    };
    use windows::Win32::UI::WindowsAndMessaging::DEVICE_NOTIFY_CALLBACK;

    let mut params = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(power_suspend_resume_callback),
        Context: std::ptr::null_mut(),
    };
    let mut raw_handle: *mut c_void = std::ptr::null_mut();
    let status = unsafe {
        PowerRegisterSuspendResumeNotification(
            DEVICE_NOTIFY_CALLBACK,
            HANDLE((&mut params as *mut DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS).cast::<c_void>()),
            &mut raw_handle,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(status.0);
    }
    Ok(raw_handle as isize)
}

#[cfg(windows)]
fn unregister_win32_power_listener(raw_handle: isize) -> Result<(), u32> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Power::{PowerUnregisterSuspendResumeNotification, HPOWERNOTIFY};

    let status = unsafe { PowerUnregisterSuspendResumeNotification(HPOWERNOTIFY(raw_handle)) };
    if status != ERROR_SUCCESS {
        return Err(status.0);
    }
    Ok(())
}

/// Registers the process-lifetime Win32 suspend/resume callback idempotently.
/// Returns `Ok(true)` if newly registered, `Ok(false)` if already registered (or non-Windows).
pub fn register_system_power_listener() -> Result<bool, u32> {
    #[cfg(windows)]
    {
        global_power_listener().register_with(register_win32_power_listener)
    }
    #[cfg(not(windows))]
    {
        let _ = global_power_listener();
        Ok(false)
    }
}

/// Unregisters the process-lifetime Win32 suspend/resume callback idempotently.
/// Returns `true` if a registered handle was released, `false` if already unregistered.
pub fn unregister_system_power_listener() -> bool {
    #[cfg(windows)]
    {
        global_power_listener()
            .unregister_with(unregister_win32_power_listener)
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = global_power_listener();
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn power_resumed_bridge_script_dispatches_custom_event_only() {
        let script = build_power_resumed_bridge_script();
        assert!(
            script.contains("new CustomEvent('osmat:power-resumed')"),
            "expected dedicated custom event dispatch, got: {script}"
        );
        assert!(
            !script.contains("new Event('online')"),
            "must not synthesize browser online event, got: {script}"
        );
    }

    #[test]
    fn resume_event_predicate_matches_only_resume_events() {
        assert!(is_power_resume_event(PBT_APMRESUMESUSPEND));
        assert!(is_power_resume_event(PBT_APMRESUMEAUTOMATIC));
        assert!(!is_power_resume_event(0x0004)); // PBT_APMSUSPEND
        assert!(!is_power_resume_event(0x000A)); // PBT_APMPOWERSTATUSCHANGE
        assert!(!is_power_resume_event(0x8013)); // PBT_POWERSETTINGCHANGE
    }

    #[test]
    fn handle_power_event_filters_and_coalesces_callbacks_within_debounce() {
        let hub = PowerWakeSignal::new(Duration::from_millis(80));
        let runner = PowerWakeSignal::new(Duration::from_millis(80));
        let callback_hits = AtomicUsize::new(0);

        // Non-resume events must neither wake nor invoke callback.
        assert!(!handle_power_event_with(0x0004, &hub, &runner, || {
            callback_hits.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(hub.generation(), 0);
        assert_eq!(runner.generation(), 0);
        assert_eq!(callback_hits.load(Ordering::SeqCst), 0);

        // First resume event wakes both hub and runner channels and invokes callback.
        assert!(handle_power_event_with(
            PBT_APMRESUMEAUTOMATIC,
            &hub,
            &runner,
            || {
                callback_hits.fetch_add(1, Ordering::SeqCst);
            }
        ));
        assert_eq!(hub.generation(), 1);
        assert_eq!(runner.generation(), 1);
        assert_eq!(callback_hits.load(Ordering::SeqCst), 1);

        // Back-to-back PBT_APMRESUMESUSPEND inside debounce window is coalesced for both channels.
        assert!(!handle_power_event_with(
            PBT_APMRESUMESUSPEND,
            &hub,
            &runner,
            || {
                callback_hits.fetch_add(1, Ordering::SeqCst);
            }
        ));
        assert_eq!(hub.generation(), 1);
        assert_eq!(runner.generation(), 1);
        assert_eq!(callback_hits.load(Ordering::SeqCst), 1);

        // After debounce window elapses, next resume event fires again on both channels.
        thread::sleep(Duration::from_millis(95));
        assert!(handle_power_event_with(
            PBT_APMRESUMESUSPEND,
            &hub,
            &runner,
            || {
                callback_hits.fetch_add(1, Ordering::SeqCst);
            }
        ));
        assert_eq!(hub.generation(), 2);
        assert_eq!(runner.generation(), 2);
        assert_eq!(callback_hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn power_listener_slot_transitions_are_idempotent_and_reject_invalid_handles() {
        let slot = PowerNotificationSlot::new();
        let register_calls = AtomicUsize::new(0);
        let unregister_calls = AtomicUsize::new(0);
        let last_unregistered = Mutex::new(None);

        // Unregistering before registering is a clean no-op.
        assert_eq!(
            slot.unregister_with(|_| {
                unregister_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            Ok(false)
        );
        assert_eq!(unregister_calls.load(Ordering::SeqCst), 0);

        // Failed registration leaves slot unregistered.
        assert_eq!(slot.register_with(|| Err(5)), Err(5));
        assert!(!slot.is_registered());

        // Null and INVALID_HANDLE_VALUE (-1) are rejected.
        assert_eq!(slot.register_with(|| Ok(0)), Err(0));
        assert_eq!(slot.register_with(|| Ok(-1)), Err(0));
        assert!(!slot.is_registered());

        // First valid registration stores handle; repeat registration is idempotent.
        assert_eq!(
            slot.register_with(|| {
                register_calls.fetch_add(1, Ordering::SeqCst);
                Ok(0x1234)
            }),
            Ok(true)
        );
        assert!(slot.is_registered());
        assert_eq!(
            slot.register_with(|| {
                register_calls.fetch_add(1, Ordering::SeqCst);
                Ok(0x5678)
            }),
            Ok(false)
        );
        assert_eq!(register_calls.load(Ordering::SeqCst), 1);

        // First unregistration releases handle; repeat unregistration is idempotent.
        assert_eq!(
            slot.unregister_with(|raw| {
                unregister_calls.fetch_add(1, Ordering::SeqCst);
                *last_unregistered.lock().unwrap() = Some(raw);
                Ok(())
            }),
            Ok(true)
        );
        assert!(!slot.is_registered());
        assert_eq!(*last_unregistered.lock().unwrap(), Some(0x1234));
        assert_eq!(
            slot.unregister_with(|_| {
                unregister_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            Ok(false)
        );
        assert_eq!(unregister_calls.load(Ordering::SeqCst), 1);

        // Re-registering after clean unregistration works.
        assert_eq!(slot.register_with(|| Ok(0x9ABC)), Ok(true));
        assert!(slot.is_registered());
    }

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
        assert!(
            !signal.notify_resume(),
            "second broadcast inside debounce should coalesce"
        );
        assert_eq!(signal.generation(), gen1);

        thread::sleep(Duration::from_millis(95));
        assert!(
            signal.notify_resume(),
            "broadcast after debounce window should fire"
        );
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

    #[test]
    fn watchdog_wake_channels_are_isolated_and_shared_events_wake_both() {
        let hub0 = hub_wake().generation();
        let runner0 = runner_wake().generation();

        // Hub wake must wake only hub_wake().
        notify_hub_watchdog_wake();
        assert_eq!(hub_wake().generation(), hub0 + 1);
        assert_eq!(runner_wake().generation(), runner0);

        // Runner wake must wake only runner_wake().
        notify_runner_watchdog_wake();
        assert_eq!(hub_wake().generation(), hub0 + 1);
        assert_eq!(runner_wake().generation(), runner0 + 1);

        // Shutdown broadcast wakes both hub_wake() and runner_wake().
        notify_all_watchdogs_wake();
        assert_eq!(hub_wake().generation(), hub0 + 2);
        assert_eq!(runner_wake().generation(), runner0 + 2);

        // Win32 power resume wakes both channels and coalesces immediate duplicates.
        let hub_before_resume = hub_wake().generation();
        let runner_before_resume = runner_wake().generation();
        assert!(handle_power_event(PBT_APMRESUMEAUTOMATIC));
        assert_eq!(hub_wake().generation(), hub_before_resume + 1);
        assert_eq!(runner_wake().generation(), runner_before_resume + 1);

        assert!(!handle_power_event(PBT_APMRESUMESUSPEND));
        assert_eq!(hub_wake().generation(), hub_before_resume + 1);
        assert_eq!(runner_wake().generation(), runner_before_resume + 1);
    }
}
