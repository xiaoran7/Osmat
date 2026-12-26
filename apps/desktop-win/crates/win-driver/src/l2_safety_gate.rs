// Author: Tanner
// Osmat — Fail-Closed L2 Keyboard & Point Pre-Input Safety Gate

use crate::safety_gate::get_self_pid_and_integrity_cached;
use crate::uia_and_capture::{
    check_hwnd_safety_gate_with_snapshot, check_hwnd_with_existing_snapshot,
};
use crate::uia_pid_gate::UiaPidGate;
use crate::uia_session::with_thread_uia;
use std::ffi::c_void;
use std::mem::size_of;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetGUIThreadInfo, IsChild, GA_ROOT, GUITHREADINFO,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FocusedUiaProbe {
    pub pid: Result<i32, String>,
    pub is_password: Result<bool, String>,
    pub native_hwnd: Option<usize>,
}

pub(crate) fn gate_point_hwnds_with<TSnap, FRoot, FChild>(
    root_under_pt: usize,
    under_pt: usize,
    x: i32,
    y: i32,
    gate_root: FRoot,
    gate_child: FChild,
) -> Result<(), String>
where
    FRoot: FnOnce(usize) -> Result<TSnap, String>,
    FChild: FnOnce(usize, &TSnap) -> Result<(), String>,
{
    let snapshot = gate_root(root_under_pt)
        .map_err(|reason| format!("Two-hop barrier blocked input at ({x},{y}): {reason}"))?;
    if under_pt != root_under_pt {
        gate_child(under_pt, &snapshot).map_err(|reason| {
            format!("Two-hop barrier blocked child HWND 0x{under_pt:x} at ({x},{y}): {reason}")
        })?;
    }
    Ok(())
}

pub(crate) fn verify_keyboard_gate_with<
    FForeground,
    FOwnedByTarget,
    FGuiFocus,
    FFocusHwndGate,
    FUiaFocus,
    FPidGate,
>(
    target_hwnd: usize,
    mut is_target_foreground: FForeground,
    mut is_hwnd_owned_by_target: FOwnedByTarget,
    mut query_gui_focus_hwnd: FGuiFocus,
    mut gate_focus_hwnd: FFocusHwndGate,
    mut query_focused_uia: FUiaFocus,
    mut gate_uia_pid: FPidGate,
) -> Result<(), String>
where
    FForeground: FnMut(usize) -> bool,
    FOwnedByTarget: FnMut(usize, usize) -> bool,
    FGuiFocus: FnMut() -> Result<usize, String>,
    FFocusHwndGate: FnMut(usize) -> Result<(), String>,
    FUiaFocus: FnMut() -> Result<FocusedUiaProbe, String>,
    FPidGate: FnMut(Result<i32, String>) -> Result<(), String>,
{
    if !is_target_foreground(target_hwnd) {
        return Err(
            "FOREGROUND_CHANGED_BEFORE_SEND: Target window lost foreground focus before SendInput."
                .to_string(),
        );
    }
    let hwnd_focus = query_gui_focus_hwnd().map_err(|err| {
        format!("GUI_THREAD_INFO_UNAVAILABLE: GetGUIThreadInfo failed (fail-closed): {err}")
    })?;
    if hwnd_focus != 0 {
        if !is_hwnd_owned_by_target(target_hwnd, hwnd_focus) {
            return Err(format!(
                "FOREGROUND_CHANGED_BEFORE_SEND: Focused HWND 0x{hwnd_focus:x} does not belong to target HWND 0x{target_hwnd:x}."
            ));
        }
        if hwnd_focus != target_hwnd {
            gate_focus_hwnd(hwnd_focus).map_err(|reason| {
                format!("Blocked focused child HWND 0x{hwnd_focus:x} before SendInput: {reason}")
            })?;
        }
    }
    let focused = query_focused_uia().map_err(|err| {
        format!(
            "UIA_FOCUSED_ELEMENT_UNAVAILABLE: Focused UIA element unavailable (fail-closed): {err}"
        )
    })?;
    if let Some(native_hwnd) = focused.native_hwnd.filter(|&h| h != 0) {
        if !is_hwnd_owned_by_target(target_hwnd, native_hwnd) {
            return Err(format!(
                "FOREGROUND_CHANGED_BEFORE_SEND: Focused UIA native HWND 0x{native_hwnd:x} does not belong to target HWND 0x{target_hwnd:x}."
            ));
        }
        if native_hwnd != target_hwnd && native_hwnd != hwnd_focus {
            gate_focus_hwnd(native_hwnd).map_err(|reason| {
                format!(
                    "Blocked focused UIA native HWND 0x{native_hwnd:x} before SendInput: {reason}"
                )
            })?;
        }
    }
    gate_uia_pid(focused.pid)?;
    match focused.is_password {
        Ok(false) => {}
        Ok(true) => {
            return Err(
                "BLOCKED_PASSWORD_FIELD: Typing into password fields is strictly forbidden."
                    .to_string(),
            );
        }
        Err(err) => {
            return Err(format!(
                "UIA_PASSWORD_STATE_UNAVAILABLE: Focused UIA CachedIsPassword unavailable (fail-closed): {err}"
            ));
        }
    }
    // Re-verify foreground and hwndFocus immediately after cross-process UIA RPC to close TOCTOU window.
    if !is_target_foreground(target_hwnd) {
        return Err(
            "FOREGROUND_CHANGED_BEFORE_SEND: Target window lost foreground focus after UIA verification."
                .to_string(),
        );
    }
    let hwnd_focus_after = query_gui_focus_hwnd().map_err(|err| {
        format!(
            "GUI_THREAD_INFO_UNAVAILABLE: GetGUIThreadInfo failed after UIA verification (fail-closed): {err}"
        )
    })?;
    if hwnd_focus_after != hwnd_focus {
        return Err(format!(
            "FOREGROUND_CHANGED_BEFORE_SEND: Focused HWND changed from 0x{hwnd_focus:x} to 0x{hwnd_focus_after:x} during UIA verification."
        ));
    }
    Ok(())
}

unsafe fn is_hwnd_owned_by_target(target_hwnd: HWND, candidate_hwnd: HWND) -> bool {
    candidate_hwnd == target_hwnd
        || IsChild(target_hwnd, candidate_hwnd).as_bool()
        || GetAncestor(candidate_hwnd, GA_ROOT) == target_hwnd
}

pub(crate) fn verify_point_hwnds_safety(
    root_under_pt: HWND,
    under_pt: HWND,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let (_, self_rid) = get_self_pid_and_integrity_cached();
    gate_point_hwnds_with(
        root_under_pt.0 as usize,
        under_pt.0 as usize,
        x,
        y,
        |root| check_hwnd_safety_gate_with_snapshot(HWND(root as *mut c_void)),
        |child, (self_set_pids, exe_by_pid)| {
            check_hwnd_with_existing_snapshot(
                HWND(child as *mut c_void),
                self_rid,
                self_set_pids,
                exe_by_pid,
            )
        },
    )
}

pub(crate) fn verify_keyboard_send_safety(
    target_hwnd: HWND,
    is_foreground: unsafe fn(HWND) -> bool,
) -> Result<(), String> {
    let (_, self_rid) = get_self_pid_and_integrity_cached();
    let (self_set_pids, exe_by_pid) = check_hwnd_safety_gate_with_snapshot(target_hwnd)?;
    verify_keyboard_gate_with(
        target_hwnd.0 as usize,
        |hwnd_val| unsafe { is_foreground(HWND(hwnd_val as *mut c_void)) },
        |target_val, candidate_val| unsafe {
            is_hwnd_owned_by_target(
                HWND(target_val as *mut c_void),
                HWND(candidate_val as *mut c_void),
            )
        },
        || unsafe {
            let mut gui_info = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            GetGUIThreadInfo(0, &mut gui_info).map_err(|e| e.to_string())?;
            Ok(gui_info.hwndFocus.0 as usize)
        },
        |focus_hwnd_val| {
            check_hwnd_with_existing_snapshot(
                HWND(focus_hwnd_val as *mut c_void),
                self_rid,
                &self_set_pids,
                &exe_by_pid,
            )
        },
        || {
            with_thread_uia(|session| unsafe {
                let (uia, focus_cache_req) = session.focus_refs();
                let focused = uia
                    .GetFocusedElementBuildCache(focus_cache_req)
                    .map_err(|e| format!("GetFocusedElementBuildCache failed: {e}"))?;
                let pid = focused.CachedProcessId().map_err(|e| e.to_string());
                let is_password = focused
                    .CachedIsPassword()
                    .map(|b| b.as_bool())
                    .map_err(|e| e.to_string());
                let native_hwnd = focused
                    .CachedNativeWindowHandle()
                    .ok()
                    .map(|h| h.0 as usize)
                    .filter(|&h| h != 0);
                Ok(FocusedUiaProbe {
                    pid,
                    is_password,
                    native_hwnd,
                })
            })
        },
        |pid_res| {
            let pid = pid_res.map_err(|e| {
                format!("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: {e}")
            })?;
            let mut pid_gate = UiaPidGate::new(&self_set_pids, &exe_by_pid, self_rid);
            pid_gate.verify_elem_pid(Ok(pid))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn point_gate_checks_both_root_and_distinct_child_and_blocks_disallowed_child() {
        let mut root_checked = None;
        let mut child_checked = None;
        gate_point_hwnds_with(
            0x100,
            0x100,
            10,
            20,
            |root| {
                root_checked = Some(root);
                Ok("snap")
            },
            |child, _| {
                child_checked = Some(child);
                Ok(())
            },
        )
        .expect("same root and child should pass with single gate call");
        assert_eq!(root_checked, Some(0x100));
        assert_eq!(child_checked, None);

        let mut pair_root = None;
        let mut pair_child = None;
        gate_point_hwnds_with(
            0x100,
            0x200,
            30,
            40,
            |root| {
                pair_root = Some(root);
                Ok(42usize)
            },
            |child, snap| {
                assert_eq!(*snap, 42);
                pair_child = Some(child);
                Ok(())
            },
        )
        .expect("allowed root and allowed child should pass reusing snapshot");
        assert_eq!(pair_root, Some(0x100));
        assert_eq!(pair_child, Some(0x200));

        let err = gate_point_hwnds_with(
            0x100,
            0x200,
            30,
            40,
            |_| Ok(()),
            |child, _| {
                assert_eq!(child, 0x200);
                Err("Gate1_ProtectedVaultBlacklist: keepassxc.exe".to_string())
            },
        )
        .expect_err("blocked cross-process child HWND must be refused");
        assert!(err.contains("Two-hop barrier blocked child HWND 0x200"));
        assert!(err.contains("keepassxc.exe"));

        let mut child_called = false;
        let root_err = gate_point_hwnds_with(
            0x100,
            0x200,
            30,
            40,
            |_| Err::<(), String>("Gate2_SelfSetRecursionGuard".to_string()),
            |_, _| {
                child_called = true;
                Ok(())
            },
        )
        .expect_err("blocked root must short-circuit before child");
        assert!(root_err.contains("Two-hop barrier blocked input at (30,40)"));
        assert!(!child_called);
    }

    #[test]
    fn keyboard_gate_allows_normal_non_password_element_and_rechecks_foreground_after_uia() {
        for gui_focus in [0usize, 0x100usize] {
            let mut fg_checks = 0usize;
            let mut gui_queries = 0usize;
            let mut focus_hwnd_checked = false;
            let mut pid_checked = None;
            let res = verify_keyboard_gate_with(
                0x100,
                |_| {
                    fg_checks += 1;
                    true
                },
                |target, candidate| candidate == target,
                || {
                    gui_queries += 1;
                    Ok(gui_focus)
                },
                |_| {
                    focus_hwnd_checked = true;
                    Ok(())
                },
                || {
                    Ok(FocusedUiaProbe {
                        pid: Ok(1234),
                        is_password: Ok(false),
                        native_hwnd: None,
                    })
                },
                |pid| {
                    pid_checked = Some(pid?);
                    Ok(())
                },
            );
            assert!(
                res.is_ok(),
                "normal non-password focus should pass: {res:?}"
            );
            assert!(!focus_hwnd_checked);
            assert_eq!(pid_checked, Some(1234));
            assert_eq!(
                fg_checks, 2,
                "foreground must be checked before and after UIA"
            );
            assert_eq!(gui_queries, 2, "hwndFocus must be re-queried after UIA");
        }
    }

    #[test]
    fn keyboard_gate_distinguishes_password_field_from_uia_com_failures() {
        let err_pwd = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(true),
                    native_hwnd: Some(0x100),
                })
            },
            |_| Ok(()),
        )
        .expect_err("password field must be blocked");
        assert!(err_pwd.contains("BLOCKED_PASSWORD_FIELD"));

        let err_focus_com = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || Err("E_FAIL".to_string()),
            |_| Ok(()),
        )
        .expect_err("GetFocusedElementBuildCache COM failure must fail closed");
        assert!(err_focus_com.contains("UIA_FOCUSED_ELEMENT_UNAVAILABLE"));
        assert!(!err_focus_com.contains("BLOCKED_PASSWORD_FIELD"));
        assert!(err_focus_com.contains("E_FAIL"));

        let err_is_pwd_com = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Err("UIA_E_ELEMENTNOTAVAILABLE".to_string()),
                    native_hwnd: None,
                })
            },
            |_| Ok(()),
        )
        .expect_err("CachedIsPassword COM failure must fail closed");
        assert!(err_is_pwd_com.contains("UIA_PASSWORD_STATE_UNAVAILABLE"));
        assert!(!err_is_pwd_com.contains("BLOCKED_PASSWORD_FIELD"));
        assert!(err_is_pwd_com.contains("UIA_E_ELEMENTNOTAVAILABLE"));
    }

    #[test]
    fn keyboard_gate_blocks_disallowed_focused_pid_and_pid_com_error() {
        let self_set = vec![777_777u32];
        let mut exe_by_pid = HashMap::new();
        exe_by_pid.insert(777_777, "notepad.exe".to_string());

        let err_self_pid = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(777_777),
                    is_password: Ok(false),
                    native_hwnd: None,
                })
            },
            |pid_res| {
                let pid = pid_res.map_err(|e| {
                    format!("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: {e}")
                })?;
                let mut gate = UiaPidGate::new(&self_set, &exe_by_pid, 0x2000);
                gate.verify_elem_pid(Ok(pid))
            },
        )
        .expect_err("SelfSet focused PID must be blocked by UiaPidGate");
        assert!(!err_self_pid.is_empty());

        let err_pid_com = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Err("E_ACCESSDENIED".to_string()),
                    is_password: Ok(false),
                    native_hwnd: None,
                })
            },
            |pid_res| {
                let pid = pid_res.map_err(|e| {
                    format!("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: {e}")
                })?;
                let mut gate = UiaPidGate::new(&self_set, &exe_by_pid, 0x2000);
                gate.verify_elem_pid(Ok(pid))
            },
        )
        .expect_err("CachedProcessId COM failure must fail closed");
        assert!(err_pid_com.contains("Gate4_UiaProcessIdUnavailable"));
    }

    #[test]
    fn keyboard_gate_blocks_foreign_focus_hwnd_and_post_uia_toctou_drift() {
        let mut uia_called = false;
        let err_foreign_focus = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |target, candidate| candidate == target,
            || Ok(0x999),
            |_| Ok(()),
            || {
                uia_called = true;
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: None,
                })
            },
            |_| Ok(()),
        )
        .expect_err("hwndFocus belonging to another window must be rejected");
        assert!(err_foreign_focus.contains("FOREGROUND_CHANGED_BEFORE_SEND"));
        assert!(err_foreign_focus.contains("0x999"));
        assert!(!uia_called);

        let err_foreign_native = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |target, candidate| candidate == target,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: Some(0x888),
                })
            },
            |_| Ok(()),
        )
        .expect_err("foreign UIA native_hwnd must be rejected");
        assert!(err_foreign_native.contains("FOREGROUND_CHANGED_BEFORE_SEND"));
        assert!(err_foreign_native.contains("0x888"));

        let mut fg_calls = 0usize;
        let err_fg_lost_after_uia = verify_keyboard_gate_with(
            0x100,
            |_| {
                fg_calls += 1;
                fg_calls == 1
            },
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: Some(0x100),
                })
            },
            |_| Ok(()),
        )
        .expect_err("foreground lost during UIA RPC must be rejected");
        assert!(err_fg_lost_after_uia.contains("FOREGROUND_CHANGED_BEFORE_SEND"));
        assert_eq!(fg_calls, 2);

        let mut gui_calls = 0usize;
        let err_focus_changed_after_uia = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t || c == 0x101,
            || {
                gui_calls += 1;
                Ok(if gui_calls == 1 { 0x100 } else { 0x101 })
            },
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: Some(0x100),
                })
            },
            |_| Ok(()),
        )
        .expect_err("hwndFocus change during UIA RPC must be rejected");
        assert!(err_focus_changed_after_uia.contains("FOREGROUND_CHANGED_BEFORE_SEND"));
        assert!(err_focus_changed_after_uia.contains("0x101"));
    }

    #[test]
    fn keyboard_gate_blocks_gui_thread_info_error_blocked_child_hwnd_and_lost_foreground() {
        let err_fg = verify_keyboard_gate_with(
            0x100,
            |_| false,
            |t, c| c == t,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: None,
                })
            },
            |_| Ok(()),
        )
        .expect_err("lost foreground focus must be rejected");
        assert!(err_fg.contains("FOREGROUND_CHANGED_BEFORE_SEND"));

        let err_gui = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |t, c| c == t,
            || Err("ERROR_ACCESS_DENIED".to_string()),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: None,
                })
            },
            |_| Ok(()),
        )
        .expect_err("GetGUIThreadInfo failure must fail closed");
        assert!(err_gui.contains("GUI_THREAD_INFO_UNAVAILABLE"));

        let mut uia_called = false;
        let err_child_focus = verify_keyboard_gate_with(
            0x100,
            |_| true,
            |_, _| true,
            || Ok(0x300),
            |h| {
                assert_eq!(h, 0x300);
                Err("Gate3_UipiHigherIntegrity".to_string())
            },
            || {
                uia_called = true;
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                    native_hwnd: None,
                })
            },
            |_| Ok(()),
        )
        .expect_err("blocked owned child hwndFocus must be refused before UIA check");
        assert!(err_child_focus.contains("Blocked focused child HWND 0x300"));
        assert!(err_child_focus.contains("Gate3_UipiHigherIntegrity"));
        assert!(!uia_called);
    }
}
