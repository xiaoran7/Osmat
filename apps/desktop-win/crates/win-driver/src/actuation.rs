// Author: Tanner
// Osmat v2.6.5 — Safety-Gated Windows Desktop Actuation (UIA Invoke/Value, Focus, Click, SendInput)

use crate::safety_gate::get_self_pid_and_integrity_cached;
use crate::uia_and_capture::check_hwnd_safety_gate_with_snapshot;
use crate::uia_pid_gate::UiaPidGate;
use crate::uia_selector::{matches_uia_selector, verify_value_readback_utf16};
use crate::uia_session::with_thread_uia;
use serde::Serialize;
use std::collections::VecDeque;
use std::ffi::c_void;
use std::mem::size_of;
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::UI::Accessibility::{
    IUIAutomationElement, IUIAutomationInvokePattern, IUIAutomationSelectionItemPattern,
    IUIAutomationTogglePattern, IUIAutomationValuePattern, UIA_InvokePatternId,
    UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValuePatternId, UIA_E_ELEMENTNOTAVAILABLE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindowRect, IsChild, IsIconic, SetCursorPos,
    SetForegroundWindow, ShowWindow, WindowFromPoint, GA_ROOT, SW_RESTORE,
};

#[path = "actuation_keys.rs"]
mod actuation_keys;

pub use actuation_keys::{parse_hotkey_chord, send_window_keys};

#[derive(Debug, Clone, Default)]
pub struct UiaElementSelector {
    pub ref_id: Option<String>,
    pub automation_id: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopActuationResult {
    pub ok: bool,
    pub action: String,
    pub hwnd: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn fail_act(action: &str, hwnd: usize, err: impl Into<String>) -> DesktopActuationResult {
    DesktopActuationResult {
        ok: false,
        action: action.to_string(),
        hwnd,
        target: None,
        pattern_used: None,
        detail: None,
        error: Some(err.into()),
    }
}

pub(crate) fn is_point_in_exclusive_rect(x: i32, y: i32, rect: &RECT) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

unsafe fn is_hwnd_or_descendant_foreground(target: HWND) -> bool {
    let fg = GetForegroundWindow();
    if fg.0.is_null() {
        return false;
    }
    if fg == target || IsChild(target, fg).as_bool() {
        return true;
    }
    let root = GetAncestor(fg, GA_ROOT);
    root == target
}

pub fn focus_desktop_window(hwnd_val: usize) -> DesktopActuationResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    if let Err(reason) = check_hwnd_safety_gate_with_snapshot(hwnd) {
        return fail_act("focus_window", hwnd_val, reason);
    }
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = SetForegroundWindow(hwnd);
        // Restoring a minimized window and switching input queues can finish asynchronously.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        while IsIconic(hwnd).as_bool() || !is_hwnd_or_descendant_foreground(hwnd) {
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if let Err(reason) = crate::desktop_session::DesktopSession::current().require_ready() {
            return fail_act("focus_window", hwnd_val, reason);
        }
        if IsIconic(hwnd).as_bool() {
            return fail_act(
                "focus_window",
                hwnd_val,
                "WINDOW_MINIMIZED: 请恢复窗口后重试。",
            );
        }
        if !is_hwnd_or_descendant_foreground(hwnd) {
            return fail_act(
                "focus_window",
                hwnd_val,
                "FOREGROUND_LOCK_REFUSED: Target window did not become foreground (Windows foreground lock, occluded desktop, or elevated focus).",
            );
        }
        DesktopActuationResult {
            ok: true,
            action: "focus_window".to_string(),
            hwnd: hwnd_val,
            target: None,
            pattern_used: Some("Win32_SetForegroundWindow".to_string()),
            detail: Some("Window verified in foreground.".to_string()),
            error: None,
        }
    }
}

fn find_safe_uia_element(
    hwnd: HWND,
    selector: &UiaElementSelector,
    max_nodes: usize,
) -> Result<(IUIAutomationElement, String), String> {
    let (self_set_pids, exe_by_pid) = check_hwnd_safety_gate_with_snapshot(hwnd)?;
    let (_, self_rid) = get_self_pid_and_integrity_cached();
    let cap = max_nodes.clamp(1, 200);
    let target_ref = selector
        .ref_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_auto = selector
        .automation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_name = selector
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if target_ref.is_none() && target_auto.is_none() && target_name.is_none() {
        return Err(
            "At least one selector (refId, automationId, or name) is required.".to_string(),
        );
    }

    with_thread_uia(|session| unsafe {
        let (uia, walker, cache_req) = session.refs();
        let mut pid_gate = UiaPidGate::new(&self_set_pids, &exe_by_pid, self_rid);

        let root = uia
            .ElementFromHandleBuildCache(hwnd, cache_req)
            .map_err(|e| format!("ElementFromHandleBuildCache failed: {e}"))?;
        pid_gate.verify_elem_pid(root.CachedProcessId())?;

        let mut visited = 0usize;
        let mut queue: VecDeque<IUIAutomationElement> = VecDeque::with_capacity(cap.min(64) + 1);
        queue.push_back(root);

        while let Some(parent) = queue.pop_front() {
            if visited >= cap {
                break;
            }
            let Ok(mut child) = walker.GetFirstChildElementBuildCache(&parent, cache_req) else {
                continue;
            };
            loop {
                let child_pid_res = child.CachedProcessId();
                if let Err(ref e) = child_pid_res {
                    if e.code().0 == UIA_E_ELEMENTNOTAVAILABLE as i32 {
                        match walker.GetNextSiblingElementBuildCache(&child, cache_req) {
                            Ok(next) => {
                                child = next;
                                continue;
                            }
                            Err(_) => break,
                        }
                    }
                }
                pid_gate.verify_elem_pid(child_pid_res)?;
                visited += 1;
                let ref_label = format!("@e{visited}");
                let is_password = child
                    .CachedIsPassword()
                    .map(|b| b.as_bool())
                    .unwrap_or(true);
                let elem_name = if is_password {
                    String::new()
                } else {
                    child
                        .CachedName()
                        .map(|b| b.to_string())
                        .unwrap_or_default()
                };
                let elem_auto = child
                    .CachedAutomationId()
                    .map(|b| b.to_string())
                    .unwrap_or_default();

                let matched = matches_uia_selector(
                    target_ref,
                    target_auto,
                    target_name,
                    &ref_label,
                    &elem_auto,
                    &elem_name,
                );

                if matched {
                    if is_password {
                        return Err("BLOCKED_PASSWORD_FIELD: Actuating password UIA elements is strictly forbidden.".to_string());
                    }
                    let desc = if !elem_name.is_empty() {
                        format!("{ref_label} ({elem_name})")
                    } else {
                        ref_label
                    };
                    return Ok((child, desc));
                }

                if visited >= cap {
                    break;
                }
                if queue.len() < cap {
                    queue.push_back(child.clone());
                }
                match walker.GetNextSiblingElementBuildCache(&child, cache_req) {
                    Ok(next) => child = next,
                    Err(_) => break,
                }
            }
        }
        Err(
            "Target UIA element not found in window tree. Re-run inspect-uia for fresh @eN refs."
                .to_string(),
        )
    })
}

pub fn invoke_window_uia(hwnd_val: usize, selector: &UiaElementSelector) -> DesktopActuationResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    let (elem, label) = match find_safe_uia_element(hwnd, selector, 200) {
        Ok(found) => found,
        Err(err) => return fail_act("invoke_uia", hwnd_val, err),
    };
    unsafe {
        if let Ok(unk) = elem.GetCurrentPattern(UIA_InvokePatternId) {
            if let Ok(pat) = unk.cast::<IUIAutomationInvokePattern>() {
                if let Err(e) = pat.Invoke() {
                    return fail_act(
                        "invoke_uia",
                        hwnd_val,
                        format!("InvokePattern::Invoke failed: {e}"),
                    );
                }
                return DesktopActuationResult {
                    ok: true,
                    action: "invoke_uia".to_string(),
                    hwnd: hwnd_val,
                    target: Some(label),
                    pattern_used: Some("UIA_InvokePattern".to_string()),
                    detail: Some("Element invoked without stealing focus.".to_string()),
                    error: None,
                };
            }
        }
        if let Ok(unk) = elem.GetCurrentPattern(UIA_TogglePatternId) {
            if let Ok(pat) = unk.cast::<IUIAutomationTogglePattern>() {
                if let Err(e) = pat.Toggle() {
                    return fail_act(
                        "invoke_uia",
                        hwnd_val,
                        format!("TogglePattern::Toggle failed: {e}"),
                    );
                }
                return DesktopActuationResult {
                    ok: true,
                    action: "invoke_uia".to_string(),
                    hwnd: hwnd_val,
                    target: Some(label),
                    pattern_used: Some("UIA_TogglePattern".to_string()),
                    detail: Some("Element toggled via UIA TogglePattern.".to_string()),
                    error: None,
                };
            }
        }
        if let Ok(unk) = elem.GetCurrentPattern(UIA_SelectionItemPatternId) {
            if let Ok(pat) = unk.cast::<IUIAutomationSelectionItemPattern>() {
                if let Err(e) = pat.Select() {
                    return fail_act(
                        "invoke_uia",
                        hwnd_val,
                        format!("SelectionItemPattern::Select failed: {e}"),
                    );
                }
                return DesktopActuationResult {
                    ok: true,
                    action: "invoke_uia".to_string(),
                    hwnd: hwnd_val,
                    target: Some(label),
                    pattern_used: Some("UIA_SelectionItemPattern".to_string()),
                    detail: Some("Element selected via UIA SelectionItemPattern.".to_string()),
                    error: None,
                };
            }
        }
    }
    fail_act(
        "invoke_uia",
        hwnd_val,
        format!("Element {label} does not support Invoke, Toggle, or SelectionItem UIA patterns; use click_point instead."),
    )
}

pub fn set_value_window_uia(
    hwnd_val: usize,
    selector: &UiaElementSelector,
    value: &str,
) -> DesktopActuationResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    let (elem, label) = match find_safe_uia_element(hwnd, selector, 200) {
        Ok(found) => found,
        Err(err) => return fail_act("set_value_uia", hwnd_val, err),
    };
    unsafe {
        let Ok(unk) = elem.GetCurrentPattern(UIA_ValuePatternId) else {
            return fail_act(
                "set_value_uia",
                hwnd_val,
                format!("Element {label} does not support UIA ValuePattern; focus and use send_keys instead."),
            );
        };
        let Ok(pat) = unk.cast::<IUIAutomationValuePattern>() else {
            return fail_act(
                "set_value_uia",
                hwnd_val,
                "Failed to cast IUIAutomationValuePattern.",
            );
        };
        let bstr = BSTR::from(value);
        if let Err(e) = pat.SetValue(&bstr) {
            return fail_act(
                "set_value_uia",
                hwnd_val,
                format!("ValuePattern::SetValue failed: {e}"),
            );
        }
        let readback = match pat.CurrentValue() {
            Ok(val) => val,
            Err(e) => {
                return fail_act(
                    "set_value_uia",
                    hwnd_val,
                    format!("VALUE_READBACK_FAILED: ValuePattern::CurrentValue failed: {e}"),
                );
            }
        };
        if let Err(err) = verify_value_readback_utf16(value, &readback) {
            return fail_act("set_value_uia", hwnd_val, err.format_error());
        }
        DesktopActuationResult {
            ok: true,
            action: "set_value_uia".to_string(),
            hwnd: hwnd_val,
            target: Some(label),
            pattern_used: Some("UIA_ValuePattern".to_string()),
            detail: Some(format!("Set value ({} chars).", value.chars().count())),
            error: None,
        }
    }
}

unsafe fn verify_safe_point_in_window(
    hwnd: HWND,
    hwnd_val: usize,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_err() {
        return Err("GetWindowRect failed for target HWND.".to_string());
    }
    if !is_point_in_exclusive_rect(x, y, &rect) {
        return Err(format!(
            "Point ({x},{y}) lies outside target window bounds ({},{})-({},{}).",
            rect.left, rect.top, rect.right, rect.bottom
        ));
    }
    let under_pt = WindowFromPoint(POINT { x, y });
    if under_pt.0.is_null() {
        return Err(format!(
            "OCCLUDED_OR_INVALID_POINT: WindowFromPoint({x},{y}) returned NULL."
        ));
    }
    let root = GetAncestor(under_pt, GA_ROOT);
    let root_under_pt = if root.0.is_null() { under_pt } else { root };
    if root_under_pt != hwnd && under_pt != hwnd && !IsChild(hwnd, under_pt).as_bool() {
        return Err(format!(
            "WINDOW_OCCLUDED: Point ({x},{y}) is occluded by HWND 0x{:x}, not target HWND 0x{:x}. Focus target window first.",
            root_under_pt.0 as usize, hwnd_val
        ));
    }
    crate::l2_safety_gate::verify_point_hwnds_safety(root_under_pt, under_pt, x, y)
}

pub fn click_window_point(hwnd_val: usize, x: i32, y: i32, button: &str) -> DesktopActuationResult {
    if !matches!(button, "left" | "right" | "double") {
        return fail_act(
            "click_point",
            hwnd_val,
            "Expected left, right or double button.",
        );
    }
    let hwnd = HWND(hwnd_val as *mut c_void);
    if let Err(reason) = check_hwnd_safety_gate_with_snapshot(hwnd) {
        return fail_act("click_point", hwnd_val, reason);
    }
    unsafe {
        if let Err(err) = verify_safe_point_in_window(hwnd, hwnd_val, x, y) {
            return fail_act("click_point", hwnd_val, err);
        }
        if SetCursorPos(x, y).is_err() {
            return fail_act("click_point", hwnd_val, "SetCursorPos failed.");
        }
        let mk_mouse = |flags| INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let inputs: Vec<INPUT> = match button {
            "right" => vec![
                mk_mouse(MOUSEEVENTF_RIGHTDOWN),
                mk_mouse(MOUSEEVENTF_RIGHTUP),
            ],
            "double" => vec![
                mk_mouse(MOUSEEVENTF_LEFTDOWN),
                mk_mouse(MOUSEEVENTF_LEFTUP),
                mk_mouse(MOUSEEVENTF_LEFTDOWN),
                mk_mouse(MOUSEEVENTF_LEFTUP),
            ],
            _ => vec![mk_mouse(MOUSEEVENTF_LEFTDOWN), mk_mouse(MOUSEEVENTF_LEFTUP)],
        };
        let sent = SendInput(&inputs, size_of::<INPUT>() as i32);
        if sent as usize != inputs.len() {
            if sent > 0 {
                let release_flag = if button == "right" {
                    MOUSEEVENTF_RIGHTUP
                } else {
                    MOUSEEVENTF_LEFTUP
                };
                let _ = SendInput(&[mk_mouse(release_flag)], size_of::<INPUT>() as i32);
            }
            return fail_act(
                "click_point",
                hwnd_val,
                format!(
                    "SendInput dispatched {sent}/{} mouse events (UIPI or lock screen).",
                    inputs.len()
                ),
            );
        }
        DesktopActuationResult {
            ok: true,
            action: "click_point".to_string(),
            hwnd: hwnd_val,
            target: Some(format!("({x},{y})")),
            pattern_used: Some("L2_Guarded_SendInput_Mouse".to_string()),
            detail: Some(format!("Dispatched {button} click at ({x},{y}).")),
            error: None,
        }
    }
}

pub fn scroll_window_point(
    hwnd_val: usize,
    x: i32,
    y: i32,
    delta_y: i32,
    delta_x: i32,
) -> DesktopActuationResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    if delta_y == 0 && delta_x == 0 {
        return fail_act(
            "scroll_point",
            hwnd_val,
            "At least one non-zero delta_y or delta_x is required.",
        );
    }
    if let Err(reason) = check_hwnd_safety_gate_with_snapshot(hwnd) {
        return fail_act("scroll_point", hwnd_val, reason);
    }
    unsafe {
        if let Err(err) = verify_safe_point_in_window(hwnd, hwnd_val, x, y) {
            return fail_act("scroll_point", hwnd_val, err);
        }
        if SetCursorPos(x, y).is_err() {
            return fail_act("scroll_point", hwnd_val, "SetCursorPos failed.");
        }
        let mut inputs = Vec::with_capacity(2);
        if delta_y != 0 {
            let wheel = (delta_y.clamp(-20, 20) * 120) as u32;
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: wheel,
                        dwFlags: MOUSEEVENTF_WHEEL,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        if delta_x != 0 {
            let hwheel = (delta_x.clamp(-20, 20) * 120) as u32;
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: hwheel,
                        dwFlags: MOUSEEVENTF_HWHEEL,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        let sent = SendInput(&inputs, size_of::<INPUT>() as i32);
        if sent as usize != inputs.len() {
            return fail_act(
                "scroll_point",
                hwnd_val,
                format!("SendInput dispatched {sent}/{} wheel events.", inputs.len()),
            );
        }
        DesktopActuationResult {
            ok: true,
            action: "scroll_point".to_string(),
            hwnd: hwnd_val,
            target: Some(format!("({x},{y})")),
            pattern_used: Some("L2_Guarded_SendInput_Wheel".to_string()),
            detail: Some(format!(
                "Scrolled at ({x},{y}) by deltaY={delta_y}, deltaX={delta_x}."
            )),
            error: None,
        }
    }
}

pub fn drag_window_point(
    hwnd_val: usize,
    x: i32,
    y: i32,
    to_x: i32,
    to_y: i32,
) -> DesktopActuationResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    if let Err(reason) = check_hwnd_safety_gate_with_snapshot(hwnd) {
        return fail_act("drag_point", hwnd_val, reason);
    }
    unsafe {
        let mk_mouse = |flags| INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let drag_res = crate::drag::run_guarded_drag(
            (x, y),
            (to_x, to_y),
            |px, py| verify_safe_point_in_window(hwnd, hwnd_val, px, py),
            |px, py| SetCursorPos(px, py).is_ok(),
            || SendInput(&[mk_mouse(MOUSEEVENTF_LEFTDOWN)], size_of::<INPUT>() as i32) == 1,
            || SendInput(&[mk_mouse(MOUSEEVENTF_LEFTUP)], size_of::<INPUT>() as i32) == 1,
            || std::thread::sleep(std::time::Duration::from_millis(8)),
        );
        if let Err(err) = drag_res {
            return fail_act("drag_point", hwnd_val, err);
        }
        DesktopActuationResult {
            ok: true,
            action: "drag_point".to_string(),
            hwnd: hwnd_val,
            target: Some(format!("({x},{y})->({to_x},{to_y})")),
            pattern_used: Some("L2_Guarded_SendInput_Drag".to_string()),
            detail: Some(format!("Dragged from ({x},{y}) to ({to_x},{to_y}).")),
            error: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::actuation_keys::MAX_SEND_KEYS_CHARS;
    use super::*;

    #[test]
    fn actuation_fails_closed_on_null_hwnd_oversized_keys_and_exclusive_rect() {
        let focus = focus_desktop_window(0);
        assert!(!focus.ok);
        let click = click_window_point(0, 10, 10, "left");
        assert!(!click.ok);
        let scroll = scroll_window_point(0, 10, 10, -3, 0);
        assert!(!scroll.ok);
        let scroll_zero = scroll_window_point(1, 10, 10, 0, 0);
        assert!(!scroll_zero.ok);
        let drag = drag_window_point(0, 10, 10, 20, 20);
        assert!(!drag.ok);
        let inv = invoke_window_uia(
            0,
            &UiaElementSelector {
                ref_id: Some("@e1".into()),
                ..Default::default()
            },
        );
        assert!(!inv.ok);
        let oversized = "a".repeat(MAX_SEND_KEYS_CHARS + 1);
        let keys_res = send_window_keys(0, &oversized, "text");
        assert!(!keys_res.ok);
        assert!(keys_res
            .error
            .unwrap_or_default()
            .contains("INPUT_TOO_LONG"));
        for tab_payload in ["alice\tSecret123\n", "\tSecret123"] {
            let tab_res = send_window_keys(0, tab_payload, "text");
            assert!(!tab_res.ok);
            assert!(tab_res
                .error
                .unwrap_or_default()
                .contains("BLOCKED_TAB_IN_TEXT_MODE"));
        }
        let rect = RECT {
            left: 10,
            top: 20,
            right: 110,
            bottom: 220,
        };
        assert!(is_point_in_exclusive_rect(10, 20, &rect));
        assert!(is_point_in_exclusive_rect(109, 219, &rect));
        assert!(!is_point_in_exclusive_rect(110, 20, &rect));
        assert!(!is_point_in_exclusive_rect(10, 220, &rect));
    }
}
