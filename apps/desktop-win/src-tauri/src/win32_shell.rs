// Author: Tanner
// Osmat v2.0.1 — Anti-Flash DWMWA_CLOAK + Dual-Theme Brush + Explicit SW_SHOWNORMAL + Snap Layouts

use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::fs;
use std::mem::size_of;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, Once, OnceLock};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_USE_IMMERSIVE_DARK_MODE,
    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
};
use windows::Win32::Graphics::Gdi::{CreateSolidBrush, FillRect, ScreenToClient, HBRUSH, HDC};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, GetClientRect, IsIconic, IsZoomed,
    SetForegroundWindow, ShowWindow, ASFW_ANY, HTCAPTION, HTCLIENT, SW_RESTORE, SW_SHOWMAXIMIZED,
    SW_SHOWNORMAL, WM_DPICHANGED, LoadIconW, SendMessageW, ICON_BIG, IDI_APPLICATION, WM_SETICON,
    WM_ERASEBKGND, WM_NCDESTROY, WM_NCHITTEST, WM_POWERBROADCAST,
};

const OSMAT_SUBCLASS_ID: usize = 0x054D_4154;
const PBT_APMRESUMESUSPEND: usize = 0x0007;
const PBT_APMRESUMEAUTOMATIC: usize = 0x0012;
const MAX_TOP_BAR_CSS_HEIGHT: f64 = 120.0;
const MAX_INTERACTIVE_RECTS: usize = 64;
const MAX_CSS_COORD: f64 = 16_384.0;
const WINDOW_THEME_FILE: &str = "window-theme.json";
const PERSONALIZE_REG_SUBKEY: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
const APPS_USE_LIGHT_THEME_VALUE: &str = "AppsUseLightTheme";

// Lock-free hot-path atomics for WM_NCHITTEST (125-1000Hz mouse moves) & WM_ERASEBKGND
static IS_DARK: AtomicBool = AtomicBool::new(false);
static CACHED_DPI: AtomicU32 = AtomicU32::new(96);
static CACHED_ZOOM_MILLIS: AtomicU32 = AtomicU32::new(1000);
static TOP_BAR_PX: AtomicI32 = AtomicI32::new(28);
static THEME_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

type ResumeCallback = Box<dyn Fn() + Send + Sync>;

fn system_resume_callback() -> &'static Mutex<Option<ResumeCallback>> {
    static CB: OnceLock<Mutex<Option<ResumeCallback>>> = OnceLock::new();
    CB.get_or_init(|| Mutex::new(None))
}

pub fn set_system_resume_callback<F>(cb: F)
where
    F: Fn() + Send + Sync + 'static,
{
    if let Ok(mut guard) = system_resume_callback().lock() {
        *guard = Some(Box::new(cb));
    }
}

fn dispatch_system_resume_callback() {
    if let Ok(guard) = system_resume_callback().lock() {
        if let Some(cb) = guard.as_ref() {
            cb();
        }
    }
}

fn is_power_resume_wparam(wparam: usize) -> bool {
    matches!(wparam, PBT_APMRESUMESUSPEND | PBT_APMRESUMEAUTOMATIC)
}

const fn win32_rgb(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF((r as u32) | ((g as u32) << 8) | ((b as u32) << 16))
}

// Osmanthus Slate light #f7f9fc -> RGB(247, 249, 252); Deep Slate Night dark #0e121b -> RGB(14, 18, 27)
pub const LIGHT_BG_RGB: (u8, u8, u8) = (247, 249, 252);
pub const DARK_BG_RGB: (u8, u8, u8) = (14, 18, 27);
const OSMAT_MINT_BG_COLORREF: COLORREF =
    win32_rgb(LIGHT_BG_RGB.0, LIGHT_BG_RGB.1, LIGHT_BG_RGB.2);
const OSMAT_FOREST_DARK_BG_COLORREF: COLORREF =
    win32_rgb(DARK_BG_RGB.0, DARK_BG_RGB.1, DARK_BG_RGB.2);

pub const fn initial_window_bg_rgba(dark: bool) -> (u8, u8, u8, u8) {
    let (r, g, b) = if dark { DARK_BG_RGB } else { LIGHT_BG_RGB };
    (r, g, b, 255)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PersistedWindowTheme {
    dark: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CssRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn bg_brushes() -> (usize, usize) {
    static BRUSHES: OnceLock<(usize, usize)> = OnceLock::new();
    *BRUSHES.get_or_init(|| unsafe {
        let light = CreateSolidBrush(OSMAT_MINT_BG_COLORREF);
        let dark = CreateSolidBrush(OSMAT_FOREST_DARK_BG_COLORREF);
        (light.0 as usize, dark.0 as usize)
    })
}

struct CaptionLayoutState {
    top_bar_css_height: f64,
    interactive_css_rects: Vec<CssRect>,
    scaled_dpi: u32,
    scaled_zoom_millis: u32,
    interactive_px_rects: Vec<RECT>,
}

fn sanitize_zoom_factor(raw: f64) -> f64 {
    if raw.is_finite() {
        raw.clamp(0.75, 1.35)
    } else {
        1.0
    }
}

fn zoom_factor_to_millis(factor: f64) -> u32 {
    (sanitize_zoom_factor(factor) * 1000.0).round().clamp(750.0, 1350.0) as u32
}

fn sanitize_top_bar_height(raw: f64) -> f64 {
    if raw.is_finite() {
        raw.clamp(0.0, MAX_TOP_BAR_CSS_HEIGHT)
    } else {
        0.0
    }
}

fn sanitize_interactive_rects(rects: Vec<CssRect>) -> Vec<CssRect> {
    rects
        .into_iter()
        .filter(|r| {
            r.x.is_finite()
                && r.y.is_finite()
                && r.width.is_finite()
                && r.height.is_finite()
                && r.width > 0.0
                && r.height > 0.0
        })
        .take(MAX_INTERACTIVE_RECTS)
        .map(|r| CssRect {
            x: r.x.clamp(-MAX_CSS_COORD, MAX_CSS_COORD),
            y: r.y.clamp(-MAX_CSS_COORD, MAX_CSS_COORD),
            width: r.width.clamp(0.0, MAX_CSS_COORD),
            height: r.height.clamp(0.0, MAX_CSS_COORD),
        })
        .collect()
}

fn recompute_physical_rects(state: &mut CaptionLayoutState, dpi: u32, zoom_millis: u32) {
    let eff_dpi = if dpi == 0 { 96 } else { dpi.clamp(48, 960) };
    let eff_zoom_millis = zoom_millis.clamp(750, 1350);
    let scale = ((eff_dpi as f64) / 96.0) * ((eff_zoom_millis as f64) / 1000.0);
    state.scaled_dpi = eff_dpi;
    state.scaled_zoom_millis = eff_zoom_millis;
    let bar_px = (state.top_bar_css_height * scale)
        .ceil()
        .clamp(0.0, 4_096.0) as i32;
    TOP_BAR_PX.store(bar_px, Ordering::Relaxed);
    state.interactive_px_rects.clear();
    state
        .interactive_px_rects
        .reserve(state.interactive_css_rects.len());
    for r in &state.interactive_css_rects {
        let left = (r.x * scale).floor().clamp(-32_768.0, 32_767.0) as i32;
        let top = (r.y * scale).floor().clamp(-32_768.0, 32_767.0) as i32;
        let right = ((r.x + r.width) * scale).ceil().clamp(-32_768.0, 32_767.0) as i32;
        let bottom = ((r.y + r.height) * scale).ceil().clamp(-32_768.0, 32_767.0) as i32;
        state.interactive_px_rects.push(RECT {
            left,
            top,
            right,
            bottom,
        });
    }
}

fn caption_state() -> &'static Mutex<CaptionLayoutState> {
    static STATE: OnceLock<Mutex<CaptionLayoutState>> = OnceLock::new();
    STATE.get_or_init(|| {
        let dpi = CACHED_DPI.load(Ordering::Relaxed);
        let zoom_millis = CACHED_ZOOM_MILLIS.load(Ordering::Relaxed);
        let mut st = CaptionLayoutState {
            top_bar_css_height: 28.0,
            interactive_css_rects: Vec::new(),
            scaled_dpi: dpi,
            scaled_zoom_millis: zoom_millis,
            interactive_px_rects: Vec::new(),
        };
        recompute_physical_rects(&mut st, dpi, zoom_millis);
        Mutex::new(st)
    })
}

pub fn set_caption_hit_rects(top_bar_css_height: f64, interactive_rects: Vec<CssRect>) {
    let dpi = CACHED_DPI.load(Ordering::Relaxed);
    let zoom_millis = CACHED_ZOOM_MILLIS.load(Ordering::Relaxed);
    let safe_height = sanitize_top_bar_height(top_bar_css_height);
    let safe_rects = sanitize_interactive_rects(interactive_rects);
    if let Ok(mut guard) = caption_state().lock() {
        guard.top_bar_css_height = safe_height;
        guard.interactive_css_rects = safe_rects;
        recompute_physical_rects(&mut guard, dpi, zoom_millis);
    }
}

pub fn clear_caption_hit_rects() {
    let dpi = CACHED_DPI.load(Ordering::Relaxed);
    let zoom_millis = CACHED_ZOOM_MILLIS.load(Ordering::Relaxed);
    if let Ok(mut guard) = caption_state().lock() {
        guard.top_bar_css_height = 28.0;
        guard.interactive_css_rects.clear();
        recompute_physical_rects(&mut guard, dpi, zoom_millis);
    }
}

pub fn scale_factor_to_dpi(scale_factor: f64) -> u32 {
    if scale_factor.is_finite() && scale_factor > 0.0 {
        (scale_factor * 96.0).round().clamp(48.0, 960.0) as u32
    } else {
        96
    }
}

pub fn sync_window_dpi(dpi: u32) -> u32 {
    let eff_dpi = if dpi == 0 { 96 } else { dpi.clamp(48, 960) };
    CACHED_DPI.store(eff_dpi, Ordering::Relaxed);
    let zoom_millis = CACHED_ZOOM_MILLIS.load(Ordering::Relaxed);
    if let Ok(mut guard) = caption_state().lock() {
        recompute_physical_rects(&mut guard, eff_dpi, zoom_millis);
    }
    eff_dpi
}

pub fn set_zoom_factor(factor: f64) -> f64 {
    let safe = sanitize_zoom_factor(factor);
    let millis = zoom_factor_to_millis(safe);
    CACHED_ZOOM_MILLIS.store(millis, Ordering::Relaxed);
    let dpi = CACHED_DPI.load(Ordering::Relaxed);
    if let Ok(mut guard) = caption_state().lock() {
        recompute_physical_rects(&mut guard, dpi, millis);
    }
    safe
}

pub fn get_zoom_factor() -> f64 {
    (CACHED_ZOOM_MILLIS.load(Ordering::Relaxed).clamp(750, 1350) as f64) / 1000.0
}

pub fn is_dark_theme_enabled() -> bool {
    IS_DARK.load(Ordering::Relaxed)
}

pub fn set_theme_preference_only(dark: bool) {
    IS_DARK.store(dark, Ordering::Relaxed);
}

fn load_persisted_window_theme_from(base_dir: &Path) -> Option<bool> {
    let raw = fs::read_to_string(base_dir.join(WINDOW_THEME_FILE)).ok()?;
    serde_json::from_str::<PersistedWindowTheme>(&raw)
        .ok()
        .map(|pref| pref.dark)
}

fn save_persisted_window_theme_to(base_dir: &Path, dark: bool) -> bool {
    if fs::create_dir_all(base_dir).is_err() {
        return false;
    }
    let Ok(json) = serde_json::to_string(&PersistedWindowTheme { dark }) else {
        return false;
    };
    let seq = THEME_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = base_dir.join(format!(
        "{WINDOW_THEME_FILE}.tmp.{}.{seq}",
        std::process::id()
    ));
    let target_path = base_dir.join(WINDOW_THEME_FILE);
    if fs::write(&tmp_path, format!("{json}\n")).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    if fs::rename(&tmp_path, &target_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    true
}

#[cfg(windows)]
fn read_windows_apps_dark_theme() -> Option<bool> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD,
        REG_VALUE_TYPE,
    };
    let subkey_w: Vec<u16> = PERSONALIZE_REG_SUBKEY
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let value_w: Vec<u16> = APPS_USE_LIGHT_THEME_VALUE
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut hkey = HKEY::default();
    let opened = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
    };
    if opened.is_err() {
        return None;
    }
    let mut reg_type = REG_VALUE_TYPE(0);
    let mut raw: u32 = 0;
    let mut len = size_of::<u32>() as u32;
    let ok = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR(value_w.as_ptr()),
            None,
            Some(&mut reg_type),
            Some((&mut raw as *mut u32).cast::<u8>()),
            Some(&mut len),
        )
    }
    .is_ok();
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    if ok && reg_type == REG_DWORD && len == size_of::<u32>() as u32 {
        Some(raw == 0)
    } else {
        None
    }
}

#[cfg(not(windows))]
fn read_windows_apps_dark_theme() -> Option<bool> {
    None
}

fn resolve_initial_dark_theme_with<F>(base_dir: &Path, system_dark_probe: F) -> bool
where
    F: FnOnce() -> Option<bool>,
{
    load_persisted_window_theme_from(base_dir)
        .or_else(system_dark_probe)
        .unwrap_or(false)
}

pub fn init_theme_preference_from(base_dir: &Path) -> bool {
    let dark = resolve_initial_dark_theme_with(base_dir, read_windows_apps_dark_theme);
    IS_DARK.store(dark, Ordering::Relaxed);
    dark
}

pub fn init_theme_preference() -> bool {
    static THEME_INIT: Once = Once::new();
    THEME_INIT.call_once(|| {
        let _ = init_theme_preference_from(&crate::host_runtime::osmat_local_data_dir());
    });
    is_dark_theme_enabled()
}

pub fn set_and_persist_theme_preference(dark: bool) -> bool {
    set_theme_preference_only(dark);
    save_persisted_window_theme_to(&crate::host_runtime::osmat_local_data_dir(), dark)
}

pub fn set_window_dark_theme(hwnd: HWND, dark: bool) -> bool {
    set_theme_preference_only(dark);
    if hwnd.0.is_null() {
        return false;
    }
    let flag: u32 = u32::from(dark);
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &flag as *const u32 as *const c_void,
            size_of::<u32>() as u32,
        )
        .is_ok()
    }
}

pub fn set_window_dark_theme_raw(hwnd_raw: usize, dark: bool) -> bool {
    set_window_dark_theme(HWND(hwnd_raw as *mut c_void), dark)
}

pub fn set_window_cloak(hwnd: HWND, cloaked: bool) -> bool {
    let flag: u32 = u32::from(cloaked);
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CLOAK,
            &flag as *const u32 as *const c_void,
            size_of::<u32>() as u32,
        )
        .is_ok()
    }
}

pub fn set_window_cloak_raw(hwnd_raw: usize, cloaked: bool) -> bool {
    set_window_cloak(HWND(hwnd_raw as *mut c_void), cloaked)
}

/// Grants Windows foreground activation permission to the authenticated running host PID,
/// falling back to `ASFW_ANY` only when a legacy host reply omits the PID.
pub fn allow_host_set_foreground(host_pid: Option<u32>) -> bool {
    let target_pid = host_pid.filter(|&pid| pid > 0).unwrap_or(ASFW_ANY);
    unsafe { AllowSetForegroundWindow(target_pid).is_ok() }
}

/// Uncloaks and guarantees `WS_VISIBLE` while preserving maximized (`IsZoomed`) state,
/// even if the launcher passed `STARTUPINFO.wShowWindow = SW_HIDE` (unlike `SW_SHOWDEFAULT`).
pub fn force_reveal_and_focus_hwnd(hwnd: HWND, activate_focus: bool) {
    let _ = set_window_cloak(hwnd, false);
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        } else if IsZoomed(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWMAXIMIZED);
        } else {
            let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
        }
        if activate_focus {
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

pub fn force_reveal_and_focus_hwnd_raw(hwnd_raw: usize, activate_focus: bool) {
    force_reveal_and_focus_hwnd(HWND(hwnd_raw as *mut c_void), activate_focus);
}

pub fn install_window_shell_hooks_raw(hwnd_raw: usize) -> bool {
    install_window_shell_hooks(HWND(hwnd_raw as *mut c_void))
}

pub fn install_window_shell_hooks(hwnd: HWND) -> bool {
    let is_dark = IS_DARK.load(Ordering::Relaxed);
    let _ = set_window_dark_theme(hwnd, is_dark);
    let corner_pref = DWMWCP_ROUND.0 as u32;
    unsafe {
        // Tao sets ICON_SMALL. Tauri embeds the shared app icon as resource 32512.
        if let Ok(icon) = GetModuleHandleW(None)
            .and_then(|module| LoadIconW(Some(module.into()), IDI_APPLICATION))
        {
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(icon.0 as isize)),
            );
        }
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner_pref as *const u32 as *const c_void,
            size_of::<u32>() as u32,
        );
    }
    let raw_dpi = unsafe { GetDpiForWindow(hwnd) };
    let dpi = if raw_dpi == 0 { 96 } else { raw_dpi };
    CACHED_DPI.store(dpi, Ordering::Relaxed);
    let zoom_millis = CACHED_ZOOM_MILLIS.load(Ordering::Relaxed);
    if let Ok(mut guard) = caption_state().lock() {
        recompute_physical_rects(&mut guard, dpi, zoom_millis);
    }
    let cloaked = set_window_cloak(hwnd, true);
    let subclassed = unsafe {
        SetWindowSubclass(hwnd, Some(osmat_subclass_proc), OSMAT_SUBCLASS_ID, 0).as_bool()
    };
    cloaked && subclassed
}

unsafe extern "system" fn osmat_subclass_proc(
    hwnd: HWND,
    umsg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uidsubclass: usize,
    _dwrefdata: usize,
) -> LRESULT {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        match umsg {
            WM_DPICHANGED => {
                let new_dpi = (wparam.0 & 0xffff) as u32;
                if new_dpi > 0 {
                    let _ = sync_window_dpi(new_dpi);
                }
            }
            WM_ERASEBKGND => {
                let mut rc = RECT::default();
                if unsafe { GetClientRect(hwnd, &mut rc).is_ok() } {
                    let hdc = HDC(wparam.0 as *mut c_void);
                    let (light_raw, dark_raw) = bg_brushes();
                    let raw = if IS_DARK.load(Ordering::Relaxed) {
                        dark_raw
                    } else {
                        light_raw
                    };
                    let brush = HBRUSH(raw as *mut c_void);
                    unsafe {
                        let _ = FillRect(hdc, &rc, brush);
                    }
                    return LRESULT(1);
                }
            }
            WM_NCHITTEST => {
                let base = unsafe { DefSubclassProc(hwnd, umsg, wparam, lparam) };
                if base.0 != HTCLIENT as isize {
                    return base;
                }
                let sx = (lparam.0 & 0xffff) as i16 as i32;
                let sy = ((lparam.0 >> 16) & 0xffff) as i16 as i32;
                let mut pt = POINT { x: sx, y: sy };
                if unsafe { ScreenToClient(hwnd, &mut pt).as_bool() } {
                    // Lock-free, syscall-free fast reject for >95% of mouse moves outside the top title bar.
                    let bar_px = TOP_BAR_PX.load(Ordering::Relaxed);
                    if pt.y >= 0 && pt.y < bar_px {
                        let cur_dpi = CACHED_DPI.load(Ordering::Relaxed);
                        let cur_zoom = CACHED_ZOOM_MILLIS.load(Ordering::Relaxed);
                        if let Ok(mut guard) = caption_state().lock() {
                            if guard.scaled_dpi != cur_dpi || guard.scaled_zoom_millis != cur_zoom {
                                recompute_physical_rects(&mut guard, cur_dpi, cur_zoom);
                            }
                            let on_interactive = guard.interactive_px_rects.iter().any(|r| {
                                pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom
                            });
                            if !on_interactive {
                                return LRESULT(HTCAPTION as isize);
                            }
                        }
                    }
                }
                return base;
            }
            WM_POWERBROADCAST => {
                if is_power_resume_wparam(wparam.0) && crate::power_wake::notify_system_resumed() {
                    dispatch_system_resume_callback();
                }
            }
            WM_NCDESTROY => {
                unsafe {
                    let _ = RemoveWindowSubclass(hwnd, Some(osmat_subclass_proc), uidsubclass);
                }
            }
            _ => {}
        }

        unsafe { DefSubclassProc(hwnd, umsg, wparam, lparam) }
    }))
    .unwrap_or(LRESULT(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caption_hit_rects_clamp_non_finite_heights_and_bound_rect_count() {
        assert_eq!(sanitize_top_bar_height(f64::NAN), 0.0);
        assert_eq!(sanitize_top_bar_height(f64::INFINITY), 0.0);
        assert_eq!(sanitize_top_bar_height(-25.0), 0.0);
        assert_eq!(sanitize_top_bar_height(9999.0), MAX_TOP_BAR_CSS_HEIGHT);
        assert_eq!(sanitize_top_bar_height(36.0), 36.0);

        let mut noisy: Vec<CssRect> = (0..200)
            .map(|i| CssRect {
                x: (i as f64) * 10.0,
                y: 4.0,
                width: 24.0,
                height: 20.0,
            })
            .collect();
        noisy.insert(
            0,
            CssRect {
                x: f64::NAN,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            },
        );
        noisy.insert(
            1,
            CssRect {
                x: 0.0,
                y: 0.0,
                width: -5.0,
                height: 10.0,
            },
        );
        let cleaned = sanitize_interactive_rects(noisy);
        assert_eq!(cleaned.len(), MAX_INTERACTIVE_RECTS);
    }

    #[test]
    fn physical_caption_rects_scale_by_both_dpi_and_webview_zoom() {
        let mut st = CaptionLayoutState {
            top_bar_css_height: 52.0,
            interactive_css_rects: vec![CssRect {
                x: 1000.0,
                y: 10.0,
                width: 100.0,
                height: 30.0,
            }],
            scaled_dpi: 96,
            scaled_zoom_millis: 1000,
            interactive_px_rects: Vec::new(),
        };
        // 150% OS DPI (144) * 110% WebView2 zoom (1100 millis) = 1.65x scale
        recompute_physical_rects(&mut st, 144, 1100);
        assert_eq!(st.scaled_dpi, 144);
        assert_eq!(st.scaled_zoom_millis, 1100);
        let r = st.interactive_px_rects[0];
        assert_eq!(r.left, 1650);
        assert_eq!(r.top, 16);
        assert!((1815..=1816).contains(&r.right));
        assert_eq!(r.bottom, 66);

        assert_eq!(sanitize_zoom_factor(f64::NAN), 1.0);
        assert_eq!(sanitize_zoom_factor(2.5), 1.35);
        assert_eq!(sanitize_zoom_factor(0.4), 0.75);
    }

    #[test]
    fn initial_window_bg_matches_win32_erase_brushes() {
        let (lr, lg, lb, la) = initial_window_bg_rgba(false);
        assert_eq!((lr, lg, lb, la), (247, 249, 252, 255));
        assert_eq!(win32_rgb(lr, lg, lb), OSMAT_MINT_BG_COLORREF);

        let (dr, dg, db, da) = initial_window_bg_rgba(true);
        assert_eq!((dr, dg, db, da), (14, 18, 27, 255));
        assert_eq!(win32_rgb(dr, dg, db), OSMAT_FOREST_DARK_BG_COLORREF);
    }

    #[test]
    fn theme_file_persists_round_trip_and_falls_back_on_missing_or_corrupted_file() {
        let dir = std::env::temp_dir().join(format!(
            "osmat-window-theme-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);

        // Missing file falls back to system probe, then false (light).
        assert_eq!(load_persisted_window_theme_from(&dir), None);
        assert!(resolve_initial_dark_theme_with(&dir, || Some(true)));
        assert!(!resolve_initial_dark_theme_with(&dir, || Some(false)));
        assert!(!resolve_initial_dark_theme_with(&dir, || None));

        // Round-trip save and reload overrides system probe.
        assert!(save_persisted_window_theme_to(&dir, true));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(true));
        assert!(resolve_initial_dark_theme_with(&dir, || Some(false)));

        assert!(save_persisted_window_theme_to(&dir, false));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(false));
        assert!(!resolve_initial_dark_theme_with(&dir, || Some(true)));

        // Corrupted JSON falls back cleanly to system probe, then false.
        fs::write(dir.join(WINDOW_THEME_FILE), b"{not-valid-json").expect("write corrupted theme");
        assert_eq!(load_persisted_window_theme_from(&dir), None);
        assert!(resolve_initial_dark_theme_with(&dir, || Some(true)));
        assert!(!resolve_initial_dark_theme_with(&dir, || None));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scale_factor_to_dpi_and_sync_window_dpi_rescale_cached_rects() {
        assert_eq!(scale_factor_to_dpi(1.0), 96);
        assert_eq!(scale_factor_to_dpi(1.25), 120);
        assert_eq!(scale_factor_to_dpi(1.5), 144);
        assert_eq!(scale_factor_to_dpi(2.0), 192);
        assert_eq!(scale_factor_to_dpi(f64::NAN), 96);
        assert_eq!(scale_factor_to_dpi(-1.0), 96);
        assert_eq!(scale_factor_to_dpi(0.0), 96);
        assert_eq!(scale_factor_to_dpi(20.0), 960);

        set_zoom_factor(1.0);
        set_caption_hit_rects(
            52.0,
            vec![CssRect {
                x: 100.0,
                y: 8.0,
                width: 40.0,
                height: 32.0,
            }],
        );
        assert_eq!(sync_window_dpi(144), 144);
        assert_eq!(CACHED_DPI.load(Ordering::Relaxed), 144);
        assert_eq!(TOP_BAR_PX.load(Ordering::Relaxed), 78);
        let guard = caption_state().lock().unwrap();
        assert_eq!(guard.scaled_dpi, 144);
        assert_eq!(guard.interactive_px_rects[0].left, 150);
        assert_eq!(guard.interactive_px_rects[0].right, 210);
        drop(guard);

        assert_eq!(sync_window_dpi(0), 96);
        assert_eq!(TOP_BAR_PX.load(Ordering::Relaxed), 52);
    }

    #[test]
    fn power_broadcast_filter_matches_only_resume_events() {
        assert!(is_power_resume_wparam(PBT_APMRESUMESUSPEND));
        assert!(is_power_resume_wparam(PBT_APMRESUMEAUTOMATIC));
        assert!(!is_power_resume_wparam(0x0004)); // PBT_APMSUSPEND
        assert!(!is_power_resume_wparam(0x000A)); // PBT_APMPOWERSTATUSCHANGE
    }
}
