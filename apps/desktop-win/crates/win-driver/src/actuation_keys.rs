// Author: Tanner
// Osmat — Safety-Gated Windows Keyboard & Hotkey Actuation (extracted from actuation.rs)

use super::{
    fail_act, focus_desktop_window, is_hwnd_or_descendant_foreground, DesktopActuationResult,
};
use std::ffi::c_void;
use std::mem::size_of;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE,
    VK_F1, VK_HOME, VK_LEFT, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE,
    VK_TAB, VK_UP,
};

pub(super) const MAX_SEND_KEYS_CHARS: usize = 4096;

pub fn parse_hotkey_chord(chord: &str) -> Result<Vec<VIRTUAL_KEY>, String> {
    let mut keys = Vec::new();
    for raw_part in chord.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        let upper = part.to_ascii_uppercase();
        let vk = match upper.as_str() {
            "CTRL" | "CONTROL" => VK_CONTROL,
            "ALT" | "MENU" => VK_MENU,
            "SHIFT" => VK_SHIFT,
            "WIN" | "META" | "SUPER" => {
                return Err(
                    "OS global Win/Meta hotkeys are blocked by window safety gate.".to_string(),
                );
            }
            "ENTER" | "RETURN" => VK_RETURN,
            "TAB" => VK_TAB,
            "ESC" | "ESCAPE" => VK_ESCAPE,
            "BACKSPACE" | "BS" => VK_BACK,
            "DELETE" | "DEL" => VK_DELETE,
            "SPACE" => VK_SPACE,
            "UP" => VK_UP,
            "DOWN" => VK_DOWN,
            "LEFT" => VK_LEFT,
            "RIGHT" => VK_RIGHT,
            "HOME" => VK_HOME,
            "END" => VK_END,
            "PGUP" | "PAGEUP" => VK_PRIOR,
            "PGDN" | "PAGEDOWN" => VK_NEXT,
            _ if upper.starts_with('F') && (2..=3).contains(&upper.len()) => {
                let num: u16 = upper[1..]
                    .parse()
                    .map_err(|_| format!("Unknown hotkey token: {part}"))?;
                if (1..=12).contains(&num) {
                    VIRTUAL_KEY(VK_F1.0 + (num - 1))
                } else {
                    return Err(format!("Unsupported function key: {part}"));
                }
            }
            _ if upper.len() == 1 => {
                let b = upper.as_bytes()[0];
                if b.is_ascii_alphanumeric() {
                    VIRTUAL_KEY(b as u16)
                } else {
                    return Err(format!("Unsupported hotkey character: {part}"));
                }
            }
            _ => return Err(format!("Unsupported hotkey token: {part}")),
        };
        keys.push(vk);
    }
    if keys.is_empty() {
        return Err("Empty hotkey chord.".to_string());
    }
    if keys.len() > 4 {
        return Err("Hotkey chord exceeds 4-key safety limit.".to_string());
    }
    let has_alt = keys.contains(&VK_MENU);
    let has_ctrl = keys.contains(&VK_CONTROL);
    let has_tab = keys.contains(&VK_TAB);
    let has_esc = keys.contains(&VK_ESCAPE);
    if (has_alt && (has_tab || has_esc)) || (has_ctrl && has_esc) {
        return Err(
            "OS global focus/shell escape hotkeys (Alt+Tab/Alt+Esc/Ctrl+Esc) are blocked."
                .to_string(),
        );
    }
    Ok(keys)
}

pub fn send_window_keys(hwnd_val: usize, keys: &str, mode: &str) -> DesktopActuationResult {
    if !matches!(mode, "hotkey" | "text") || keys.is_empty() {
        return fail_act(
            "send_keys",
            hwnd_val,
            "Expected non-empty keys and text or hotkey mode.",
        );
    }
    if keys.chars().count() > MAX_SEND_KEYS_CHARS {
        return fail_act(
            "send_keys",
            hwnd_val,
            format!(
                "INPUT_TOO_LONG: send_keys payload exceeds {MAX_SEND_KEYS_CHARS} character safety cap."
            ),
        );
    }
    if mode == "text" && keys.contains('\t') {
        return fail_act(
            "send_keys",
            hwnd_val,
            "BLOCKED_TAB_IN_TEXT_MODE: Tab ('\\t') is forbidden in text mode because it can shift focus into a password field mid-batch. Send hotkey \"Tab\" separately.",
        );
    }
    let mut inputs: Vec<INPUT> = Vec::new();
    let mut hotkey_vks: Vec<VIRTUAL_KEY> = Vec::new();
    if mode == "hotkey" {
        let vks = match parse_hotkey_chord(keys) {
            Ok(v) => v,
            Err(e) => return fail_act("send_keys", hwnd_val, e),
        };
        hotkey_vks = vks.clone();
        for vk in &vks {
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: *vk,
                        wScan: 0,
                        dwFlags: KEYBD_EVENT_FLAGS(0),
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        for vk in vks.iter().rev() {
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: *vk,
                        wScan: 0,
                        dwFlags: KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
    } else {
        for ch in keys.chars() {
            if ch == '\r' {
                continue;
            }
            if ch == '\n' {
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_RETURN,
                            wScan: 0,
                            dwFlags: KEYBD_EVENT_FLAGS(0),
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_RETURN,
                            wScan: 0,
                            dwFlags: KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
                continue;
            }
            let mut u16_buf = [0u16; 2];
            for &mut code_unit in ch.encode_utf16(&mut u16_buf) {
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VIRTUAL_KEY(0),
                            wScan: code_unit,
                            dwFlags: KEYEVENTF_UNICODE,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VIRTUAL_KEY(0),
                            wScan: code_unit,
                            dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
        }
    }
    if inputs.is_empty() {
        return fail_act("send_keys", hwnd_val, "No keyboard input events to send.");
    }
    let focus_res = focus_desktop_window(hwnd_val);
    if !focus_res.ok {
        return fail_act(
            "send_keys",
            hwnd_val,
            focus_res.error.unwrap_or_else(|| {
                "Target window blocked by safety gate or foreground lock.".to_string()
            }),
        );
    }
    let hwnd = HWND(hwnd_val as *mut c_void);
    if let Err(reason) =
        crate::l2_safety_gate::verify_keyboard_send_safety(hwnd, is_hwnd_or_descendant_foreground)
    {
        return fail_act("send_keys", hwnd_val, reason);
    }
    let sent = unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        if sent > 0 && !hotkey_vks.is_empty() {
            let releases: Vec<INPUT> = hotkey_vks
                .iter()
                .rev()
                .map(|vk| INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: *vk,
                            wScan: 0,
                            dwFlags: KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                })
                .collect();
            let _ = unsafe { SendInput(&releases, size_of::<INPUT>() as i32) };
        }
        return fail_act(
            "send_keys",
            hwnd_val,
            format!(
                "SendInput dispatched {sent}/{} keyboard events.",
                inputs.len()
            ),
        );
    }
    DesktopActuationResult {
        ok: true,
        action: "send_keys".to_string(),
        hwnd: hwnd_val,
        target: Some(mode.to_string()),
        pattern_used: Some("L2_Guarded_SendInput_Keyboard".to_string()),
        detail: Some(format!(
            "Dispatched {} keyboard events ({mode}).",
            inputs.len()
        )),
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hotkey_chord_parser_handles_modifiers_and_rejects_invalid() {
        let chord = parse_hotkey_chord("Ctrl+Shift+S").expect("valid chord");
        assert_eq!(chord, vec![VK_CONTROL, VK_SHIFT, VIRTUAL_KEY(b'S' as u16)]);
        let fn_key = parse_hotkey_chord("Alt+F4").expect("valid Alt+F4");
        assert_eq!(fn_key, vec![VK_MENU, VIRTUAL_KEY(VK_F1.0 + 3)]);
        assert!(parse_hotkey_chord("").is_err());
        assert!(parse_hotkey_chord("Ctrl+UnknownKey").is_err());
        assert!(parse_hotkey_chord("Win+R").is_err());
        assert!(parse_hotkey_chord("Alt+Tab").is_err());
        assert!(parse_hotkey_chord("Alt+Shift+Tab").is_err());
        assert!(parse_hotkey_chord("Alt+Esc").is_err());
        assert!(parse_hotkey_chord("Ctrl+Esc").is_err());
        assert!(parse_hotkey_chord("Ctrl+Shift+Alt+A+B").is_err());
    }

    #[test]
    fn hotkey_chord_parser_accepts_single_letter_f_and_function_keys() {
        assert_eq!(
            parse_hotkey_chord("Ctrl+F").expect("valid Ctrl+F"),
            vec![VK_CONTROL, VIRTUAL_KEY(b'F' as u16)]
        );
        assert_eq!(
            parse_hotkey_chord("Ctrl+Shift+F").expect("valid Ctrl+Shift+F"),
            vec![VK_CONTROL, VK_SHIFT, VIRTUAL_KEY(b'F' as u16)]
        );
        assert_eq!(
            parse_hotkey_chord("Alt+F").expect("valid Alt+F"),
            vec![VK_MENU, VIRTUAL_KEY(b'F' as u16)]
        );
        assert_eq!(
            parse_hotkey_chord("F").expect("valid F"),
            vec![VIRTUAL_KEY(b'F' as u16)]
        );
        assert_eq!(
            parse_hotkey_chord("f").expect("valid f"),
            vec![VIRTUAL_KEY(b'F' as u16)]
        );
        for n in 1u16..=12 {
            let token = format!("F{n}");
            assert_eq!(
                parse_hotkey_chord(&token).expect("valid function key"),
                vec![VIRTUAL_KEY(VK_F1.0 + (n - 1))]
            );
        }
        for invalid_fn in ["F0", "F13", "F99"] {
            assert!(
                parse_hotkey_chord(invalid_fn).is_err(),
                "{invalid_fn} should be rejected"
            );
        }
    }

    #[test]
    fn send_window_keys_rejects_invalid_and_blocked_payloads_before_focus() {
        let cases = [
            ("Win+R", "hotkey", "Win/Meta"),
            ("Alt+Tab", "hotkey", "Alt+Tab/Alt+Esc/Ctrl+Esc"),
            ("Alt+Esc", "hotkey", "Alt+Tab/Alt+Esc/Ctrl+Esc"),
            ("Ctrl+Esc", "hotkey", "Alt+Tab/Alt+Esc/Ctrl+Esc"),
            ("Ctrl+UnknownKey", "hotkey", "Unsupported hotkey token"),
            ("\r\r", "text", "No keyboard input events to send."),
        ];
        for (payload, mode, expected_error) in cases {
            let res = send_window_keys(0, payload, mode);
            assert!(!res.ok, "{payload} ({mode}) must fail closed");
            assert_eq!(res.action, "send_keys");
            assert_eq!(res.hwnd, 0);
            let err = res.error.unwrap_or_default();
            assert!(
                err.contains(expected_error),
                "expected error for {payload} ({mode}) to contain {expected_error:?}, got {err:?}"
            );
        }
    }
}
