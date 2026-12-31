// Author: Tanner
// Osmat — Persisted Main Window Placement (Multi-Monitor Clamping) & Bounded Pre-Release Flush Gate

use crate::host_runtime::osmat_local_data_dir;
use crate::window_lifecycle;
pub use crate::window_reveal_state::{
    consume_deferred_restore_maximized_on_user_interaction, is_pending_restore_maximized,
    mark_pending_restore_maximized_deferred, pending_restore_maximized_state, plan_window_reveal,
    set_pending_restore_maximized, should_skip_window_event_update, take_pending_restore_maximized,
    PendingMaximizeState, RevealPlan,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Window};

pub const WINDOW_STATE_VERSION: u32 = 1;
pub const WINDOW_STATE_FILENAME: &str = "window-state.json";
pub const DEFAULT_INNER_WIDTH: f64 = 1280.0;
pub const DEFAULT_INNER_HEIGHT: f64 = 820.0;
pub const MIN_INNER_WIDTH: f64 = 920.0;
pub const MIN_INNER_HEIGHT: f64 = 620.0;
pub const PRE_RELEASE_FLUSH_TIMEOUT: Duration = Duration::from_millis(250);
const PLACEMENT_APPLY_TIMEOUT: Duration = Duration::from_secs(2);
const SCALE_FACTOR_EPSILON: f64 = 1e-6;
const DISPATCH_PENDING: u8 = 0;
const DISPATCH_CLAIMED: u8 = 1;
const DISPATCH_CANCELLED: u8 = 2;

static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);
static APPLYING_SAVED_PLACEMENT: AtomicBool = AtomicBool::new(false);

struct ApplyingPlacementGuard;

impl ApplyingPlacementGuard {
    fn enter() -> Self {
        APPLYING_SAVED_PLACEMENT.store(true, Ordering::SeqCst);
        Self
    }
}

impl Drop for ApplyingPlacementGuard {
    fn drop(&mut self) {
        APPLYING_SAVED_PLACEMENT.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowPlacement {
    pub version: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

impl WindowPlacement {
    pub fn is_valid(&self) -> bool {
        self.version == WINDOW_STATE_VERSION
            && self.width > 0
            && self.height > 0
            && self.scale_factor.is_finite()
            && self.scale_factor > 0.0
            && self.scale_factor <= 8.0
    }
}

pub fn window_state_path() -> PathBuf {
    osmat_local_data_dir().join(WINDOW_STATE_FILENAME)
}

pub fn load_window_placement_from_path(path: &Path) -> Option<WindowPlacement> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: WindowPlacement = serde_json::from_str(&raw).ok()?;
    if parsed.is_valid() {
        Some(parsed)
    } else {
        None
    }
}

pub fn save_window_placement_atomic(
    path: &Path,
    placement: &WindowPlacement,
) -> Result<(), String> {
    if !placement.is_valid() {
        return Err("Refusing to persist invalid window placement".to_string());
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("create_dir_all failed: {e}"))?;
        }
    }
    let mut json =
        serde_json::to_string_pretty(placement).map_err(|e| format!("serialize failed: {e}"))?;
    json.push('\n');

    let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        "{}.tmp.{}.{seq}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(WINDOW_STATE_FILENAME),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, json.as_bytes()).map_err(|e| format!("write temp failed: {e}"))?;
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("atomic rename failed: {err}"));
    }
    Ok(())
}

fn intersection_area(placement: &WindowPlacement, monitor: &MonitorWorkArea) -> i64 {
    let p_left = i64::from(placement.x);
    let p_top = i64::from(placement.y);
    let p_right = p_left + i64::from(placement.width);
    let p_bottom = p_top + i64::from(placement.height);

    let m_left = i64::from(monitor.x);
    let m_top = i64::from(monitor.y);
    let m_right = m_left + i64::from(monitor.width);
    let m_bottom = m_top + i64::from(monitor.height);

    let overlap_w = (p_right.min(m_right) - p_left.max(m_left)).max(0);
    let overlap_h = (p_bottom.min(m_bottom) - p_top.max(m_top)).max(0);
    overlap_w.saturating_mul(overlap_h)
}

fn center_distance_sq(placement: &WindowPlacement, monitor: &MonitorWorkArea) -> i128 {
    let px = i128::from(placement.x) * 2 + i128::from(placement.width);
    let py = i128::from(placement.y) * 2 + i128::from(placement.height);
    let mx = i128::from(monitor.x) * 2 + i128::from(monitor.width);
    let my = i128::from(monitor.y) * 2 + i128::from(monitor.height);
    let dx = px - mx;
    let dy = py - my;
    dx * dx + dy * dy
}

fn scale_dimension(size: u32, from_scale: f64, to_scale: f64) -> u32 {
    let from = from_scale.clamp(0.5, 8.0);
    let to = to_scale.clamp(0.5, 8.0);
    (f64::from(size) * (to / from))
        .round()
        .clamp(1.0, f64::from(u32::MAX)) as u32
}

/// Clamps a saved `WindowPlacement` onto an attached monitor's work area, honoring minimum size.
/// Returns `None` if `placement` is invalid or no usable monitor work area is available.
pub fn clamp_placement_to_monitors(
    placement: &WindowPlacement,
    monitors: &[MonitorWorkArea],
) -> Option<WindowPlacement> {
    if !placement.is_valid() {
        return None;
    }
    let valid_monitors: Vec<&MonitorWorkArea> = monitors
        .iter()
        .filter(|m| {
            m.width > 0 && m.height > 0 && m.scale_factor.is_finite() && m.scale_factor > 0.0
        })
        .collect();
    if valid_monitors.is_empty() {
        return None;
    }

    let target = valid_monitors.iter().copied().max_by(|a, b| {
        let area_a = intersection_area(placement, a);
        let area_b = intersection_area(placement, b);
        area_a
            .cmp(&area_b)
            .then_with(|| center_distance_sq(placement, b).cmp(&center_distance_sq(placement, a)))
    })?;

    let scale = target.scale_factor.clamp(0.5, 8.0);
    let min_w = ((MIN_INNER_WIDTH * scale).round().max(1.0) as u32).min(target.width);
    let min_h = ((MIN_INNER_HEIGHT * scale).round().max(1.0) as u32).min(target.height);

    let width =
        scale_dimension(placement.width, placement.scale_factor, scale).clamp(min_w, target.width);
    let height = scale_dimension(placement.height, placement.scale_factor, scale)
        .clamp(min_h, target.height);

    let max_x = i64::from(target.x) + i64::from(target.width) - i64::from(width);
    let max_y = i64::from(target.y) + i64::from(target.height) - i64::from(height);
    let min_x = i64::from(target.x);
    let min_y = i64::from(target.y);

    let clamped_x = i64::from(placement.x).clamp(min_x, max_x.max(min_x)) as i32;
    let clamped_y = i64::from(placement.y).clamp(min_y, max_y.max(min_y)) as i32;

    Some(WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: clamped_x,
        y: clamped_y,
        width,
        height,
        maximized: placement.maximized,
        scale_factor: scale,
    })
}

#[derive(Default)]
struct PlacementTracker {
    current: Option<WindowPlacement>,
}

impl PlacementTracker {
    fn update(
        &mut self,
        bounds: MonitorWorkArea,
        maximized: bool,
        minimized: bool,
    ) -> Option<WindowPlacement> {
        let MonitorWorkArea {
            x,
            y,
            width,
            height,
            scale_factor,
        } = bounds;
        if minimized
            || width == 0
            || height == 0
            || !scale_factor.is_finite()
            || scale_factor <= 0.0
        {
            return None;
        }
        let next = if maximized {
            match &self.current {
                Some(prev) if prev.is_valid() => {
                    let overlap = intersection_area(prev, &bounds) as u64;
                    let normal_area = u64::from(prev.width) * u64::from(prev.height);
                    let prev_scale = prev.scale_factor.clamp(0.5, 8.0);
                    let next_scale = scale_factor.clamp(0.5, 8.0);
                    let scale_changed = (next_scale - prev_scale).abs() > 1e-6;
                    // Restore selects the monitor with the largest intersection.
                    if overlap > normal_area / 2 && !scale_changed {
                        WindowPlacement {
                            maximized: true,
                            scale_factor,
                            ..prev.clone()
                        }
                    } else {
                        let min_w =
                            ((MIN_INNER_WIDTH * next_scale).round().max(1.0) as u32).min(width);
                        let min_h =
                            ((MIN_INNER_HEIGHT * next_scale).round().max(1.0) as u32).min(height);
                        let next_w = scale_dimension(prev.width, prev.scale_factor, next_scale)
                            .clamp(min_w, width);
                        let next_h = scale_dimension(prev.height, prev.scale_factor, next_scale)
                            .clamp(min_h, height);
                        let (next_x, next_y) = if overlap > 0 {
                            let max_x = i64::from(x) + i64::from(width) - i64::from(next_w);
                            let max_y = i64::from(y) + i64::from(height) - i64::from(next_h);
                            (
                                i64::from(prev.x).clamp(i64::from(x), max_x.max(i64::from(x)))
                                    as i32,
                                i64::from(prev.y).clamp(i64::from(y), max_y.max(i64::from(y)))
                                    as i32,
                            )
                        } else {
                            (
                                (i64::from(x) + i64::from(width.saturating_sub(next_w)) / 2) as i32,
                                (i64::from(y) + i64::from(height.saturating_sub(next_h)) / 2)
                                    as i32,
                            )
                        };
                        WindowPlacement {
                            version: WINDOW_STATE_VERSION,
                            x: next_x,
                            y: next_y,
                            width: next_w,
                            height: next_h,
                            maximized: true,
                            scale_factor,
                        }
                    }
                }
                _ => WindowPlacement {
                    version: WINDOW_STATE_VERSION,
                    x,
                    y,
                    width,
                    height,
                    maximized: true,
                    scale_factor,
                },
            }
        } else {
            WindowPlacement {
                version: WINDOW_STATE_VERSION,
                x,
                y,
                width,
                height,
                maximized: false,
                scale_factor,
            }
        };
        if !next.is_valid() {
            return None;
        }
        self.current = Some(next.clone());
        Some(next)
    }

    fn seed(&mut self, placement: WindowPlacement) {
        if placement.is_valid() {
            self.current = Some(placement);
        }
    }
}

fn placement_tracker() -> &'static Mutex<PlacementTracker> {
    static TRACKER: OnceLock<Mutex<PlacementTracker>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(PlacementTracker::default()))
}

pub fn load_saved_window_placement() -> Option<WindowPlacement> {
    load_window_placement_from_path(&window_state_path())
}

/// Returns `true` when both scale factors are finite positive numbers that differ beyond epsilon,
/// indicating a cross-DPI monitor transition that requires re-anchoring window position.
pub fn should_reapply_position_after_dpi_change(
    scale_before: Option<f64>,
    scale_after: Option<f64>,
) -> bool {
    match (scale_before, scale_after) {
        (Some(before), Some(after)) => {
            before.is_finite()
                && after.is_finite()
                && before > 0.0
                && after > 0.0
                && (after - before).abs() > SCALE_FACTOR_EPSILON
        }
        _ => false,
    }
}

fn apply_placement_sequence<FScale, FPos, FSize>(
    clamped: &WindowPlacement,
    mut read_scale: FScale,
    mut set_position: FPos,
    mut set_size: FSize,
) where
    FScale: FnMut() -> Option<f64>,
    FPos: FnMut(i32, i32),
    FSize: FnMut(u32, u32),
{
    let _applying_guard = ApplyingPlacementGuard::enter();
    let scale_before = read_scale();
    set_position(clamped.x, clamped.y);
    set_size(clamped.width, clamped.height);
    let scale_after = read_scale();
    if should_reapply_position_after_dpi_change(scale_before, scale_after) {
        set_position(clamped.x, clamped.y);
    }
}

fn apply_clamped_placement_on_ui_thread(win: &WebviewWindow, clamped: &WindowPlacement) {
    apply_placement_sequence(
        clamped,
        || win.scale_factor().ok(),
        |x, y| {
            let _ = win.set_position(PhysicalPosition::new(x, y));
        },
        |w, h| {
            let _ = win.set_size(PhysicalSize::new(w, h));
        },
    );
}

fn dispatch_placement_to_ui_thread<FDispatch, FGen, FApply>(
    expected_gen: u64,
    timeout: Duration,
    dispatch: FDispatch,
    current_gen: FGen,
    apply_on_ui: FApply,
) -> bool
where
    FDispatch: FnOnce(Box<dyn FnOnce() + Send + 'static>) -> bool,
    FGen: Fn() -> u64 + Send + 'static,
    FApply: FnOnce() -> bool + Send + 'static,
{
    let state = Arc::new(AtomicU8::new(DISPATCH_PENDING));
    let ui_state = Arc::clone(&state);
    let (tx, rx) = mpsc::sync_channel(1);

    let scheduled = dispatch(Box::new(move || {
        if ui_state
            .compare_exchange(
                DISPATCH_PENDING,
                DISPATCH_CLAIMED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_err()
        {
            return;
        }
        let ok = if current_gen() == expected_gen {
            apply_on_ui()
        } else {
            false
        };
        let _ = tx.send(ok);
    }));

    if !scheduled {
        state.store(DISPATCH_CANCELLED, Ordering::SeqCst);
        return false;
    }

    match rx.recv_timeout(timeout) {
        Ok(ok) => ok,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            if state
                .compare_exchange(
                    DISPATCH_PENDING,
                    DISPATCH_CANCELLED,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                )
                .is_ok()
            {
                false
            } else {
                // UI thread already claimed execution right at the timeout boundary; wait for its
                // result so caller never races win.center() against an active geometry apply.
                rx.recv().unwrap_or(false)
            }
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => false,
    }
}

/// Applies saved normal bounds synchronously on the main UI thread while the window is
/// hidden/cloaked, and defers `maximize()` until `uncloak_and_reveal_main` so Win32 never
/// sets `WS_VISIBLE` early.
pub fn apply_saved_window_placement(
    app: &AppHandle,
    win: &WebviewWindow,
    saved: &WindowPlacement,
    expected_gen: u64,
) -> bool {
    let monitors: Vec<MonitorWorkArea> = win
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let area = m.work_area();
            MonitorWorkArea {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width,
                height: area.size.height,
                scale_factor: m.scale_factor(),
            }
        })
        .collect();

    let Some(clamped) = clamp_placement_to_monitors(saved, &monitors) else {
        set_pending_restore_maximized(false);
        return false;
    };

    if let Ok(mut tracker) = placement_tracker().lock() {
        tracker.seed(clamped.clone());
    }

    set_pending_restore_maximized(clamped.maximized);

    if window_lifecycle::is_ui_thread() {
        if window_lifecycle::current_window_generation() != expected_gen {
            set_pending_restore_maximized(false);
            return false;
        }
        apply_clamped_placement_on_ui_thread(win, &clamped);
        return true;
    }

    let handle = app.clone();
    let label = win.label().to_string();
    let applied = dispatch_placement_to_ui_thread(
        expected_gen,
        PLACEMENT_APPLY_TIMEOUT,
        |task| app.run_on_main_thread(task).is_ok(),
        window_lifecycle::current_window_generation,
        move || {
            if let Some(live_win) = handle.get_webview_window(&label) {
                apply_clamped_placement_on_ui_thread(&live_win, &clamped);
                true
            } else {
                false
            }
        },
    );

    if !applied {
        set_pending_restore_maximized(false);
    }
    applied
}

/// Records window move/resize events strictly in memory (zero disk I/O on the Win32 UI thread).
pub fn record_window_event(window: &Window) {
    record_window_event_override(window, None, None, true);
}

/// Records DPI change events in memory using the event's authoritative scale and inner size.
pub fn record_window_scale_factor_changed(
    window: &Window,
    scale_factor: f64,
    new_inner_size: PhysicalSize<u32>,
) {
    let size = (new_inner_size.width > 0 && new_inner_size.height > 0).then_some(new_inner_size);
    record_window_event_override(window, Some(scale_factor), size, false);
}

fn handle_tracked_window_event(
    tracker: &mut PlacementTracker,
    bounds: MonitorWorkArea,
    maximized: bool,
    minimized: bool,
    applying_saved_placement: bool,
    allow_consume_deferred: bool,
) -> Option<WindowPlacement> {
    if minimized {
        return None;
    }
    let pending_state = pending_restore_maximized_state();
    let geometry_changed = tracker.current.as_ref().is_none_or(|prev| {
        prev.x != bounds.x
            || prev.y != bounds.y
            || prev.width != bounds.width
            || prev.height != bounds.height
    });
    if allow_consume_deferred
        && !maximized
        && !applying_saved_placement
        && pending_state == PendingMaximizeState::DeferredAfterUnfocusedReveal
        && geometry_changed
    {
        consume_deferred_restore_maximized_on_user_interaction();
    }
    if should_skip_window_event_update(
        applying_saved_placement,
        is_pending_restore_maximized(),
        maximized,
    ) {
        return None;
    }
    tracker.update(bounds, maximized, false)
}

fn record_window_event_override(
    window: &Window,
    scale_override: Option<f64>,
    size_override: Option<PhysicalSize<u32>>,
    allow_consume_deferred: bool,
) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let applying = APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst);
    let pending_state = pending_restore_maximized_state();
    if !maximized
        && (applying
            || pending_state == PendingMaximizeState::HiddenPendingReveal
            || (!allow_consume_deferred
                && pending_state == PendingMaximizeState::DeferredAfterUnfocusedReveal))
    {
        return;
    }
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let size = match size_override {
        Some(size) => size,
        None => match window.inner_size() {
            Ok(size) => size,
            Err(_) => return,
        },
    };
    let scale = scale_override
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or_else(|| window.scale_factor().unwrap_or(1.0));
    let mut tracker = placement_tracker()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _ = handle_tracked_window_event(
        &mut tracker,
        MonitorWorkArea {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            scale_factor: scale,
        },
        maximized,
        false,
        applying,
        allow_consume_deferred,
    );
}

fn resolve_placement_for_persist(
    tracker: &mut PlacementTracker,
    live_bounds: Option<MonitorWorkArea>,
    maximized: bool,
    minimized: bool,
    applying_saved_placement: bool,
) -> Option<WindowPlacement> {
    let skip_update = should_skip_window_event_update(
        applying_saved_placement,
        is_pending_restore_maximized(),
        maximized,
    );
    if !minimized && !skip_update {
        if let Some(bounds) = live_bounds {
            return tracker
                .update(bounds, maximized, false)
                .or_else(|| tracker.current.clone());
        }
    }
    tracker.current.clone()
}

/// Captures final window placement off the UI thread (during tray release or quit) and persists atomically.
pub fn capture_and_persist_window_placement(win: &WebviewWindow) {
    let minimized = win.is_minimized().unwrap_or(false);
    let maximized = win.is_maximized().unwrap_or(false);
    let applying = APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst);
    let skip_update =
        should_skip_window_event_update(applying, is_pending_restore_maximized(), maximized);
    let live_bounds = if !minimized && !skip_update {
        match (win.outer_position(), win.inner_size()) {
            (Ok(pos), Ok(size)) => Some(MonitorWorkArea {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                scale_factor: win.scale_factor().unwrap_or(1.0),
            }),
            _ => None,
        }
    } else {
        None
    };
    let to_persist = {
        let mut tracker = placement_tracker()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        resolve_placement_for_persist(&mut tracker, live_bounds, maximized, minimized, applying)
    };
    if let Some(placement) = to_persist {
        let _ = save_window_placement_atomic(&window_state_path(), &placement);
    }
}

#[derive(Default)]
struct FlushGateState {
    next_token: u64,
    active_token: Option<u64>,
    completed: bool,
}

pub struct PreReleaseFlushGate {
    state: Mutex<FlushGateState>,
    cvar: Condvar,
}

impl PreReleaseFlushGate {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(FlushGateState::default()),
            cvar: Condvar::new(),
        }
    }

    pub fn begin(&self) -> u64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.next_token = st.next_token.wrapping_add(1).max(1);
        let token = st.next_token;
        st.active_token = Some(token);
        st.completed = false;
        token
    }

    pub fn complete(&self, token: u64) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_token == Some(token) {
            st.completed = true;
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
            st.completed = false;
        }
    }

    pub fn wait_for(&self, token: u64, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.active_token != Some(token) {
                return false;
            }
            if st.completed {
                st.active_token = None;
                st.completed = false;
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                st.active_token = None;
                st.completed = false;
                return false;
            }
            let remaining = deadline.saturating_duration_since(now);
            let (guard, wait_res) = self
                .cvar
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = guard;
            if wait_res.timed_out() && !st.completed {
                if st.active_token == Some(token) {
                    st.active_token = None;
                    st.completed = false;
                }
                return false;
            }
        }
    }
}

impl Default for PreReleaseFlushGate {
    fn default() -> Self {
        Self::new()
    }
}

fn flush_gate() -> &'static PreReleaseFlushGate {
    static GATE: OnceLock<PreReleaseFlushGate> = OnceLock::new();
    GATE.get_or_init(PreReleaseFlushGate::new)
}

#[tauri::command]
pub fn osmat_flush_complete(token: u64) -> bool {
    flush_gate().complete(token)
}

pub fn request_pre_release_flush(win: &WebviewWindow, timeout: Duration) -> bool {
    let gate = flush_gate();
    let token = gate.begin();
    let script = format!(
        "window.dispatchEvent(new CustomEvent('osmat:prepare-release',{{detail:{{token:{token}}}}}))"
    );
    if win.eval(&script).is_err() {
        gate.cancel(token);
        return false;
    }
    gate.wait_for(token, timeout)
}

#[cfg(test)]
#[path = "window_state_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "window_state_reveal_tests.rs"]
mod reveal_tests;
