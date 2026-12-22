// Author: Tanner
// Osmat v0.5.0 (M2) — Non-Focus-Stealing Window Enumeration & IUIAutomation Tree Inspection

use crate::safety_gate::{
    collect_self_set_and_exe_map, evaluate_window_gate,
    extract_exe_basename_lower, get_process_integrity, get_self_pid_and_integrity_cached,
};
pub use crate::window_capture::{
    capture_window_printwindow, two_hop_barrier_probe, DesktopPrintWindowResult,
};
use serde::Serialize;
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use windows::core::{Interface, BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, HWND, LPARAM, RECT, RPC_E_CHANGED_MODE, S_FALSE, S_OK,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationTreeWalker, IUIAutomationValuePattern, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_E_ELEMENTNOTAVAILABLE,
    UIA_InvokePatternId, UIA_IsPasswordPropertyId, UIA_NamePropertyId, UIA_ProcessIdPropertyId,
    UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValuePatternId, UIA_ValueValuePropertyId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, GetClassNameW, GetForegroundWindow, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, InternalGetWindowText,
    IsWindow, IsWindowVisible,
};

static UIA_EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRectInfo {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDesktopWindowInfo {
    pub hwnd: usize,
    pub pid: u32,
    pub exe_name: String,
    pub class_name: String,
    pub normalized_class: String,
    pub title: String,
    pub rect: WindowRectInfo,
    pub integrity_level: String,
    pub in_self_set: bool,
    pub is_protected_blacklisted: bool,
    pub gate_allowed: bool,
    pub selected_route: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaNodeRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUiaNodeSummary {
    pub ref_id: String,
    pub epoch: u64,
    pub name: String,
    pub control_type: String,
    pub automation_id: String,
    pub rect: UiaNodeRect,
    pub supports_invoke: bool,
    pub supports_value: bool,
    pub is_password: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUiaInspectionResult {
    pub ok: bool,
    pub hwnd: usize,
    pub epoch: u64,
    pub foreground_unchanged: bool,
    pub node_count: usize,
    pub nodes: Vec<DesktopUiaNodeSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub(crate) fn query_process_exe_name(pid: u32) -> String {
    if pid == 0 {
        return "System".to_string();
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return "unknown.exe".to_string();
        };
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || size == 0 {
            return "unknown.exe".to_string();
        }
        extract_exe_basename_lower(&String::from_utf16_lossy(&buf[..size as usize]))
    }
}

pub(crate) fn resolve_target_integrity(pid: u32) -> (String, u32) {
    match get_process_integrity(pid) {
        Some((lbl, rid)) => (lbl.to_string(), rid),
        None => ("Unknown".to_string(), u32::MAX),
    }
}

fn read_hwnd_class_name(hwnd: HWND) -> String {
    unsafe {
        let mut class_buf = [0u16; 256];
        let class_len = GetClassNameW(hwnd, &mut class_buf);
        if class_len > 0 {
            String::from_utf16_lossy(&class_buf[..class_len as usize])
        } else {
            String::new()
        }
    }
}

/// Null-terminated UTF-16 `"Windows.UI.Core.CoreWindow"` for `FindWindowExW`.
const CORE_WINDOW_CLASS_W: &[u16] = &[
    b'W' as u16, b'i' as u16, b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16, b's' as u16,
    b'.' as u16, b'U' as u16, b'I' as u16, b'.' as u16, b'C' as u16, b'o' as u16, b'r' as u16,
    b'e' as u16, b'.' as u16, b'C' as u16, b'o' as u16, b'r' as u16, b'e' as u16, b'W' as u16,
    b'i' as u16, b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16, 0,
];

fn collect_uwp_hosted_child_hwnds(parent_hwnd: HWND) -> Vec<(u32, String)> {
    let mut hosted = Vec::new();
    let mut seen_hwnds = Vec::new();
    unsafe {
        // 1. Explicitly inspect child `Windows.UI.Core.CoreWindow` HWNDs via `FindWindowExW`.
        let mut child_after: Option<HWND> = None;
        for _ in 0..64 {
            let Ok(child) = FindWindowExW(
                Some(parent_hwnd),
                child_after,
                PCWSTR(CORE_WINDOW_CLASS_W.as_ptr()),
                PCWSTR::null(),
            ) else {
                break;
            };
            if child.0.is_null() || seen_hwnds.contains(&(child.0 as usize)) {
                break;
            }
            seen_hwnds.push(child.0 as usize);
            let mut cpid: u32 = 0;
            GetWindowThreadProcessId(child, Some(&mut cpid));
            if cpid != 0 {
                hosted.push((cpid, "Windows.UI.Core.CoreWindow".to_string()));
            }
            child_after = Some(child);
        }

        // 2. Also scan any other direct child HWNDs hosted under `ApplicationFrameWindow`.
        let mut any_after: Option<HWND> = None;
        for _ in 0..64 {
            let Ok(child) = FindWindowExW(
                Some(parent_hwnd),
                any_after,
                PCWSTR::null(),
                PCWSTR::null(),
            ) else {
                break;
            };
            if child.0.is_null() {
                break;
            }
            if !seen_hwnds.contains(&(child.0 as usize)) {
                seen_hwnds.push(child.0 as usize);
                let mut cpid: u32 = 0;
                GetWindowThreadProcessId(child, Some(&mut cpid));
                if cpid != 0 {
                    hosted.push((cpid, read_hwnd_class_name(child)));
                }
            }
            any_after = Some(child);
        }
    }
    hosted
}

struct EnumCtx {
    self_pid: u32,
    self_rid: u32,
    self_set_pids: Vec<u32>,
    exe_by_pid: HashMap<u32, String>,
    integrity_by_pid: HashMap<u32, (String, u32)>,
    out: Vec<LiveDesktopWindowInfo>,
}

fn build_window_info(hwnd: HWND, ctx: &mut EnumCtx) -> Option<LiveDesktopWindowInfo> {
    unsafe {
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return None;
        }
        let width_i64 = (rect.right as i64) - (rect.left as i64);
        let height_i64 = (rect.bottom as i64) - (rect.top as i64);
        if width_i64 <= 0 || height_i64 <= 0 || width_i64 > i32::MAX as i64 || height_i64 > i32::MAX as i64 {
            return None;
        }
        let (width, height) = (width_i64 as i32, height_i64 as i32);

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));

        let mut title_buf = [0u16; 512];
        // Avoid GetWindowTextLengthW / GetWindowTextW on self-process windows because Win32 sends
        // synchronous WM_GETTEXT across threads for same-process HWNDs; InternalGetWindowText reads kernel tagWND directly.
        let title_len = if pid == ctx.self_pid {
            InternalGetWindowText(hwnd, &mut title_buf)
        } else {
            if GetWindowTextLengthW(hwnd) <= 0 {
                return None;
            }
            GetWindowTextW(hwnd, &mut title_buf)
        };
        if title_len <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&title_buf[..title_len as usize])
            .trim()
            .to_string();
        if title.is_empty() {
            return None;
        }

        let class_name = read_hwnd_class_name(hwnd);
        let mut exe_name = ctx
            .exe_by_pid
            .entry(pid)
            .or_insert_with(|| query_process_exe_name(pid))
            .clone();
        let (mut integrity_level, target_rid) = ctx
            .integrity_by_pid
            .entry(pid)
            .or_insert_with(|| resolve_target_integrity(pid))
            .clone();
        let mut gate = evaluate_window_gate(
            &exe_name,
            &class_name,
            pid,
            target_rid,
            ctx.self_rid,
            &ctx.self_set_pids,
        );

        if class_name == "ApplicationFrameWindow" && gate.gate_allowed {
            let outer_pid = pid;
            for (child_pid, child_class) in collect_uwp_hosted_child_hwnds(hwnd) {
                let child_exe = ctx
                    .exe_by_pid
                    .entry(child_pid)
                    .or_insert_with(|| query_process_exe_name(child_pid))
                    .clone();
                let (child_lbl, child_rid) = ctx
                    .integrity_by_pid
                    .entry(child_pid)
                    .or_insert_with(|| resolve_target_integrity(child_pid))
                    .clone();
                let child_gate = evaluate_window_gate(
                    &child_exe,
                    &child_class,
                    child_pid,
                    child_rid,
                    ctx.self_rid,
                    &ctx.self_set_pids,
                );
                if !child_gate.gate_allowed {
                    pid = child_pid;
                    exe_name = child_exe;
                    integrity_level = child_lbl;
                    gate = child_gate;
                    break;
                }
                if child_pid != outer_pid && child_class == "Windows.UI.Core.CoreWindow" {
                    pid = child_pid;
                    exe_name = child_exe;
                    integrity_level = child_lbl;
                    gate = child_gate;
                }
            }
        }

        Some(LiveDesktopWindowInfo {
            hwnd: hwnd.0 as usize,
            pid,
            exe_name,
            class_name,
            normalized_class: gate.normalized_class,
            title,
            rect: WindowRectInfo {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                width,
                height,
            },
            integrity_level,
            in_self_set: gate.in_self_set,
            is_protected_blacklisted: gate.is_protected_blacklisted,
            gate_allowed: gate.gate_allowed,
            selected_route: gate.selected_route,
            blocked_reason: gate.blocked_reason,
        })
    }
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let ctx = unsafe { &mut *(lparam.0 as *mut EnumCtx) };
        if unsafe { IsWindowVisible(hwnd).as_bool() } {
            if let Some(info) = build_window_info(hwnd, ctx) {
                ctx.out.push(info);
            }
        }
        BOOL(1)
    }))
    .unwrap_or(BOOL(0))
}

pub fn list_desktop_windows() -> Vec<LiveDesktopWindowInfo> {
    let (self_pid, self_rid) = get_self_pid_and_integrity_cached();
    let (self_set_pids, exe_by_pid) = collect_self_set_and_exe_map();
    let mut ctx = EnumCtx {
        self_pid,
        self_rid,
        self_set_pids,
        exe_by_pid,
        integrity_by_pid: HashMap::with_capacity(32),
        out: Vec::with_capacity(32),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_windows_proc), LPARAM(&mut ctx as *mut EnumCtx as isize));
    }
    ctx.out
}

pub(crate) fn check_hwnd_safety_gate(hwnd: HWND) -> Result<(), String> {
    check_hwnd_safety_gate_with_snapshot(hwnd).map(|_| ())
}

pub(crate) fn check_hwnd_safety_gate_with_snapshot(
    hwnd: HWND,
) -> Result<(Vec<u32>, HashMap<u32, String>), String> {
    crate::desktop_session::DesktopSession::current().require_ready()?;
    if hwnd.0.is_null() {
        return Err("HWND 0x0 is not a valid live window".to_string());
    }
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err(format!("HWND 0x{:x} is not a valid live window", hwnd.0 as usize));
        }
        let (_, self_rid) = get_self_pid_and_integrity_cached();
        let (self_set_pids, exe_by_pid) = collect_self_set_and_exe_map();
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let exe_name = exe_by_pid
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| query_process_exe_name(pid));
        let class_name = read_hwnd_class_name(hwnd);
        let (_, target_rid) = resolve_target_integrity(pid);
        let gate = evaluate_window_gate(&exe_name, &class_name, pid, target_rid, self_rid, &self_set_pids);
        if !gate.gate_allowed {
            return Err(gate
                .blocked_reason
                .unwrap_or_else(|| "Blocked by 11-stage safety gate".to_string()));
        }
        if class_name == "ApplicationFrameWindow" {
            for (child_pid, child_class) in collect_uwp_hosted_child_hwnds(hwnd) {
                let child_exe = exe_by_pid
                    .get(&child_pid)
                    .cloned()
                    .unwrap_or_else(|| query_process_exe_name(child_pid));
                let (_, child_rid) = resolve_target_integrity(child_pid);
                let child_gate = evaluate_window_gate(
                    &child_exe,
                    &child_class,
                    child_pid,
                    child_rid,
                    self_rid,
                    &self_set_pids,
                );
                if !child_gate.gate_allowed {
                    return Err(child_gate
                        .blocked_reason
                        .unwrap_or_else(|| "Blocked hosted CoreWindow by safety gate".to_string()));
                }
            }
        }
        Ok((self_set_pids, exe_by_pid))
    }
}

fn uia_control_type_label(id: i32) -> String {
    match id {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50037 => "TitleBar",
        _ => return format!("ControlType({id})"),
    }
    .to_string()
}

struct ComInitRollback(bool);

impl Drop for ComInitRollback {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

pub(crate) struct CachedUiaSession {
    uia: Option<IUIAutomation>,
    walker: Option<IUIAutomationTreeWalker>,
    cache_req: Option<IUIAutomationCacheRequest>,
    needs_co_uninit: bool,
}

impl CachedUiaSession {
    pub(crate) fn refs(&self) -> (&IUIAutomation, &IUIAutomationTreeWalker, &IUIAutomationCacheRequest) {
        (
            self.uia.as_ref().expect("uia present"),
            self.walker.as_ref().expect("walker present"),
            self.cache_req.as_ref().expect("cache_req present"),
        )
    }
}

impl Drop for CachedUiaSession {
    fn drop(&mut self) {
        // Release COM interfaces strictly BEFORE balancing CoUninitialize on thread teardown.
        drop(self.cache_req.take());
        drop(self.walker.take());
        drop(self.uia.take());
        if self.needs_co_uninit {
            unsafe {
                CoUninitialize();
            }
            self.needs_co_uninit = false;
        }
    }
}

thread_local! {
    static THREAD_UIA: RefCell<Option<CachedUiaSession>> = const { RefCell::new(None) };
}

unsafe fn create_uia_session(needs_co_uninit: bool) -> Result<CachedUiaSession, String> {
    let mut rollback = ComInitRollback(needs_co_uninit);
    let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        .map_err(|e| format!("CoCreateInstance(CUIAutomation) failed: {e}"))?;
    let walker = uia
        .ControlViewWalker()
        .map_err(|e| format!("ControlViewWalker failed: {e}"))?;
    let cache_req = uia
        .CreateCacheRequest()
        .map_err(|e| format!("CreateCacheRequest failed: {e}"))?;
    for prop in [
        UIA_ProcessIdPropertyId,
        UIA_IsPasswordPropertyId,
        UIA_NamePropertyId,
        UIA_ControlTypePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_ValueValuePropertyId,
    ] {
        cache_req
            .AddProperty(prop)
            .map_err(|e| format!("CacheRequest::AddProperty failed: {e}"))?;
    }
    for pat in [UIA_InvokePatternId, UIA_TogglePatternId, UIA_SelectionItemPatternId, UIA_ValuePatternId] {
        cache_req
            .AddPattern(pat)
            .map_err(|e| format!("CacheRequest::AddPattern failed: {e}"))?;
    }
    rollback.0 = false;
    Ok(CachedUiaSession {
        uia: Some(uia),
        walker: Some(walker),
        cache_req: Some(cache_req),
        needs_co_uninit,
    })
}

pub(crate) fn with_thread_uia<R, F>(f: F) -> Result<R, String>
where
    F: FnOnce(&CachedUiaSession) -> Result<R, String>,
{
    THREAD_UIA.with(|cell| {
        let mut slot = cell.borrow_mut();
        if let Some(ref cached) = *slot {
            return f(cached);
        }
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr == RPC_E_CHANGED_MODE {
                // Foreign STA thread owns CoUninitialize(); release COM interfaces immediately instead of TLS caching.
                let transient = create_uia_session(false)?;
                let out = f(&transient);
                drop(transient);
                return out;
            }
            if hr != S_OK && hr != S_FALSE {
                return Err(format!("CoInitializeEx failed: {hr:?}"));
            }
            *slot = Some(create_uia_session(true)?);
        }
        f(slot.as_ref().expect("CachedUiaSession initialized"))
    })
}

pub fn inspect_window_uia(hwnd_val: usize, max_nodes: usize) -> DesktopUiaInspectionResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    let epoch = UIA_EPOCH_SEQ.fetch_add(1, Ordering::Relaxed);
    let (self_set_pids, exe_by_pid) = match check_hwnd_safety_gate_with_snapshot(hwnd) {
        Ok(snapshot) => snapshot,
        Err(reason) => {
            return DesktopUiaInspectionResult {
                ok: false,
                hwnd: hwnd_val,
                epoch,
                foreground_unchanged: true,
                node_count: 0,
                nodes: Vec::new(),
                error: Some(reason),
            };
        }
    };

    let (_, self_rid) = get_self_pid_and_integrity_cached();
    let cap = if max_nodes == 0 { 40 } else { max_nodes.min(200) };
    let fg_before = unsafe { GetForegroundWindow() };

    let walk_result = with_thread_uia(|session| unsafe {
        let (uia, walker, cache_req) = session.refs();
        let mut pid_gate_cache: HashMap<u32, Result<(), String>> = HashMap::with_capacity(4);
        let mut verify_elem_pid = |pid_res: windows::core::Result<i32>| -> Result<(), String> {
            let pid_i32 = pid_res
                .map_err(|e| format!("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: {e}"))?;
            if pid_i32 <= 0 {
                return Err("Gate4_UiaProcessIdInvalid: non-positive element ProcessId".to_string());
            }
            let elem_pid = pid_i32 as u32;
            pid_gate_cache
                .entry(elem_pid)
                .or_insert_with(|| {
                    let exe_name = exe_by_pid
                        .get(&elem_pid)
                        .cloned()
                        .unwrap_or_else(|| query_process_exe_name(elem_pid));
                    let (_, target_rid) = resolve_target_integrity(elem_pid);
                    let gate = evaluate_window_gate(
                        &exe_name,
                        "Windows.UI.Core.CoreWindow",
                        elem_pid,
                        target_rid,
                        self_rid,
                        &self_set_pids,
                    );
                    if gate.gate_allowed {
                        Ok(())
                    } else {
                        Err(gate.blocked_reason.unwrap_or_else(|| {
                            "Blocked by UIA CachedProcessId safety gate".to_string()
                        }))
                    }
                })
                .clone()
        };

        let root = uia
            .ElementFromHandleBuildCache(hwnd, cache_req)
            .map_err(|e| format!("ElementFromHandleBuildCache failed: {e}"))?;
        verify_elem_pid(root.CachedProcessId())?;

        // Bounded BFS with single-IPC CacheRequest per element: stops immediately at `cap`
        // instead of traversing thousands of descendants via uncached `FindAll(TreeScope_Descendants)`.
        let mut nodes = Vec::with_capacity(cap);
        let mut queue: VecDeque<IUIAutomationElement> = VecDeque::with_capacity(cap.min(64) + 1);
        queue.push_back(root);

        while let Some(parent) = queue.pop_front() {
            if nodes.len() >= cap {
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
                verify_elem_pid(child_pid_res)?;

                // Fail-closed: if CachedIsPassword fails over COM, treat field as password and redact.
                let is_password = child
                    .CachedIsPassword()
                    .map(|b| b.as_bool())
                    .unwrap_or(true);
                let name = if is_password {
                    "[REDACTED_PASSWORD_FIELD]".to_string()
                } else {
                    child
                        .CachedName()
                        .map(|b| b.to_string())
                        .unwrap_or_default()
                };
                let ctrl_id = child.CachedControlType().map(|c| c.0).unwrap_or(0);
                let automation_id = child
                    .CachedAutomationId()
                    .map(|b| b.to_string())
                    .unwrap_or_default();
                let r = child.CachedBoundingRectangle().unwrap_or_default();

                nodes.push(DesktopUiaNodeSummary {
                    ref_id: format!("@e{}", nodes.len() + 1),
                    epoch,
                    name,
                    control_type: uia_control_type_label(ctrl_id),
                    automation_id,
                    rect: UiaNodeRect {
                        left: r.left,
                        top: r.top,
                        width: ((r.right as i64) - (r.left as i64)).clamp(0, i32::MAX as i64) as i32,
                        height: ((r.bottom as i64) - (r.top as i64)).clamp(0, i32::MAX as i64) as i32,
                    },
                    supports_invoke: child.GetCachedPattern(UIA_InvokePatternId).is_ok()
                        || child.GetCachedPattern(UIA_TogglePatternId).is_ok()
                        || child.GetCachedPattern(UIA_SelectionItemPatternId).is_ok(),
                    supports_value: child.GetCachedPattern(UIA_ValuePatternId).is_ok(),
                    is_password,
                    value: if is_password { None } else {
                        child.GetCachedPattern(UIA_ValuePatternId).ok()
                            .and_then(|u| u.cast::<IUIAutomationValuePattern>().ok())
                            .and_then(|v| v.CachedValue().ok())
                            .map(|b| b.to_string().chars().take(200).collect::<String>())
                            .filter(|s| !s.is_empty())
                    },
                });

                if nodes.len() >= cap {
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
        Ok(nodes)
    });

    let fg_unchanged = unsafe { fg_before == GetForegroundWindow() };
    match walk_result {
        Ok(nodes) => DesktopUiaInspectionResult {
            ok: true,
            hwnd: hwnd_val,
            epoch,
            foreground_unchanged: fg_unchanged,
            node_count: nodes.len(),
            nodes,
            error: None,
        },
        Err(err) => DesktopUiaInspectionResult {
            ok: false,
            hwnd: hwnd_val,
            epoch,
            foreground_unchanged: fg_unchanged,
            node_count: 0,
            nodes: Vec::new(),
            error: Some(err),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;

    #[test]
    fn uia_session_handles_mta_and_sta_rpc_changed_mode_cleanly() {
        // 1. Fresh MTA thread initializes COM (S_OK) and balances CoUninitialize on thread exit.
        let mta = thread::spawn(|| with_thread_uia(|_| Ok(())))
            .join()
            .expect("mta join");
        assert!(mta.is_ok(), "MTA UIA init failed: {mta:?}");

        // 2. Pre-initialized STA thread triggers RPC_E_CHANGED_MODE without TLS caching or double-uninit.
        let sta = thread::spawn(|| unsafe {
            let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            assert!(hr == S_OK || hr == S_FALSE);
            let res = with_thread_uia(|_| Ok(()));
            THREAD_UIA.with(|cell| {
                assert!(cell.borrow().is_none(), "Foreign STA session must not be cached in TLS");
            });
            CoUninitialize();
            res
        })
        .join()
        .expect("sta join");
        assert!(sta.is_ok(), "STA RPC_E_CHANGED_MODE UIA init failed: {sta:?}");
    }

    #[test]
    fn inspect_uia_rejects_null_hwnd_fail_closed() {
        let res = inspect_window_uia(0, 10);
        assert!(!res.ok);
        assert_eq!(res.node_count, 0);
        assert!(res.error.is_some());
    }
}
