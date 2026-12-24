// Author: Tanner
// Osmat — Persisted Main Window Placement (Multi-Monitor Clamping) & Bounded Pre-Release Flush Gate

use crate::host_runtime::osmat_local_data_dir;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow, Window};

pub const WINDOW_STATE_VERSION: u32 = 1;
pub const WINDOW_STATE_FILENAME: &str = "window-state.json";
pub const DEFAULT_INNER_WIDTH: f64 = 1280.0;
pub const DEFAULT_INNER_HEIGHT: f64 = 820.0;
pub const MIN_INNER_WIDTH: f64 = 920.0;
pub const MIN_INNER_HEIGHT: f64 = 620.0;
pub const PRE_RELEASE_FLUSH_TIMEOUT: Duration = Duration::from_millis(250);

static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);
static PENDING_RESTORE_MAXIMIZED: AtomicBool = AtomicBool::new(false);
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

pub fn set_pending_restore_maximized(maximized: bool) {
    PENDING_RESTORE_MAXIMIZED.store(maximized, Ordering::SeqCst);
}

pub fn take_pending_restore_maximized() -> bool {
    PENDING_RESTORE_MAXIMIZED.swap(false, Ordering::SeqCst)
}

/// Skips non-maximized move/resize updates while initial saved bounds are being applied
/// or while a saved maximized restore is still pending reveal.
pub fn should_skip_window_event_update(
    applying_saved_placement: bool,
    pending_restore_maximized: bool,
    is_maximized: bool,
) -> bool {
    !is_maximized && (applying_saved_placement || pending_restore_maximized)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevealPlan {
    pub maximize: bool,
    pub show: bool,
    pub uncloak: bool,
    pub focus: bool,
}

pub fn plan_window_reveal(should_maximize: bool, activate_focus: bool) -> RevealPlan {
    RevealPlan {
        maximize: should_maximize,
        show: true,
        uncloak: true,
        focus: activate_focus,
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

pub fn save_window_placement_atomic(path: &Path, placement: &WindowPlacement) -> Result<(), String> {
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
        .filter(|m| m.width > 0 && m.height > 0 && m.scale_factor.is_finite() && m.scale_factor > 0.0)
        .collect();
    if valid_monitors.is_empty() {
        return None;
    }

    let target = valid_monitors
        .iter()
        .copied()
        .max_by(|a, b| {
            let area_a = intersection_area(placement, a);
            let area_b = intersection_area(placement, b);
            area_a
                .cmp(&area_b)
                .then_with(|| center_distance_sq(placement, b).cmp(&center_distance_sq(placement, a)))
        })?;

    let scale = target.scale_factor.clamp(0.5, 8.0);
    let min_w = ((MIN_INNER_WIDTH * scale).round().max(1.0) as u32).min(target.width);
    let min_h = ((MIN_INNER_HEIGHT * scale).round().max(1.0) as u32).min(target.height);

    let width = placement.width.clamp(min_w, target.width);
    let height = placement.height.clamp(min_h, target.height);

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
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        maximized: bool,
        minimized: bool,
        scale_factor: f64,
    ) -> Option<WindowPlacement> {
        if minimized || width == 0 || height == 0 || !scale_factor.is_finite() || scale_factor <= 0.0 {
            return None;
        }
        let next = if maximized {
            match &self.current {
                Some(prev) if prev.is_valid() => WindowPlacement {
                    maximized: true,
                    scale_factor,
                    ..prev.clone()
                },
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

/// Applies saved normal bounds while the window is hidden/cloaked, and defers
/// `maximize()` until `uncloak_and_reveal_main` so Win32 never sets `WS_VISIBLE` early.
pub fn apply_saved_window_placement(win: &WebviewWindow, saved: &WindowPlacement) -> bool {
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
    let _applying_guard = ApplyingPlacementGuard::enter();
    let _ = win.set_position(PhysicalPosition::new(clamped.x, clamped.y));
    let _ = win.set_size(PhysicalSize::new(clamped.width, clamped.height));
    true
}

/// Records window move/resize events strictly in memory (zero disk I/O on the Win32 UI thread).
pub fn record_window_event(window: &Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    if should_skip_window_event_update(
        APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst),
        PENDING_RESTORE_MAXIMIZED.load(Ordering::SeqCst),
        maximized,
    ) {
        return;
    }
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let mut tracker = placement_tracker().lock().unwrap_or_else(|e| e.into_inner());
    let _ = tracker.update(pos.x, pos.y, size.width, size.height, maximized, false, scale);
}

/// Captures final window placement off the UI thread (during tray release or quit) and persists atomically.
pub fn capture_and_persist_window_placement(win: &WebviewWindow) {
    let minimized = win.is_minimized().unwrap_or(false);
    let maximized = win.is_maximized().unwrap_or(false);
    let skip_update = should_skip_window_event_update(
        APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst),
        PENDING_RESTORE_MAXIMIZED.load(Ordering::SeqCst),
        maximized,
    );
    let to_persist = if !minimized && !skip_update {
        if let (Ok(pos), Ok(size)) = (win.outer_position(), win.inner_size()) {
            let scale = win.scale_factor().unwrap_or(1.0);
            let mut tracker = placement_tracker().lock().unwrap_or_else(|e| e.into_inner());
            tracker
                .update(pos.x, pos.y, size.width, size.height, maximized, false, scale)
                .or_else(|| tracker.current.clone())
        } else {
            placement_tracker()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .current
                .clone()
        }
    } else {
        placement_tracker()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current
            .clone()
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
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn placement_atomic_roundtrip_and_corrupt_fallback() {
        let dir = std::env::temp_dir().join(format!(
            "osmat-window-state-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join(WINDOW_STATE_FILENAME);

        let sample = WindowPlacement {
            version: WINDOW_STATE_VERSION,
            x: 1960,
            y: 80,
            width: 1440,
            height: 900,
            maximized: true,
            scale_factor: 1.5,
        };
        save_window_placement_atomic(&path, &sample).expect("atomic save");
        let loaded = load_window_placement_from_path(&path).expect("load saved");
        assert_eq!(loaded, sample);

        fs::write(&path, "{not-valid-json").expect("write corrupt");
        assert_eq!(load_window_placement_from_path(&path), None);

        fs::write(
            &path,
            r#"{"version":1,"x":0,"y":0,"width":0,"height":800,"maximized":false,"scaleFactor":1.0}"#,
        )
        .expect("write zero width");
        assert_eq!(load_window_placement_from_path(&path), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn monitor_clamping_handles_secondary_disconnected_and_min_size() {
        let primary = MonitorWorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.0,
        };
        let secondary = MonitorWorkArea {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1400,
            scale_factor: 1.25,
        };

        let on_secondary = WindowPlacement {
            version: WINDOW_STATE_VERSION,
            x: 2100,
            y: 120,
            width: 1600,
            height: 1000,
            maximized: false,
            scale_factor: 1.25,
        };
        let clamped_sec =
            clamp_placement_to_monitors(&on_secondary, &[primary, secondary]).expect("secondary");
        assert_eq!(clamped_sec.x, 2100);
        assert_eq!(clamped_sec.y, 120);
        assert_eq!(clamped_sec.width, 1600);
        assert_eq!(clamped_sec.height, 1000);

        let clamped_primary =
            clamp_placement_to_monitors(&on_secondary, &[primary]).expect("clamped to primary");
        assert!(clamped_primary.x >= primary.x);
        assert!(clamped_primary.x + clamped_primary.width as i32 <= primary.x + primary.width as i32);
        assert!(clamped_primary.y >= primary.y);
        assert!(clamped_primary.y + clamped_primary.height as i32 <= primary.y + primary.height as i32);

        let tiny = WindowPlacement {
            version: WINDOW_STATE_VERSION,
            x: 50,
            y: 50,
            width: 300,
            height: 200,
            maximized: false,
            scale_factor: 1.0,
        };
        let min_clamped = clamp_placement_to_monitors(&tiny, &[primary]).expect("min clamped");
        assert_eq!(min_clamped.width, 920);
        assert_eq!(min_clamped.height, 620);

        assert_eq!(clamp_placement_to_monitors(&tiny, &[]), None);
    }

    #[test]
    fn tracker_preserves_normal_bounds_when_maximized_and_ignores_minimized() {
        let mut tracker = PlacementTracker::default();
        let normal = tracker
            .update(120, 90, 1320, 860, false, false, 1.0)
            .expect("normal");
        assert!(!normal.maximized);

        let maxed = tracker
            .update(0, 0, 1920, 1040, true, false, 1.0)
            .expect("maximized");
        assert!(maxed.maximized);
        assert_eq!((maxed.x, maxed.y, maxed.width, maxed.height), (120, 90, 1320, 860));

        assert_eq!(tracker.update(-32000, -32000, 160, 28, false, true, 1.0), None);
        assert_eq!(tracker.update(0, 0, 0, 0, false, false, 1.0), None);
        assert_eq!(tracker.current, Some(maxed));
    }

    #[test]
    fn pending_restore_maximized_consumes_once() {
        set_pending_restore_maximized(true);
        assert!(take_pending_restore_maximized());
        assert!(!take_pending_restore_maximized());

        set_pending_restore_maximized(false);
        assert!(!take_pending_restore_maximized());
    }

    #[test]
    fn placement_guard_preserves_maximized_during_initial_setup_and_pending_restore() {
        let mut tracker = PlacementTracker::default();
        let seeded = WindowPlacement {
            version: WINDOW_STATE_VERSION,
            x: 100,
            y: 60,
            width: 1360,
            height: 860,
            maximized: true,
            scale_factor: 1.25,
        };
        tracker.seed(seeded.clone());

        {
            let _guard = ApplyingPlacementGuard::enter();
            assert!(APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));
            assert!(should_skip_window_event_update(true, true, false));
            assert!(should_skip_window_event_update(true, false, false));
            assert!(!should_skip_window_event_update(true, true, true));
        }
        assert!(!APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));

        // While reveal has not maximized the window yet, non-maximized move/resize events are skipped.
        assert!(should_skip_window_event_update(false, true, false));
        if !should_skip_window_event_update(false, true, false) {
            let _ = tracker.update(100, 60, 1280, 820, false, false, 1.25);
        }
        assert_eq!(tracker.current, Some(seeded.clone()));

        // Once reveal completes and pending_restore_maximized is cleared, normal updates record.
        assert!(!should_skip_window_event_update(false, false, false));
        let updated = tracker
            .update(180, 110, 1400, 900, false, false, 1.25)
            .expect("normal update after reveal");
        assert!(!updated.maximized);
        assert_eq!((updated.x, updated.y, updated.width, updated.height), (180, 110, 1400, 900));
    }

    #[test]
    fn reveal_plan_covers_all_maximized_and_focus_pairs() {
        assert_eq!(
            plan_window_reveal(false, false),
            RevealPlan {
                maximize: false,
                show: true,
                uncloak: true,
                focus: false,
            }
        );
        assert_eq!(
            plan_window_reveal(false, true),
            RevealPlan {
                maximize: false,
                show: true,
                uncloak: true,
                focus: true,
            }
        );
        assert_eq!(
            plan_window_reveal(true, false),
            RevealPlan {
                maximize: true,
                show: true,
                uncloak: true,
                focus: false,
            }
        );
        assert_eq!(
            plan_window_reveal(true, true),
            RevealPlan {
                maximize: true,
                show: true,
                uncloak: true,
                focus: true,
            }
        );
    }

    #[test]
    fn flush_gate_completes_on_matching_token_and_bounds_timeout() {
        let gate = Arc::new(PreReleaseFlushGate::new());
        let tok1 = gate.begin();
        assert!(!gate.complete(tok1 + 99), "stale or future token must be rejected");

        let gate_bg = Arc::clone(&gate);
        let waiter = thread::spawn(move || gate_bg.wait_for(tok1, Duration::from_millis(250)));
        thread::sleep(Duration::from_millis(15));
        assert!(gate.complete(tok1));
        assert!(waiter.join().expect("join waiter"));

        let tok2 = gate.begin();
        assert!(tok2 > tok1);
        let start = Instant::now();
        let ok = gate.wait_for(tok2, Duration::from_millis(60));
        let elapsed = start.elapsed();
        assert!(!ok);
        assert!(elapsed >= Duration::from_millis(45));
        assert!(elapsed < Duration::from_millis(250));
    }
}
