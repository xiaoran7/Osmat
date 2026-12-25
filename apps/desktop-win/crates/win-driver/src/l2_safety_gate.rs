// Author: Tanner
// Osmat — Fail-Closed L2 Keyboard & Point Pre-Input Safety Gate

use crate::safety_gate::get_self_pid_and_integrity_cached;
use crate::uia_and_capture::{
    check_hwnd_safety_gate_with_snapshot, check_hwnd_with_existing_snapshot, with_thread_uia,
};
use crate::uia_pid_gate::UiaPidGate;
use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GetGUIThreadInfo, GUITHREADINFO};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FocusedUiaProbe {
    pub pid: Result<i32, String>,
    pub is_password: Result<bool, String>,
}

pub(crate) fn gate_point_hwnds_with<FGate>(
    root_under_pt: usize,
    under_pt: usize,
    x: i32,
    y: i32,
    mut gate_hwnd: FGate,
) -> Result<(), String>
where
    FGate: FnMut(usize) -> Result<(), String>,
{
    gate_hwnd(root_under_pt)
        .map_err(|reason| format!("Two-hop barrier blocked input at ({x},{y}): {reason}"))?;
    if under_pt != root_under_pt {
        gate_hwnd(under_pt).map_err(|reason| {
            format!("Two-hop barrier blocked child HWND 0x{under_pt:x} at ({x},{y}): {reason}")
        })?;
    }
    Ok(())
}

pub(crate) fn verify_keyboard_gate_with<
    FForeground,
    FGuiFocus,
    FFocusHwndGate,
    FUiaFocus,
    FPidGate,
>(
    target_hwnd: usize,
    mut is_target_foreground: FForeground,
    mut query_gui_focus_hwnd: FGuiFocus,
    mut gate_focus_hwnd: FFocusHwndGate,
    mut query_focused_uia: FUiaFocus,
    mut gate_uia_pid: FPidGate,
) -> Result<(), String>
where
    FForeground: FnMut(usize) -> bool,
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
    if hwnd_focus != 0 && hwnd_focus != target_hwnd {
        gate_focus_hwnd(hwnd_focus).map_err(|reason| {
            format!("Blocked focused child HWND 0x{hwnd_focus:x} before SendInput: {reason}")
        })?;
    }
    let focused = query_focused_uia().map_err(|err| {
        format!("BLOCKED_PASSWORD_FIELD: Focused UIA element unavailable (fail-closed): {err}")
    })?;
    gate_uia_pid(focused.pid)?;
    match focused.is_password {
        Ok(false) => Ok(()),
        Ok(true) => Err(
            "BLOCKED_PASSWORD_FIELD: Typing into password fields is strictly forbidden."
                .to_string(),
        ),
        Err(err) => Err(format!(
            "BLOCKED_PASSWORD_FIELD: Focused UIA CachedIsPassword unavailable (fail-closed): {err}"
        )),
    }
}

pub(crate) fn verify_point_hwnds_safety(
    root_under_pt: HWND,
    under_pt: HWND,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let (_, self_rid) = get_self_pid_and_integrity_cached();
    let mut snapshot: Option<(Vec<u32>, HashMap<u32, String>)> = None;
    gate_point_hwnds_with(
        root_under_pt.0 as usize,
        under_pt.0 as usize,
        x,
        y,
        |hwnd_val| {
            let hwnd = HWND(hwnd_val as *mut c_void);
            if let Some((ref self_set_pids, ref exe_by_pid)) = snapshot {
                check_hwnd_with_existing_snapshot(hwnd, self_rid, self_set_pids, exe_by_pid)
            } else {
                let snap = check_hwnd_safety_gate_with_snapshot(hwnd)?;
                snapshot = Some(snap);
                Ok(())
            }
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
                let (uia, _walker, cache_req) = session.refs();
                let focused = uia
                    .GetFocusedElementBuildCache(cache_req)
                    .map_err(|e| format!("GetFocusedElementBuildCache failed: {e}"))?;
                let pid = focused.CachedProcessId().map_err(|e| e.to_string());
                let is_password = focused
                    .CachedIsPassword()
                    .map(|b| b.as_bool())
                    .map_err(|e| e.to_string());
                Ok(FocusedUiaProbe { pid, is_password })
            })
        },
        |pid_res| {
            let pid = pid_res
                .map_err(|e| format!("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: {e}"))?;
            let mut pid_gate = UiaPidGate::new(&self_set_pids, &exe_by_pid, self_rid);
            pid_gate.verify_elem_pid(Ok(pid))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn point_gate_checks_both_root_and_distinct_child_and_blocks_disallowed_child() {
        let mut checked = Vec::new();
        gate_point_hwnds_with(0x100, 0x100, 10, 20, |h| {
            checked.push(h);
            Ok(())
        })
        .expect("same root and child should pass with single gate call");
        assert_eq!(checked, vec![0x100]);

        let mut checked_pair = Vec::new();
        gate_point_hwnds_with(0x100, 0x200, 30, 40, |h| {
            checked_pair.push(h);
            Ok(())
        })
        .expect("allowed root and allowed child should pass");
        assert_eq!(checked_pair, vec![0x100, 0x200]);

        let err = gate_point_hwnds_with(0x100, 0x200, 30, 40, |h| {
            if h == 0x200 {
                Err("Gate1_ProtectedVaultBlacklist: keepassxc.exe".to_string())
            } else {
                Ok(())
            }
        })
        .expect_err("blocked cross-process child HWND must be refused");
        assert!(err.contains("Two-hop barrier blocked child HWND 0x200"));
        assert!(err.contains("keepassxc.exe"));

        let mut child_called = false;
        let root_err = gate_point_hwnds_with(0x100, 0x200, 30, 40, |h| {
            if h == 0x200 {
                child_called = true;
            }
            Err("Gate2_SelfSetRecursionGuard".to_string())
        })
        .expect_err("blocked root must short-circuit before child");
        assert!(root_err.contains("Two-hop barrier blocked input at (30,40)"));
        assert!(!child_called);
    }

    #[test]
    fn keyboard_gate_allows_normal_non_password_element_and_skips_same_or_null_focus_hwnd() {
        for gui_focus in [0usize, 0x100usize] {
            let mut focus_hwnd_checked = false;
            let mut pid_checked = None;
            let res = verify_keyboard_gate_with(
                0x100,
                |_| true,
                || Ok(gui_focus),
                |_| {
                    focus_hwnd_checked = true;
                    Ok(())
                },
                || {
                    Ok(FocusedUiaProbe {
                        pid: Ok(1234),
                        is_password: Ok(false),
                    })
                },
                |pid| {
                    pid_checked = Some(pid?);
                    Ok(())
                },
            );
            assert!(res.is_ok(), "normal non-password focus should pass: {res:?}");
            assert!(!focus_hwnd_checked);
            assert_eq!(pid_checked, Some(1234));
        }
    }

    #[test]
    fn keyboard_gate_blocks_password_field_and_uia_com_failures_fail_closed() {
        let err_pwd = verify_keyboard_gate_with(
            0x100,
            |_| true,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(true),
                })
            },
            |_| Ok(()),
        )
        .expect_err("password field must be blocked");
        assert!(err_pwd.contains("BLOCKED_PASSWORD_FIELD"));

        let err_focus_com = verify_keyboard_gate_with(
            0x100,
            |_| true,
            || Ok(0x100),
            |_| Ok(()),
            || Err("E_FAIL".to_string()),
            |_| Ok(()),
        )
        .expect_err("GetFocusedElementBuildCache COM failure must fail closed");
        assert!(err_focus_com.contains("BLOCKED_PASSWORD_FIELD"));
        assert!(err_focus_com.contains("E_FAIL"));

        let err_is_pwd_com = verify_keyboard_gate_with(
            0x100,
            |_| true,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Err("UIA_E_ELEMENTNOTAVAILABLE".to_string()),
                })
            },
            |_| Ok(()),
        )
        .expect_err("CachedIsPassword COM failure must fail closed");
        assert!(err_is_pwd_com.contains("BLOCKED_PASSWORD_FIELD"));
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
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(777_777),
                    is_password: Ok(false),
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
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Err("E_ACCESSDENIED".to_string()),
                    is_password: Ok(false),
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
    fn keyboard_gate_blocks_gui_thread_info_error_blocked_child_hwnd_and_lost_foreground() {
        let err_fg = verify_keyboard_gate_with(
            0x100,
            |_| false,
            || Ok(0x100),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
                })
            },
            |_| Ok(()),
        )
        .expect_err("lost foreground focus must be rejected");
        assert!(err_fg.contains("FOREGROUND_CHANGED_BEFORE_SEND"));

        let err_gui = verify_keyboard_gate_with(
            0x100,
            |_| true,
            || Err("ERROR_ACCESS_DENIED".to_string()),
            |_| Ok(()),
            || {
                Ok(FocusedUiaProbe {
                    pid: Ok(1234),
                    is_password: Ok(false),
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
                })
            },
            |_| Ok(()),
        )
        .expect_err("blocked distinct hwndFocus must be refused before UIA check");
        assert!(err_child_focus.contains("Blocked focused child HWND 0x300"));
        assert!(err_child_focus.contains("Gate3_UipiHigherIntegrity"));
        assert!(!uia_called);
    }
}
