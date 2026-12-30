// Author: Tanner
// Osmat — Native Win32 Global Summon Hotkey (HWND_MESSAGE Background Thread + Atomic Config Persistence)

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::AppHandle;

pub const GLOBAL_HOTKEY_FILENAME: &str = "global-hotkey.json";
pub const DEFAULT_GLOBAL_HOTKEY_ACCELERATOR: &str = "Alt+Space";

pub const MOD_ALT_BIT: u32 = 0x0001;
pub const MOD_CONTROL_BIT: u32 = 0x0002;
pub const MOD_SHIFT_BIT: u32 = 0x0004;
pub const MOD_WIN_BIT: u32 = 0x0008;
pub const MOD_NOREPEAT_BIT: u32 = 0x4000;

static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyConfig {
    pub enabled: bool,
    pub accelerator: String,
}

impl Default for GlobalHotkeyConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_GLOBAL_HOTKEY_ACCELERATOR.to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyStatus {
    pub enabled: bool,
    pub accelerator: String,
    pub registered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyUpdateResult {
    pub ok: bool,
    pub enabled: bool,
    pub accelerator: String,
    pub registered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAccelerator {
    pub modifiers: u32,
    pub vk: u32,
    pub canonical: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcceleratorParseError {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MainWindowSnapshot {
    pub exists: bool,
    pub visible: bool,
    pub minimized: bool,
    pub focused: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyToggleAction {
    WakeAndFocus,
    ReleaseToTray,
    MinimizeWindow,
}

pub fn decide_hotkey_toggle_action(
    snapshot: MainWindowSnapshot,
    close_to_tray_enabled: bool,
) -> HotkeyToggleAction {
    if snapshot.exists && snapshot.visible && !snapshot.minimized && snapshot.focused {
        if close_to_tray_enabled {
            HotkeyToggleAction::ReleaseToTray
        } else {
            HotkeyToggleAction::MinimizeWindow
        }
    } else {
        HotkeyToggleAction::WakeAndFocus
    }
}

fn parse_virtual_key(raw: &str) -> Option<(u32, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() == 1 {
        let ch = trimmed.chars().next()?;
        if ch.is_ascii_alphabetic() {
            let upper = ch.to_ascii_uppercase();
            return Some((upper as u32, upper.to_string()));
        }
        if ch.is_ascii_digit() {
            return Some((ch as u32, ch.to_string()));
        }
        return match ch {
            '`' => Some((0xC0, "`".to_string())),
            '-' => Some((0xBD, "-".to_string())),
            '=' => Some((0xBB, "=".to_string())),
            '[' => Some((0xDB, "[".to_string())),
            ']' => Some((0xDD, "]".to_string())),
            '\\' => Some((0xDC, "\\".to_string())),
            ';' => Some((0xBA, ";".to_string())),
            '\'' => Some((0xDE, "'".to_string())),
            ',' => Some((0xBC, ",".to_string())),
            '.' => Some((0xBE, ".".to_string())),
            '/' => Some((0xBF, "/".to_string())),
            _ => None,
        };
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix('f') {
        if let Ok(num) = rest.parse::<u32>() {
            if (1..=24).contains(&num) {
                return Some((0x6F + num, format!("F{num}")));
            }
        }
    }

    match lower.as_str() {
        "space" => Some((0x20, "Space".to_string())),
        "tab" => Some((0x09, "Tab".to_string())),
        "enter" | "return" => Some((0x0D, "Enter".to_string())),
        "backspace" => Some((0x08, "Backspace".to_string())),
        "delete" | "del" => Some((0x2E, "Delete".to_string())),
        "insert" | "ins" => Some((0x2D, "Insert".to_string())),
        "home" => Some((0x24, "Home".to_string())),
        "end" => Some((0x23, "End".to_string())),
        "pageup" | "pgup" => Some((0x21, "PageUp".to_string())),
        "pagedown" | "pgdn" => Some((0x22, "PageDown".to_string())),
        "up" | "arrowup" => Some((0x26, "Up".to_string())),
        "down" | "arrowdown" => Some((0x28, "Down".to_string())),
        "left" | "arrowleft" => Some((0x25, "Left".to_string())),
        "right" | "arrowright" => Some((0x27, "Right".to_string())),
        "backquote" => Some((0xC0, "`".to_string())),
        "minus" => Some((0xBD, "-".to_string())),
        "equal" => Some((0xBB, "=".to_string())),
        "bracketleft" => Some((0xDB, "[".to_string())),
        "bracketright" => Some((0xDD, "]".to_string())),
        "backslash" => Some((0xDC, "\\".to_string())),
        "semicolon" => Some((0xBA, ";".to_string())),
        "quote" => Some((0xDE, "'".to_string())),
        "comma" => Some((0xBC, ",".to_string())),
        "period" => Some((0xBE, ".".to_string())),
        "slash" => Some((0xBF, "/".to_string())),
        _ => None,
    }
}

pub fn parse_accelerator(input: &str) -> Result<ParsedAccelerator, AcceleratorParseError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(AcceleratorParseError {
            code: "invalid_accelerator",
            message: "Accelerator cannot be empty".to_string(),
        });
    }

    let mut modifiers: u32 = 0;
    let mut primary: Option<(u32, String)> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err(AcceleratorParseError {
                code: "invalid_accelerator",
                message: format!("Invalid accelerator syntax: {trimmed}"),
            });
        }
        let lower = part.to_ascii_lowercase();
        let mod_bit = match lower.as_str() {
            "ctrl" | "control" | "mod" => Some(MOD_CONTROL_BIT),
            "alt" | "option" => Some(MOD_ALT_BIT),
            "shift" => Some(MOD_SHIFT_BIT),
            "win" | "meta" | "super" | "cmd" | "command" => Some(MOD_WIN_BIT),
            _ => None,
        };
        if let Some(bit) = mod_bit {
            if modifiers & bit != 0 {
                return Err(AcceleratorParseError {
                    code: "invalid_accelerator",
                    message: format!("Duplicate modifier in accelerator: {trimmed}"),
                });
            }
            modifiers |= bit;
            continue;
        }
        if primary.is_some() {
            return Err(AcceleratorParseError {
                code: "invalid_accelerator",
                message: format!("Multiple primary keys in accelerator: {trimmed}"),
            });
        }
        let Some(parsed_key) = parse_virtual_key(part) else {
            return Err(AcceleratorParseError {
                code: "invalid_accelerator",
                message: format!("Unsupported key '{part}' in accelerator"),
            });
        };
        primary = Some(parsed_key);
    }

    let Some((vk, key_label)) = primary else {
        return Err(AcceleratorParseError {
            code: "invalid_accelerator",
            message: "Accelerator must include a non-modifier key".to_string(),
        });
    };

    if modifiers == 0 {
        return Err(AcceleratorParseError {
            code: "missing_modifier",
            message: "Global hotkey requires at least one modifier (Ctrl, Alt, Shift, or Win)"
                .to_string(),
        });
    }

    let mut canonical_parts: Vec<&str> = Vec::with_capacity(5);
    if modifiers & MOD_CONTROL_BIT != 0 {
        canonical_parts.push("Ctrl");
    }
    if modifiers & MOD_ALT_BIT != 0 {
        canonical_parts.push("Alt");
    }
    if modifiers & MOD_SHIFT_BIT != 0 {
        canonical_parts.push("Shift");
    }
    if modifiers & MOD_WIN_BIT != 0 {
        canonical_parts.push("Win");
    }
    canonical_parts.push(&key_label);

    Ok(ParsedAccelerator {
        modifiers,
        vk,
        canonical: canonical_parts.join("+"),
    })
}

pub fn load_config_from(base_dir: &Path) -> GlobalHotkeyConfig {
    let path = base_dir.join(GLOBAL_HOTKEY_FILENAME);
    let Ok(raw) = fs::read_to_string(&path) else {
        return GlobalHotkeyConfig::default();
    };
    let Ok(parsed) = serde_json::from_str::<GlobalHotkeyConfig>(&raw) else {
        return GlobalHotkeyConfig::default();
    };
    match parse_accelerator(&parsed.accelerator) {
        Ok(acc) => GlobalHotkeyConfig {
            enabled: parsed.enabled,
            accelerator: acc.canonical,
        },
        Err(_) => GlobalHotkeyConfig::default(),
    }
}

pub fn save_config_to(base_dir: &Path, config: &GlobalHotkeyConfig) -> Result<(), String> {
    fs::create_dir_all(base_dir)
        .map_err(|e| format!("Failed to create global hotkey config directory: {e}"))?;
    let json = serde_json::to_string(config)
        .map_err(|e| format!("Failed to serialize global hotkey config: {e}"))?;
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = base_dir.join(format!(
        "{GLOBAL_HOTKEY_FILENAME}.tmp.{}.{seq}",
        std::process::id()
    ));
    let target_path = base_dir.join(GLOBAL_HOTKEY_FILENAME);
    if let Err(err) = fs::write(&tmp_path, format!("{json}\n")) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write temporary hotkey config: {err}"));
    }
    if let Err(err) = fs::rename(&tmp_path, &target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to commit global hotkey config: {err}"));
    }
    Ok(())
}

#[cfg(windows)]
#[path = "global_hotkey_win32.rs"]
mod win32_backend;

#[cfg(not(windows))]
mod win32_backend {
    use super::*;
    use crate::host_runtime::osmat_local_data_dir;

    pub(super) fn init_global_hotkey(_app: AppHandle) {}

    pub(super) fn shutdown_global_hotkey() {}

    pub(super) fn get_global_hotkey_status() -> GlobalHotkeyStatus {
        let cfg = load_config_from(&osmat_local_data_dir());
        GlobalHotkeyStatus {
            enabled: cfg.enabled,
            accelerator: cfg.accelerator,
            registered: false,
            error_code: Some("unsupported_platform".to_string()),
            error: Some("Global hotkey is only supported on Windows".to_string()),
        }
    }

    pub(super) fn set_global_hotkey(
        _enabled: bool,
        accelerator: String,
    ) -> GlobalHotkeyUpdateResult {
        let cfg = load_config_from(&osmat_local_data_dir());
        if let Err(err) = parse_accelerator(&accelerator) {
            return GlobalHotkeyUpdateResult {
                ok: false,
                enabled: cfg.enabled,
                accelerator: cfg.accelerator,
                registered: false,
                error_code: Some(err.code.to_string()),
                error: Some(err.message),
            };
        }
        GlobalHotkeyUpdateResult {
            ok: false,
            enabled: cfg.enabled,
            accelerator: cfg.accelerator,
            registered: false,
            error_code: Some("unsupported_platform".to_string()),
            error: Some("Global hotkey is only supported on Windows".to_string()),
        }
    }
}

pub fn init_global_hotkey(app: AppHandle) {
    win32_backend::init_global_hotkey(app);
}

pub fn shutdown_global_hotkey() {
    win32_backend::shutdown_global_hotkey();
}

pub fn get_global_hotkey_status() -> GlobalHotkeyStatus {
    win32_backend::get_global_hotkey_status()
}

pub fn set_global_hotkey(enabled: bool, accelerator: String) -> GlobalHotkeyUpdateResult {
    win32_backend::set_global_hotkey(enabled, accelerator)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "osmat-global-hotkey-test-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn parses_valid_accelerators_and_canonicalizes_order() {
        let alt_space = parse_accelerator("alt + space").expect("Alt+Space should parse");
        assert_eq!(alt_space.modifiers, MOD_ALT_BIT);
        assert_eq!(alt_space.vk, 0x20);
        assert_eq!(alt_space.canonical, "Alt+Space");

        let ctrl_shift_o =
            parse_accelerator("shift+control+o").expect("Shift+Control+O should parse");
        assert_eq!(ctrl_shift_o.modifiers, MOD_CONTROL_BIT | MOD_SHIFT_BIT);
        assert_eq!(ctrl_shift_o.vk, b'O' as u32);
        assert_eq!(ctrl_shift_o.canonical, "Ctrl+Shift+O");

        let win_f12 = parse_accelerator("Super+Alt+f12").expect("Super+Alt+F12 should parse");
        assert_eq!(win_f12.modifiers, MOD_ALT_BIT | MOD_WIN_BIT);
        assert_eq!(win_f12.vk, 0x7B);
        assert_eq!(win_f12.canonical, "Alt+Win+F12");

        let mod_slash = parse_accelerator("Mod+/").expect("Mod+/ should parse");
        assert_eq!(mod_slash.modifiers, MOD_CONTROL_BIT);
        assert_eq!(mod_slash.vk, 0xBF);
        assert_eq!(mod_slash.canonical, "Ctrl+/");
    }

    #[test]
    fn rejects_missing_modifiers_and_invalid_accelerators() {
        let bare = parse_accelerator("Space").expect_err("Bare key must be rejected");
        assert_eq!(bare.code, "missing_modifier");

        let bare_letter = parse_accelerator("O").expect_err("Bare letter must be rejected");
        assert_eq!(bare_letter.code, "missing_modifier");

        let empty = parse_accelerator("   ").expect_err("Empty accelerator must fail");
        assert_eq!(empty.code, "invalid_accelerator");

        let dup_mod =
            parse_accelerator("Ctrl+Control+O").expect_err("Duplicate modifier must fail");
        assert_eq!(dup_mod.code, "invalid_accelerator");

        let mod_only = parse_accelerator("Ctrl+Alt").expect_err("Modifier-only combo must fail");
        assert_eq!(mod_only.code, "invalid_accelerator");

        let multi_key = parse_accelerator("Ctrl+A+B").expect_err("Multiple primary keys must fail");
        assert_eq!(multi_key.code, "invalid_accelerator");

        let unknown = parse_accelerator("Ctrl+UnknownKey").expect_err("Unknown key must fail");
        assert_eq!(unknown.code, "invalid_accelerator");
    }

    #[test]
    fn persists_and_loads_config_atomically_with_fallback() {
        let dir = unique_temp_dir("roundtrip");
        assert_eq!(load_config_from(&dir), GlobalHotkeyConfig::default());

        let saved = GlobalHotkeyConfig {
            enabled: false,
            accelerator: "Ctrl+Shift+O".to_string(),
        };
        save_config_to(&dir, &saved).expect("save_config_to should succeed");
        let loaded = load_config_from(&dir);
        assert_eq!(loaded, saved);

        // Corrupt JSON falls back to default without panicking.
        fs::write(dir.join(GLOBAL_HOTKEY_FILENAME), "{bad json").unwrap();
        assert_eq!(load_config_from(&dir), GlobalHotkeyConfig::default());

        // Invalid accelerator inside JSON falls back to default.
        fs::write(
            dir.join(GLOBAL_HOTKEY_FILENAME),
            r#"{"enabled":true,"accelerator":"Space"}"#,
        )
        .unwrap();
        assert_eq!(load_config_from(&dir), GlobalHotkeyConfig::default());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decides_toggle_action_across_window_states() {
        let absent = MainWindowSnapshot {
            exists: false,
            visible: false,
            minimized: false,
            focused: false,
        };
        assert_eq!(
            decide_hotkey_toggle_action(absent, true),
            HotkeyToggleAction::WakeAndFocus
        );
        assert_eq!(
            decide_hotkey_toggle_action(absent, false),
            HotkeyToggleAction::WakeAndFocus
        );

        let minimized = MainWindowSnapshot {
            exists: true,
            visible: true,
            minimized: true,
            focused: false,
        };
        assert_eq!(
            decide_hotkey_toggle_action(minimized, true),
            HotkeyToggleAction::WakeAndFocus
        );

        let unfocused = MainWindowSnapshot {
            exists: true,
            visible: true,
            minimized: false,
            focused: false,
        };
        assert_eq!(
            decide_hotkey_toggle_action(unfocused, true),
            HotkeyToggleAction::WakeAndFocus
        );

        let visible_focused = MainWindowSnapshot {
            exists: true,
            visible: true,
            minimized: false,
            focused: true,
        };
        assert_eq!(
            decide_hotkey_toggle_action(visible_focused, true),
            HotkeyToggleAction::ReleaseToTray
        );
        assert_eq!(
            decide_hotkey_toggle_action(visible_focused, false),
            HotkeyToggleAction::MinimizeWindow
        );
    }
}
