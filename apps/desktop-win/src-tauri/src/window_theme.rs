// Author: Tanner
// Osmat — Mode-Aware Window Theme Persistence, Lock-Free State & Windows Registry Resolution

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};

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
// Encodes last recorded/persisted (mode, dark); 0 means none persisted yet.
static PERSISTED_THEME_STATE: AtomicU8 = AtomicU8::new(0);
static THEME_PERSIST_GEN: AtomicU64 = AtomicU64::new(0);
static THEME_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

fn persist_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub const fn initial_window_bg_rgba(dark: bool) -> (u8, u8, u8, u8) {
    let (r, g, b) = if dark { DARK_BG_RGB } else { LIGHT_BG_RGB };
    (r, g, b, 255)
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

    const fn to_u8(self) -> u8 {
        match self {
            Self::Light => 1,
            Self::Dark => 2,
            Self::System => 3,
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

const fn encode_persisted_state(mode: WindowThemeMode, dark: bool) -> u8 {
    (mode.to_u8() << 1) | (dark as u8)
}

pub fn is_dark_theme_enabled() -> bool {
    IS_DARK.load(Ordering::Relaxed)
}

pub fn set_theme_preference_only(dark: bool) {
    IS_DARK.store(dark, Ordering::Relaxed);
}

/// Updates lock-free in-memory theme state and returns `(resolved_dark, Some((gen, persisted)))`
/// only when the `(mode, dark)` pair changed relative to the last recorded/persisted state.
pub fn record_theme_preference(
    dark: bool,
    mode: Option<&str>,
) -> (bool, Option<(u64, PersistedWindowTheme)>) {
    let resolved_mode = WindowThemeMode::parse_optional(mode, dark);
    let resolved_dark = match resolved_mode {
        WindowThemeMode::Light => false,
        WindowThemeMode::Dark => true,
        WindowThemeMode::System => dark,
    };
    IS_DARK.store(resolved_dark, Ordering::Relaxed);
    let encoded = encode_persisted_state(resolved_mode, resolved_dark);
    let prev = PERSISTED_THEME_STATE.swap(encoded, Ordering::AcqRel);
    if prev == encoded {
        return (resolved_dark, None);
    }
    let gen = THEME_PERSIST_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    (
        resolved_dark,
        Some((
            gen,
            PersistedWindowTheme {
                mode: resolved_mode,
                dark: resolved_dark,
            },
        )),
    )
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
    let _guard = persist_lock().lock().unwrap_or_else(|e| e.into_inner());
    if THEME_PERSIST_GEN.load(Ordering::Acquire) != gen {
        return false;
    }
    let ok = save_persisted_window_theme_to(base_dir, theme);
    if !ok {
        let encoded = encode_persisted_state(theme.mode, theme.dark);
        let _ =
            PERSISTED_THEME_STATE.compare_exchange(encoded, 0, Ordering::AcqRel, Ordering::Relaxed);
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

pub fn resolve_initial_dark_theme_with<F>(base_dir: &Path, system_dark_probe: F) -> bool
where
    F: FnOnce() -> Option<bool>,
{
    match load_persisted_window_theme_from(base_dir) {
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

pub fn init_theme_preference_from_with<F>(base_dir: &Path, system_dark_probe: F) -> bool
where
    F: FnOnce() -> Option<bool>,
{
    let persisted = load_persisted_window_theme_from(base_dir);
    let dark = match persisted {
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
    };
    IS_DARK.store(dark, Ordering::Relaxed);
    if let Some(pref) = persisted {
        PERSISTED_THEME_STATE.store(
            encode_persisted_state(pref.mode, pref.dark),
            Ordering::Release,
        );
    } else {
        PERSISTED_THEME_STATE.store(0, Ordering::Release);
    }
    dark
}

pub fn init_theme_preference_from(base_dir: &Path) -> bool {
    init_theme_preference_from_with(base_dir, read_windows_apps_dark_theme)
}

pub fn init_theme_preference() -> bool {
    init_theme_preference_from(&crate::host_runtime::osmat_local_data_dir())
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

    #[test]
    fn repeated_init_reprobes_system_theme_and_skips_redundant_writes() {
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

        // Redundant sync with identical (system, true) skips persistence.
        let (resolved_dark, pending) = record_theme_preference(true, Some("system"));
        assert!(resolved_dark);
        assert!(pending.is_none());

        // OS switches to light before tray reopen; repeated init re-probes and updates IS_DARK.
        assert!(!init_theme_preference_from_with(&dir, || Some(false)));
        assert!(!is_dark_theme_enabled());

        // Syncing the new (system, false) schedules a write because disk still holds (system, true).
        let (resolved_dark, pending) = record_theme_preference(false, Some("system"));
        assert!(!resolved_dark);
        let (gen, next_theme) = pending.expect("should schedule write for updated system dark");
        assert_eq!(
            next_theme,
            PersistedWindowTheme {
                mode: WindowThemeMode::System,
                dark: false,
            }
        );
        assert!(persist_window_theme_to_if_latest(&dir, gen, next_theme));
        assert_eq!(load_persisted_window_theme_from(&dir), Some(next_theme));

        // Optional mode defaults to explicit light/dark for legacy callers.
        let (resolved_dark, pending) = record_theme_preference(true, None);
        assert!(resolved_dark);
        let (_, explicit_dark) = pending.expect("legacy caller should persist explicit dark");
        assert_eq!(
            explicit_dark,
            PersistedWindowTheme {
                mode: WindowThemeMode::Dark,
                dark: true,
            }
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
