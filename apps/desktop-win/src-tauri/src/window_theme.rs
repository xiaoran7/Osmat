// Author: Tanner
// Osmat — Mode-Aware Window Theme Persistence, Lock-Free State & Windows Registry Resolution

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::webview::Color;
use tauri::{AppHandle, Manager};

const WINDOW_THEME_FILE: &str = "window-theme.json";
#[cfg(windows)]
const PERSONALIZE_REG_SUBKEY: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
#[cfg(windows)]
const APPS_USE_LIGHT_THEME_VALUE: &str = "AppsUseLightTheme";

// Osmanthus Slate light #f7f9fc -> RGB(247, 249, 252); Deep Slate Night dark #0e121b -> RGB(14, 18, 27)
pub const LIGHT_BG_RGB: (u8, u8, u8) = (247, 249, 252);
pub const DARK_BG_RGB: (u8, u8, u8) = (14, 18, 27);

// Lock-free hot-path atomic read by WM_ERASEBKGND & window creation.
static IS_DARK: AtomicBool = AtomicBool::new(false);
static THEME_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, Default)]
struct ThemeSyncState {
    latest: Option<PersistedWindowTheme>,
    gen: u64,
}

fn theme_sync_state() -> &'static Mutex<ThemeSyncState> {
    static STATE: OnceLock<Mutex<ThemeSyncState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(ThemeSyncState::default()))
}

fn persist_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub const fn initial_window_bg_rgba(dark: bool) -> (u8, u8, u8, u8) {
    let (r, g, b) = if dark { DARK_BG_RGB } else { LIGHT_BG_RGB };
    (r, g, b, 255)
}

pub fn initial_window_bg_color() -> Color {
    let (r, g, b, a) = initial_window_bg_rgba(is_dark_theme_enabled());
    Color(r, g, b, a)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WindowThemeMode {
    Light,
    Dark,
    System,
}

impl WindowThemeMode {
    pub const fn from_dark(dark: bool) -> Self {
        if dark {
            Self::Dark
        } else {
            Self::Light
        }
    }

    pub fn parse_optional(raw: Option<&str>, dark: bool) -> Self {
        match raw.map(str::trim) {
            Some(s) if s.eq_ignore_ascii_case("light") => Self::Light,
            Some(s) if s.eq_ignore_ascii_case("dark") => Self::Dark,
            Some(s) if s.eq_ignore_ascii_case("system") => Self::System,
            _ => Self::from_dark(dark),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedWindowTheme {
    pub mode: WindowThemeMode,
    pub dark: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPersistedWindowTheme {
    #[serde(default)]
    mode: Option<WindowThemeMode>,
    dark: bool,
}

impl<'de> Deserialize<'de> for PersistedWindowTheme {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = RawPersistedWindowTheme::deserialize(deserializer)?;
        let mode = raw
            .mode
            .unwrap_or_else(|| WindowThemeMode::from_dark(raw.dark));
        let dark = match mode {
            WindowThemeMode::Light => false,
            WindowThemeMode::Dark => true,
            WindowThemeMode::System => raw.dark,
        };
        Ok(Self { mode, dark })
    }
}

pub fn is_dark_theme_enabled() -> bool {
    IS_DARK.load(Ordering::Relaxed)
}

pub fn set_theme_preference_only(dark: bool) {
    IS_DARK.store(dark, Ordering::Relaxed);
}

/// Updates in-memory theme state atomically under `theme_sync_state()` and always returns
/// `(resolved_dark, current_gen, pending_persist)`, where `pending_persist` is `Some` only
/// when `(mode, dark)` changed.
pub fn record_theme_preference(
    dark: bool,
    mode: Option<&str>,
) -> (bool, u64, Option<PersistedWindowTheme>) {
    let resolved_mode = WindowThemeMode::parse_optional(mode, dark);
    let resolved_dark = match resolved_mode {
        WindowThemeMode::Light => false,
        WindowThemeMode::Dark => true,
        WindowThemeMode::System => dark,
    };
    let next = PersistedWindowTheme {
        mode: resolved_mode,
        dark: resolved_dark,
    };
    let mut state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
    IS_DARK.store(resolved_dark, Ordering::Relaxed);
    if state.latest == Some(next) {
        return (resolved_dark, state.gen, None);
    }
    state.latest = Some(next);
    state.gen = state.gen.saturating_add(1);
    (resolved_dark, state.gen, Some(next))
}

/// Runs `apply` only if `gen` still matches the latest recorded theme generation.
/// Returns `true` when `apply` ran and `false` when skipped as stale.
pub fn run_if_latest_theme_gen<F>(gen: u64, apply: F) -> bool
where
    F: FnOnce(),
{
    let current_gen = theme_sync_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .gen;
    if current_gen != gen {
        return false;
    }
    apply();
    true
}

pub fn load_persisted_window_theme_from(base_dir: &Path) -> Option<PersistedWindowTheme> {
    let raw = fs::read_to_string(base_dir.join(WINDOW_THEME_FILE)).ok()?;
    serde_json::from_str::<PersistedWindowTheme>(&raw).ok()
}

pub fn save_persisted_window_theme_to(base_dir: &Path, theme: PersistedWindowTheme) -> bool {
    if fs::create_dir_all(base_dir).is_err() {
        return false;
    }
    let Ok(json) = serde_json::to_string(&theme) else {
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

/// Persists `theme` on a blocking worker thread only if `gen` is still the latest state.
pub fn persist_window_theme_to_if_latest(
    base_dir: &Path,
    gen: u64,
    theme: PersistedWindowTheme,
) -> bool {
    let _io_guard = persist_lock().lock().unwrap_or_else(|e| e.into_inner());
    {
        let state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
        if state.gen != gen {
            return false;
        }
    }
    let ok = save_persisted_window_theme_to(base_dir, theme);
    if !ok {
        let mut state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
        if state.gen == gen {
            state.latest = None;
        }
    }
    ok
}

pub fn persist_window_theme_if_latest(gen: u64, theme: PersistedWindowTheme) -> bool {
    persist_window_theme_to_if_latest(&crate::host_runtime::osmat_local_data_dir(), gen, theme)
}

#[cfg(windows)]
fn read_windows_apps_dark_theme() -> Option<bool> {
    use std::mem::size_of;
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

fn resolve_dark_from_persisted<F>(
    persisted: Option<PersistedWindowTheme>,
    system_dark_probe: F,
) -> bool
where
    F: FnOnce() -> Option<bool>,
{
    match persisted {
        Some(PersistedWindowTheme {
            mode: WindowThemeMode::Light,
            ..
        }) => false,
        Some(PersistedWindowTheme {
            mode: WindowThemeMode::Dark,
            ..
        }) => true,
        Some(PersistedWindowTheme {
            mode: WindowThemeMode::System,
            dark: fallback_dark,
        }) => system_dark_probe().unwrap_or(fallback_dark),
        None => system_dark_probe().unwrap_or(false),
    }
}

pub fn resolve_initial_dark_theme_with<F>(base_dir: &Path, system_dark_probe: F) -> bool
where
    F: FnOnce() -> Option<bool>,
{
    resolve_dark_from_persisted(
        load_persisted_window_theme_from(base_dir),
        system_dark_probe,
    )
}

pub fn init_theme_preference_from_with<F>(base_dir: &Path, system_dark_probe: F) -> bool
where
    F: FnOnce() -> Option<bool>,
{
    let snapshot = {
        let state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
        (state.gen, state.latest)
    };
    if snapshot.0 > 0 {
        // Runtime theme state already exists (an async disk write may still be queued).
        // Never overwrite in-memory state from a potentially stale disk file; only re-probe
        // the OS registry when the authoritative in-memory mode is `System`.
        if let Some(PersistedWindowTheme {
            mode: WindowThemeMode::System,
            dark: fallback_dark,
        }) = snapshot.1
        {
            let probed = system_dark_probe().unwrap_or(fallback_dark);
            let state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
            if state.gen == snapshot.0 {
                IS_DARK.store(probed, Ordering::Relaxed);
                return probed;
            }
        }
        return IS_DARK.load(Ordering::Relaxed);
    }

    let persisted = load_persisted_window_theme_from(base_dir);
    let dark = resolve_dark_from_persisted(persisted, system_dark_probe);
    let mut state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
    if state.gen == 0 {
        IS_DARK.store(dark, Ordering::Relaxed);
        state.latest = persisted;
        return dark;
    }
    IS_DARK.load(Ordering::Relaxed)
}

pub fn init_theme_preference_from(base_dir: &Path) -> bool {
    init_theme_preference_from_with(base_dir, read_windows_apps_dark_theme)
}

pub fn init_theme_preference() -> bool {
    init_theme_preference_from(&crate::host_runtime::osmat_local_data_dir())
}

#[tauri::command]
pub async fn osmat_set_window_theme(app: AppHandle, dark: bool, mode: Option<String>) -> bool {
    let (resolved_dark, gen, pending_persist) = record_theme_preference(dark, mode.as_deref());
    let window_ok = if app.get_webview_window("main").is_some() {
        let (r, g, b, a) = initial_window_bg_rgba(resolved_dark);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            run_if_latest_theme_gen(gen, || {
                if let Some(live_win) = handle.get_webview_window("main") {
                    if let Ok(hwnd) = live_win.hwnd() {
                        let _ = crate::win32_shell::set_window_dark_theme_raw(
                            hwnd.0 as usize,
                            resolved_dark,
                        );
                    }
                    let _ = live_win.set_background_color(Some(Color(r, g, b, a)));
                }
            });
        })
        .is_ok()
    } else {
        false
    };
    let persist_ok = if let Some(persisted) = pending_persist {
        tauri::async_runtime::spawn_blocking(move || persist_window_theme_if_latest(gen, persisted))
            .await
            .unwrap_or(false)
    } else {
        true
    };
    window_ok && persist_ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn unique_test_dir(tag: &str) -> std::path::PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "osmat-window-theme-{tag}-{}-{n}",
            std::process::id()
        ))
    }

    #[test]
    fn initial_bg_color_matches_win32_shell_theme_palette() {
        let (lr, lg, lb, la) = initial_window_bg_rgba(false);
        let light = Color(lr, lg, lb, la);
        assert_eq!((light.0, light.1, light.2, light.3), (247, 249, 252, 255));
        let (dr, dg, db, da) = initial_window_bg_rgba(true);
        let dark = Color(dr, dg, db, da);
        assert_eq!((dark.0, dark.1, dark.2, dark.3), (14, 18, 27, 255));
    }

    #[test]
    fn theme_file_round_trips_light_dark_and_system_modes() {
        let dir = unique_test_dir("roundtrip");
        let _ = fs::remove_dir_all(&dir);

        let light = PersistedWindowTheme {
            mode: WindowThemeMode::Light,
            dark: false,
        };
        assert!(save_persisted_window_theme_to(&dir, light));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(light));
        assert!(!resolve_initial_dark_theme_with(&dir, || Some(true)));

        let dark = PersistedWindowTheme {
            mode: WindowThemeMode::Dark,
            dark: true,
        };
        assert!(save_persisted_window_theme_to(&dir, dark));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(dark));
        assert!(resolve_initial_dark_theme_with(&dir, || Some(false)));

        let system = PersistedWindowTheme {
            mode: WindowThemeMode::System,
            dark: true,
        };
        assert!(save_persisted_window_theme_to(&dir, system));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(system));
        // System mode defers to live OS probe and falls back to stored dark only when probe returns None.
        assert!(!resolve_initial_dark_theme_with(&dir, || Some(false)));
        assert!(resolve_initial_dark_theme_with(&dir, || Some(true)));
        assert!(resolve_initial_dark_theme_with(&dir, || None));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_dark_only_files_load_cleanly_as_explicit_modes() {
        let dir = unique_test_dir("legacy");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");

        fs::write(dir.join(WINDOW_THEME_FILE), r#"{"dark":true}"#).expect("write legacy dark");
        assert_eq!(
            load_persisted_window_theme_from(&dir),
            Some(PersistedWindowTheme {
                mode: WindowThemeMode::Dark,
                dark: true,
            })
        );
        assert!(resolve_initial_dark_theme_with(&dir, || Some(false)));

        fs::write(dir.join(WINDOW_THEME_FILE), r#"{"dark":false}"#).expect("write legacy light");
        assert_eq!(
            load_persisted_window_theme_from(&dir),
            Some(PersistedWindowTheme {
                mode: WindowThemeMode::Light,
                dark: false,
            })
        );
        assert!(!resolve_initial_dark_theme_with(&dir, || Some(true)));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_or_corrupted_file_falls_back_to_system_probe_then_light() {
        let dir = unique_test_dir("corrupt");
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(load_persisted_window_theme_from(&dir), None);
        assert!(resolve_initial_dark_theme_with(&dir, || Some(true)));
        assert!(!resolve_initial_dark_theme_with(&dir, || Some(false)));
        assert!(!resolve_initial_dark_theme_with(&dir, || None));

        fs::create_dir_all(&dir).expect("create test dir");
        fs::write(dir.join(WINDOW_THEME_FILE), b"{not-valid-json").expect("write corrupted theme");
        assert_eq!(load_persisted_window_theme_from(&dir), None);
        assert!(resolve_initial_dark_theme_with(&dir, || Some(true)));
        assert!(!resolve_initial_dark_theme_with(&dir, || None));

        let _ = fs::remove_dir_all(&dir);
    }

    fn test_state_lock() -> std::sync::MutexGuard<'static, ()> {
        static TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        let guard = TEST_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut state = theme_sync_state().lock().unwrap_or_else(|e| e.into_inner());
        *state = ThemeSyncState::default();
        IS_DARK.store(false, Ordering::Relaxed);
        guard
    }

    #[test]
    fn repeated_init_reprobes_system_theme_and_skips_redundant_writes() {
        let _serial = test_state_lock();
        let dir = unique_test_dir("reprobe");
        let _ = fs::remove_dir_all(&dir);

        let system_dark = PersistedWindowTheme {
            mode: WindowThemeMode::System,
            dark: true,
        };
        assert!(save_persisted_window_theme_to(&dir, system_dark));

        // First init sees OS dark = true.
        assert!(init_theme_preference_from_with(&dir, || Some(true)));
        assert!(is_dark_theme_enabled());

        // Redundant sync with identical (system, true) skips persistence but returns active gen.
        let (resolved_dark, dup_gen, pending) = record_theme_preference(true, Some("system"));
        assert!(resolved_dark);
        assert_eq!(dup_gen, 0);
        assert!(pending.is_none());

        // OS switches to light before tray reopen; repeated init re-probes and updates IS_DARK.
        assert!(!init_theme_preference_from_with(&dir, || Some(false)));
        assert!(!is_dark_theme_enabled());

        // Syncing the new (system, false) schedules a write because state still holds (system, true).
        let (resolved_dark, gen, pending) = record_theme_preference(false, Some("system"));
        assert!(!resolved_dark);
        let next_theme = pending.expect("should schedule write for updated system dark");
        assert_eq!(
            next_theme,
            PersistedWindowTheme {
                mode: WindowThemeMode::System,
                dark: false,
            }
        );
        assert!(persist_window_theme_to_if_latest(&dir, gen, next_theme));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(next_theme));

        // Even after gen > 0, system mode still re-probes OS theme on tray reopen without clobbering state.
        assert!(init_theme_preference_from_with(&dir, || Some(true)));
        assert!(is_dark_theme_enabled());

        // Optional mode defaults to explicit light/dark for legacy callers.
        let (resolved_dark, _gen, pending) = record_theme_preference(true, None);
        assert!(resolved_dark);
        let explicit_dark = pending.expect("legacy caller should persist explicit dark");
        assert_eq!(
            explicit_dark,
            PersistedWindowTheme {
                mode: WindowThemeMode::Dark,
                dark: true,
            }
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeated_init_does_not_clobber_pending_in_memory_theme_with_stale_disk() {
        let _serial = test_state_lock();
        let dir = unique_test_dir("pending-init");
        let _ = fs::remove_dir_all(&dir);

        let disk_light = PersistedWindowTheme {
            mode: WindowThemeMode::Light,
            dark: false,
        };
        assert!(save_persisted_window_theme_to(&dir, disk_light));
        assert!(!init_theme_preference_from_with(&dir, || Some(false)));

        // Runtime switches to dark, but async persistence has not flushed to disk yet.
        let (resolved_dark, gen, pending) = record_theme_preference(true, Some("dark"));
        assert!(resolved_dark);
        let pending_dark = pending.expect("should schedule dark write");

        // Re-running init while disk still has Light must preserve in-memory Dark.
        assert!(init_theme_preference_from_with(&dir, || Some(false)));
        assert!(is_dark_theme_enabled());

        // Redundant sync with Dark still skips write because in-memory state was not clobbered.
        let (_, dup_gen, dup) = record_theme_preference(true, Some("dark"));
        assert_eq!(dup_gen, gen);
        assert!(dup.is_none());

        // Pending write now flushes cleanly.
        assert!(persist_window_theme_to_if_latest(&dir, gen, pending_dark));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(pending_dark));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_gen_cannot_overwrite_newer_theme_and_failed_write_does_not_clear_newer_same_value() {
        let _serial = test_state_lock();
        let dir = unique_test_dir("gen-order");
        let _ = fs::remove_dir_all(&dir);

        let (_, gen1, pending1) = record_theme_preference(true, Some("dark"));
        let dark1 = pending1.expect("first dark");
        let (_, gen2, pending2) = record_theme_preference(false, Some("light"));
        let light2 = pending2.expect("second light");
        assert!(gen2 > gen1);

        // Stale gen1 must not write over newer gen2.
        assert!(!persist_window_theme_to_if_latest(&dir, gen1, dark1));
        assert_eq!(load_persisted_window_theme_from(&dir), None);

        // Latest gen2 writes cleanly.
        assert!(persist_window_theme_to_if_latest(&dir, gen2, light2));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(light2));

        // Transition back to Dark (gen3) with same value as gen1; a failed write for stale gen1
        // or a write to a non-directory path for gen3 only clears state when gen matches.
        let (_, gen3, pending3) = record_theme_preference(true, Some("dark"));
        let dark3 = pending3.expect("third dark");
        assert!(gen3 > gen2);

        // Failing write on current gen3 (blocking path is a regular file) resets latest so retry works.
        fs::create_dir_all(&dir).expect("create test dir");
        let blocking_file = dir.join("not-a-dir");
        fs::write(&blocking_file, b"file").expect("create blocking file");
        assert!(!persist_window_theme_to_if_latest(
            &blocking_file,
            gen3,
            dark3
        ));
        let (_, gen4, retry) = record_theme_preference(true, Some("dark"));
        let dark4 = retry.expect("failed latest write should allow retry");
        assert!(gen4 > gen3);
        assert!(persist_window_theme_to_if_latest(&dir, gen4, dark4));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(dark4));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_theme_gen_skips_ui_callback_while_latest_gen_executes() {
        let _serial = test_state_lock();

        let (dark1, gen1, pending1) = record_theme_preference(true, Some("dark"));
        assert!(dark1);
        assert!(pending1.is_some());

        let (dark2, gen2, pending2) = record_theme_preference(false, Some("light"));
        assert!(!dark2);
        assert!(pending2.is_some());
        assert!(gen2 > gen1);

        // Out-of-order stale gen1 UI callback must be skipped and must not revert IS_DARK.
        let mut applied: Vec<bool> = Vec::new();
        let ran_stale_before = run_if_latest_theme_gen(gen1, || {
            set_theme_preference_only(dark1);
            applied.push(dark1);
        });
        assert!(!ran_stale_before);
        assert!(applied.is_empty());
        assert!(!is_dark_theme_enabled());

        // Latest gen2 UI callback runs normally.
        let ran_latest = run_if_latest_theme_gen(gen2, || {
            set_theme_preference_only(dark2);
            applied.push(dark2);
        });
        assert!(ran_latest);
        assert_eq!(applied, vec![false]);
        assert!(!is_dark_theme_enabled());

        // Even if stale gen1 arrives after gen2 finished, it still skips without reverting state.
        let ran_stale_after = run_if_latest_theme_gen(gen1, || {
            set_theme_preference_only(dark1);
            applied.push(dark1);
        });
        assert!(!ran_stale_after);
        assert_eq!(applied, vec![false]);
        assert!(!is_dark_theme_enabled());
    }

    #[test]
    fn unchanged_preference_returns_active_gen_for_ui_sync_without_disk_write() {
        let _serial = test_state_lock();
        let dir = unique_test_dir("unchanged-gen");
        let _ = fs::remove_dir_all(&dir);

        let disk_light = PersistedWindowTheme {
            mode: WindowThemeMode::Light,
            dark: false,
        };
        assert!(save_persisted_window_theme_to(&dir, disk_light));
        assert!(!init_theme_preference_from_with(&dir, || Some(false)));

        // Unchanged initial sync keeps gen == 0, skips disk write, and still permits UI sync.
        let (resolved_dark, init_gen, pending) = record_theme_preference(false, Some("light"));
        assert!(!resolved_dark);
        assert_eq!(init_gen, 0);
        assert!(pending.is_none());
        let mut ui_runs = 0usize;
        assert!(run_if_latest_theme_gen(init_gen, || ui_runs += 1));
        assert_eq!(ui_runs, 1);

        // Advance to Dark (gen1), then repeat Dark: returns active gen1 with no pending write.
        let (_, gen1, pending1) = record_theme_preference(true, Some("dark"));
        assert!(pending1.is_some());
        assert!(gen1 > init_gen);

        // Earlier init_gen is now stale.
        assert!(!run_if_latest_theme_gen(init_gen, || ui_runs += 1));
        assert_eq!(ui_runs, 1);

        // Repeated Dark returns active gen1 without scheduling disk persistence, and UI sync runs.
        let (dup_dark, dup_gen, dup_pending) = record_theme_preference(true, Some("dark"));
        assert!(dup_dark);
        assert_eq!(dup_gen, gen1);
        assert!(dup_pending.is_none());
        assert!(run_if_latest_theme_gen(dup_gen, || ui_runs += 1));
        assert_eq!(ui_runs, 2);

        let _ = fs::remove_dir_all(&dir);
    }
}
