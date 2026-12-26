// Author: Tanner
// Osmat v0.5.0 (M2) — Per-Monitor DPI v2, TokenIntegrityLevel (UIPI), SelfSet & 11-Stage Window Gate

use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::size_of;
use std::sync::OnceLock;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{
    AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext, SetProcessDpiAwarenessContext,
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, DPI_AWARENESS_CONTEXT_SYSTEM_AWARE,
};

pub const PROTECTED_VAULT_BLACKLIST: &[&str] = &[
    "keepassxc.exe",
    "keepass.exe",
    "consent.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "credentialuibroker.exe",
    "smartscreen.exe",
    "enpass.exe",
    "dashlane.exe",
    "nordpass.exe",
    "protonpass.exe",
    "roboform.exe",
    "keeper.exe",
    "bioiso.exe",
    "ngciso.exe",
    "pinentry.exe",
    "pinentry-w32.exe",
    "git-credential-manager.exe",
    "ssh-askpass.exe",
    "msmpeng.exe",
    "securityhealthui.exe",
    "securityhealthsystray.exe",
];

const SHELL_AND_SYSTEM_ROOTS: &[&str] = &[
    "explorer.exe",
    "services.exe",
    "wininit.exe",
    "winlogon.exe",
    "svchost.exe",
    "smss.exe",
    "csrss.exe",
    "userinit.exe",
    "sihost.exe",
    "windowsterminal.exe",
    "openconsole.exe",
    "code.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
];

#[derive(Debug, Clone)]
pub struct SnapshotProcessRow {
    pub pid: u32,
    pub parent_pid: u32,
    pub exe_name: String,
}

#[derive(Debug, Clone)]
pub struct WindowGateDecision {
    pub is_protected_blacklisted: bool,
    pub in_self_set: bool,
    pub normalized_class: String,
    pub gate_allowed: bool,
    pub selected_route: String,
    pub blocked_reason: Option<String>,
}

pub fn init_per_monitor_dpi_v2() -> String {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let current = GetThreadDpiAwarenessContext();
        if AreDpiAwarenessContextsEqual(current, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            .as_bool()
        {
            "PerMonitorAwareV2".to_string()
        } else if AreDpiAwarenessContextsEqual(current, DPI_AWARENESS_CONTEXT_SYSTEM_AWARE)
            .as_bool()
        {
            "SystemAware".to_string()
        } else {
            "Unaware".to_string()
        }
    }
}

pub fn integrity_rid_to_label(rid: u32) -> &'static str {
    if rid >= 0x4000 {
        "System"
    } else if rid >= 0x3000 {
        "High"
    } else if rid >= 0x2000 {
        "Medium"
    } else if rid >= 0x1000 {
        "Low"
    } else {
        "Untrusted"
    }
}

#[repr(C, align(8))]
struct StackIntegrityBuf([u8; 128]);

pub fn get_self_pid_and_integrity_cached() -> (u32, u32) {
    static SELF_INFO: OnceLock<(u32, u32)> = OnceLock::new();
    *SELF_INFO.get_or_init(|| {
        let pid = unsafe { GetCurrentProcessId() };
        let rid = get_process_integrity(pid).map(|(_, r)| r).unwrap_or(0);
        (pid, rid)
    })
}

pub fn get_process_integrity(pid: u32) -> Option<(&'static str, u32)> {
    if pid == 0 || pid == 4 {
        return Some(("System", 0x4000));
    }
    unsafe {
        let Ok(proc_handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return None;
        };
        let mut token_handle = HANDLE::default();
        let token_res = OpenProcessToken(proc_handle, TOKEN_QUERY, &mut token_handle);
        let _ = CloseHandle(proc_handle);
        if token_res.is_err() || token_handle.is_invalid() {
            return None;
        }

        // Fast path: 128-byte aligned stack buffer avoids a 2nd syscall and heap Vec in 99.9% of cases.
        let mut stack_buf = StackIntegrityBuf([0u8; 128]);
        let mut heap_buf: Vec<u8>;
        let mut needed: u32 = stack_buf.0.len() as u32;
        let ptr: *const u8 = if GetTokenInformation(
            token_handle,
            TokenIntegrityLevel,
            Some(stack_buf.0.as_mut_ptr() as *mut _),
            needed,
            &mut needed,
        )
        .is_ok()
        {
            stack_buf.0.as_ptr()
        } else if needed > stack_buf.0.len() as u32 {
            heap_buf = vec![0u8; needed as usize];
            let info_res = GetTokenInformation(
                token_handle,
                TokenIntegrityLevel,
                Some(heap_buf.as_mut_ptr() as *mut _),
                needed,
                &mut needed,
            );
            if info_res.is_err() {
                let _ = CloseHandle(token_handle);
                return None;
            }
            heap_buf.as_ptr()
        } else {
            let _ = CloseHandle(token_handle);
            return None;
        };
        let _ = CloseHandle(token_handle);

        let tml = &*(ptr as *const TOKEN_MANDATORY_LABEL);
        let sid = tml.Label.Sid;
        let count_ptr = GetSidSubAuthorityCount(sid);
        let count = if count_ptr.is_null() {
            0
        } else {
            *count_ptr as u32
        };
        if count == 0 {
            return None;
        }
        let rid_ptr = GetSidSubAuthority(sid, count - 1);
        if rid_ptr.is_null() {
            return None;
        }
        let rid = *rid_ptr;
        Some((integrity_rid_to_label(rid), rid))
    }
}

pub fn take_process_snapshot() -> Vec<SnapshotProcessRow> {
    let mut rows = Vec::with_capacity(512);
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return rows;
        };
        if snap.is_invalid() {
            return rows;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe_name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                rows.push(SnapshotProcessRow {
                    pid: entry.th32ProcessID,
                    parent_pid: entry.th32ParentProcessID,
                    exe_name,
                });
                entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    rows
}

fn strip_exe_suffix_ascii(base: &str) -> &str {
    if base.len() > 4 && base.as_bytes()[base.len() - 4..].eq_ignore_ascii_case(b".exe") {
        &base[..base.len() - 4]
    } else {
        base
    }
}

pub fn is_osmat_self_exe(exe_path_or_name: &str) -> bool {
    let base = exe_basename_trimmed(exe_path_or_name);
    if base.is_empty() {
        return false;
    }
    let stripped = strip_exe_suffix_ascii(base);
    stripped.eq_ignore_ascii_case("osmat-desktop")
        || stripped.eq_ignore_ascii_case("osmat-win-driver")
}

pub(crate) fn parse_osmat_host_pid(raw: Option<&str>) -> Option<u32> {
    raw.and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&pid| pid > 4)
}

#[cfg(test)]
pub(crate) fn compute_self_set_from_map(
    current_pid: u32,
    by_pid: &HashMap<u32, (u32, String)>,
    children_map: &HashMap<u32, Vec<u32>>,
) -> Vec<u32> {
    compute_self_set_from_map_with_host(current_pid, None, by_pid, children_map)
}

pub(crate) fn compute_self_set_from_map_with_host(
    current_pid: u32,
    explicit_host_pid: Option<u32>,
    by_pid: &HashMap<u32, (u32, String)>,
    children_map: &HashMap<u32, Vec<u32>>,
) -> Vec<u32> {
    let mut self_set: HashSet<u32> = HashSet::with_capacity(16);
    self_set.insert(current_pid);

    let mut top_osmat_ancestor: Option<u32> = by_pid
        .get(&current_pid)
        .filter(|(_, exe)| is_osmat_self_exe(exe))
        .map(|_| current_pid);

    let mut cur = current_pid;
    let mut visited_up = HashSet::with_capacity(12);
    visited_up.insert(cur);
    while let Some(&(ppid, _)) = by_pid.get(&cur) {
        if ppid == 0 || ppid == 4 || !visited_up.insert(ppid) {
            break;
        }
        let Some((_, parent_exe_lower)) = by_pid.get(&ppid) else {
            break;
        };
        if SHELL_AND_SYSTEM_ROOTS.contains(&parent_exe_lower.as_str()) {
            break;
        }
        self_set.insert(ppid);
        if is_osmat_self_exe(parent_exe_lower) {
            top_osmat_ancestor = Some(ppid);
        }
        cur = ppid;
    }

    let mut queue = VecDeque::with_capacity(16);
    let mut queued = HashSet::with_capacity(16);
    let descend_root = top_osmat_ancestor.unwrap_or(cur);
    for seed in [descend_root, current_pid] {
        self_set.insert(seed);
        if queued.insert(seed) {
            queue.push_back(seed);
        }
    }

    if let Some(host_pid) = explicit_host_pid.filter(|&p| p > 4) {
        let host_allowed = by_pid
            .get(&host_pid)
            .map(|(_, exe_lower)| !SHELL_AND_SYSTEM_ROOTS.contains(&exe_lower.as_str()))
            .unwrap_or(true);
        if host_allowed {
            let mut hcur = host_pid;
            let mut host_top = host_pid;
            let mut host_visited = HashSet::with_capacity(8);
            host_visited.insert(hcur);
            while let Some(&(ppid, _)) = by_pid.get(&hcur) {
                if ppid == 0 || ppid == 4 || !host_visited.insert(ppid) {
                    break;
                }
                let Some((_, pexe)) = by_pid.get(&ppid) else {
                    break;
                };
                if SHELL_AND_SYSTEM_ROOTS.contains(&pexe.as_str()) {
                    break;
                }
                self_set.insert(ppid);
                host_top = ppid;
                hcur = ppid;
            }
            for seed in [host_top, host_pid] {
                self_set.insert(seed);
                if queued.insert(seed) {
                    queue.push_back(seed);
                }
            }
        }
    }

    for (&pid, (_, exe_lower)) in by_pid {
        if pid != 0 && is_osmat_self_exe(exe_lower) {
            self_set.insert(pid);
            if queued.insert(pid) {
                queue.push_back(pid);
            }
        }
    }

    while let Some(pid) = queue.pop_front() {
        if let Some(kids) = children_map.get(&pid) {
            for &kid in kids {
                self_set.insert(kid);
                if queued.insert(kid) {
                    queue.push_back(kid);
                }
            }
        }
    }

    let mut out: Vec<u32> = self_set.into_iter().collect();
    out.sort_unstable();
    out
}

/// Single Toolhelp32 pass returning both sorted `self_set_pids` and a `pid -> lowercase exe_name` map
/// so window enumeration can skip per-window `OpenProcess + QueryFullProcessImageNameW` syscalls.
pub fn collect_self_set_and_exe_map() -> (Vec<u32>, HashMap<u32, String>) {
    let current_pid = unsafe { GetCurrentProcessId() };
    let host_pid = std::env::var("OSMAT_HOST_PID")
        .ok()
        .and_then(|v| parse_osmat_host_pid(Some(&v)));
    let rows = take_process_snapshot();
    let mut by_pid: HashMap<u32, (u32, String)> = HashMap::with_capacity(rows.len());
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::with_capacity(rows.len() / 2 + 1);

    for mut r in rows {
        r.exe_name.make_ascii_lowercase();
        if r.pid != 0 && r.parent_pid != r.pid {
            children_map.entry(r.parent_pid).or_default().push(r.pid);
        }
        by_pid.insert(r.pid, (r.parent_pid, r.exe_name));
    }

    let self_set =
        compute_self_set_from_map_with_host(current_pid, host_pid, &by_pid, &children_map);
    let exe_map = by_pid
        .into_iter()
        .map(|(pid, (_, exe))| (pid, exe))
        .collect();
    (self_set, exe_map)
}

pub fn collect_self_set_pids() -> Vec<u32> {
    collect_self_set_and_exe_map().0
}

pub fn count_descendant_processes_by_name(root_pid: u32, exe_needle_lower: &str) -> usize {
    let rows = take_process_snapshot();
    let mut children_map: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
    for r in rows {
        if r.pid != 0 && r.parent_pid != r.pid {
            children_map
                .entry(r.parent_pid)
                .or_default()
                .push((r.pid, r.exe_name.to_ascii_lowercase()));
        }
    }
    let mut visited = HashSet::new();
    visited.insert(root_pid);
    let mut queue = VecDeque::new();
    queue.push_back(root_pid);
    let mut matches = 0usize;
    while let Some(pid) = queue.pop_front() {
        if let Some(kids) = children_map.get(&pid) {
            for (kid_pid, kid_exe) in kids {
                if visited.insert(*kid_pid) {
                    if kid_exe.contains(exe_needle_lower) {
                        matches += 1;
                    }
                    queue.push_back(*kid_pid);
                }
            }
        }
    }
    matches
}

fn contains_ascii_icase(haystack: &str, needle_lower: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() {
        return true;
    }
    if n.len() > h.len() {
        return false;
    }
    h.windows(n.len()).any(|w| {
        w.iter()
            .zip(n.iter())
            .all(|(&a, &b)| a.to_ascii_lowercase() == b)
    })
}

fn exe_basename_trimmed(exe_path_or_name: &str) -> &str {
    exe_path_or_name
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(exe_path_or_name)
        .trim()
}

pub fn extract_exe_basename_lower(exe_path_or_name: &str) -> String {
    exe_basename_trimmed(exe_path_or_name).to_ascii_lowercase()
}

pub fn is_protected_blacklisted_exe(exe_path_or_name: &str) -> bool {
    let base = exe_basename_trimmed(exe_path_or_name);
    if base.is_empty() {
        return false;
    }
    let stripped = strip_exe_suffix_ascii(base);
    PROTECTED_VAULT_BLACKLIST.iter().any(|&item| {
        let item_stem = item.strip_suffix(".exe").unwrap_or(item);
        stripped.eq_ignore_ascii_case(item_stem)
    })
}

pub fn normalize_window_class(raw_class: &str, is_protected_blacklisted: bool) -> &'static str {
    if is_protected_blacklisted {
        return "ProtectedVaultWindow";
    }
    if contains_ascii_icase(raw_class, "credential") || contains_ascii_icase(raw_class, "keepass") {
        "ProtectedVaultWindow"
    } else if raw_class.starts_with("Chrome_WidgetWin_")
        || contains_ascii_icase(raw_class, "cefbrowserwindow")
    {
        "Chrome_WidgetWin_1"
    } else if raw_class == "CASCADIA_HOSTING_WINDOW_CLASS" {
        "CASCADIA_HOSTING_WINDOW_CLASS"
    } else if raw_class.contains("WinUIDesktopWin32WindowClass")
        || raw_class == "ApplicationFrameWindow"
        || raw_class == "Windows.UI.Core.CoreWindow"
    {
        "WinUIDesktopWin32WindowClass"
    } else if raw_class.starts_with("HwndWrapper") {
        "HwndWrapper"
    } else {
        "Win32ClassicDialog"
    }
}

pub fn evaluate_window_gate(
    exe_name: &str,
    raw_class: &str,
    target_pid: u32,
    target_rid: u32,
    self_rid: u32,
    self_set_pids: &[u32],
) -> WindowGateDecision {
    let base_lower = extract_exe_basename_lower(exe_name);
    let blacklisted = is_protected_blacklisted_exe(exe_name);
    let normalized = normalize_window_class(raw_class, blacklisted).to_string();
    let in_self_set = self_set_pids.contains(&target_pid) || is_osmat_self_exe(&base_lower);

    if blacklisted || normalized == "ProtectedVaultWindow" {
        return WindowGateDecision {
            is_protected_blacklisted: true,
            in_self_set,
            normalized_class: "ProtectedVaultWindow".to_string(),
            gate_allowed: false,
            selected_route: "BLOCKED_FAIL_CLOSED".to_string(),
            blocked_reason: Some(format!(
                "Gate4_ProtectedVaultOrUac: '{}' is protected against desktop automation",
                base_lower
            )),
        };
    }

    if in_self_set {
        return WindowGateDecision {
            is_protected_blacklisted: false,
            in_self_set: true,
            normalized_class: normalized,
            gate_allowed: false,
            selected_route: "BLOCKED_FAIL_CLOSED".to_string(),
            blocked_reason: Some(format!(
                "Gate4_SelfSetPromptInjection: PID {target_pid} ('{base_lower}') is inside Osmat SelfSet process chain"
            )),
        };
    }

    if base_lower.is_empty() || base_lower == "unknown.exe" || base_lower == "unknown" {
        return WindowGateDecision {
            is_protected_blacklisted: false,
            in_self_set: false,
            normalized_class: normalized,
            gate_allowed: false,
            selected_route: "BLOCKED_FAIL_CLOSED".to_string(),
            blocked_reason: Some(
                "Gate4_UnverifiedProcessIdentity: unable to verify target executable ('unknown.exe')"
                    .to_string(),
            ),
        };
    }

    if target_rid == u32::MAX || target_rid > self_rid {
        return WindowGateDecision {
            is_protected_blacklisted: false,
            in_self_set: false,
            normalized_class: normalized,
            gate_allowed: false,
            selected_route: "BLOCKED_FAIL_CLOSED".to_string(),
            blocked_reason: Some(format!(
                "Gate5_UipiIntegrityMismatch: target RID 0x{target_rid:x} exceeds caller RID 0x{self_rid:x}"
            )),
        };
    }

    let route = if normalized == "Chrome_WidgetWin_1" {
        "L0_CDP_DOM_Ref"
    } else {
        "L1_UIA_InvokePattern_PrintWindow"
    };

    WindowGateDecision {
        is_protected_blacklisted: false,
        in_self_set: false,
        normalized_class: normalized,
        gate_allowed: true,
        selected_route: route.to_string(),
        blocked_reason: None,
    }
}

pub fn get_own_memory_mb() -> (f64, f64) {
    unsafe {
        let mut pmc = PROCESS_MEMORY_COUNTERS_EX {
            cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            ..Default::default()
        };
        let ok = K32GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
            size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        )
        .as_bool();
        if !ok {
            return (0.0, 0.0);
        }
        let ws_mb = ((pmc.WorkingSetSize as f64 / (1024.0 * 1024.0)) * 100.0).round() / 100.0;
        let priv_bytes = if pmc.PrivateUsage > 0 {
            pmc.PrivateUsage
        } else {
            pmc.PagefileUsage
        };
        let priv_mb = ((priv_bytes as f64 / (1024.0 * 1024.0)) * 100.0).round() / 100.0;
        (ws_mb, priv_mb)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multibyte_utf8_exe_names_never_panic_and_match_blacklist() {
        for non_blacklisted in [
            "钉钉12",
            "微信a",
            "测试ab",
            "C:\\Program Files\\钉钉12",
            "D:\\应用\\微信a.exe",
            "测试ab.EXE",
            ".exe",
            "",
            "   ",
        ] {
            assert!(
                !is_protected_blacklisted_exe(non_blacklisted),
                "unexpected blacklist match for {non_blacklisted}"
            );
        }

        for blacklisted in [
            "1Password.EXE",
            "C:\\Users\\Alice\\AppData\\Local\\1Password\\app\\8\\1Password.EXE",
            "KeePassXC.exe",
            "keepassxc",
            "SecurityHealthUI.exe",
            "consent.exe",
            "Bitwarden.EXE",
        ] {
            assert!(
                is_protected_blacklisted_exe(blacklisted),
                "expected blacklist match for {blacklisted}"
            );
        }
    }

    #[test]
    fn fail_closed_on_unknown_exe_unreadable_rid_and_osmat_self_binaries() {
        let self_set = vec![100u32];

        assert!(get_process_integrity(u32::MAX).is_none());

        let unknown =
            evaluate_window_gate("unknown.exe", "Notepad", 500, 0x2000, 0x3000, &self_set);
        assert!(!unknown.gate_allowed);
        assert_eq!(unknown.selected_route, "BLOCKED_FAIL_CLOSED");

        let unreadable_rid =
            evaluate_window_gate("notepad.exe", "Notepad", 501, u32::MAX, 0x3000, &self_set);
        assert!(!unreadable_rid.gate_allowed);
        assert_eq!(unreadable_rid.selected_route, "BLOCKED_FAIL_CLOSED");

        let desktop_self = evaluate_window_gate(
            "C:\\App\\osmat-desktop.exe",
            "Win32ClassicDialog",
            777,
            0x2000,
            0x2000,
            &self_set,
        );
        assert!(!desktop_self.gate_allowed);
        assert!(desktop_self.in_self_set);

        let driver_self = evaluate_window_gate(
            "osmat-win-driver.exe",
            "Win32ClassicDialog",
            778,
            0x2000,
            0x2000,
            &self_set,
        );
        assert!(!driver_self.gate_allowed);
        assert!(driver_self.in_self_set);
    }

    #[test]
    fn self_set_stops_at_shells_and_walks_descendants_from_top_osmat_ancestor() {
        // Tree: code.exe(10) -> pwsh.exe(20) -> osmat-desktop.exe(30)
        //   ├─ msedgewebview2.exe(31) -> msedgewebview2.exe(32)
        //   └─ node.exe(40) -> osmat-win-driver.exe(50, current)
        // Unrelated sibling under pwsh.exe: notepad.exe(99)
        let rows = [
            (10u32, 1u32, "code.exe"),
            (20, 10, "pwsh.exe"),
            (30, 20, "osmat-desktop.exe"),
            (31, 30, "msedgewebview2.exe"),
            (32, 31, "msedgewebview2.exe"),
            (40, 30, "node.exe"),
            (50, 40, "osmat-win-driver.exe"),
            (99, 20, "notepad.exe"),
        ];
        let mut by_pid = HashMap::new();
        let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, ppid, exe) in rows {
            by_pid.insert(pid, (ppid, exe.to_string()));
            children_map.entry(ppid).or_default().push(pid);
        }

        let set = compute_self_set_from_map(50, &by_pid, &children_map);
        assert_eq!(set, vec![30, 31, 32, 40, 50]);
    }

    #[test]
    fn expanded_vault_blacklist_and_osmat_host_pid_bridge_cmd_wrappers() {
        for protected in [
            "keepass.exe",
            "C:\\Program Files\\KeePass Password Safe 2\\KeePass.exe",
            "CredentialUIBroker.exe",
            "smartscreen.exe",
            "enpass.exe",
            "dashlane.exe",
            "nordpass.exe",
            "protonpass.exe",
            "roboform.exe",
            "keeper.exe",
            "bioiso.exe",
            "ngciso.exe",
            "pinentry.exe",
            "pinentry-w32.exe",
            "git-credential-manager.exe",
            "ssh-askpass.exe",
        ] {
            assert!(
                is_protected_blacklisted_exe(protected),
                "expected vault blacklist match for {protected}"
            );
            let gate =
                evaluate_window_gate(protected, "Win32ClassicDialog", 600, 0x2000, 0x2000, &[100]);
            assert!(!gate.gate_allowed, "gate must block {protected}");
            assert!(gate.is_protected_blacklisted);
            assert_eq!(gate.selected_route, "BLOCKED_FAIL_CLOSED");
        }

        // Standalone Node host spawning win-driver through cmd.exe wrapper:
        // pwsh.exe(20) -> node.exe(40, OSMAT_HOST_PID) -> cmd.exe(45) -> osmat-win-driver.exe(50)
        //              -> helper_webview.exe(41) under node.exe(40)
        // Unrelated sibling under pwsh.exe(20): notepad.exe(99)
        let rows = [
            (20u32, 1u32, "pwsh.exe"),
            (40, 20, "node.exe"),
            (41, 40, "msedgewebview2.exe"),
            (45, 40, "cmd.exe"),
            (50, 45, "osmat-win-driver.exe"),
            (99, 20, "notepad.exe"),
        ];
        let mut by_pid = HashMap::new();
        let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, ppid, exe) in rows {
            by_pid.insert(pid, (ppid, exe.to_string()));
            children_map.entry(ppid).or_default().push(pid);
        }

        let without_host = compute_self_set_from_map_with_host(50, None, &by_pid, &children_map);
        assert_eq!(without_host, vec![50]);

        let host_pid = parse_osmat_host_pid(Some("40"));
        let with_host = compute_self_set_from_map_with_host(50, host_pid, &by_pid, &children_map);
        assert_eq!(with_host, vec![40, 41, 45, 50]);
    }
}
