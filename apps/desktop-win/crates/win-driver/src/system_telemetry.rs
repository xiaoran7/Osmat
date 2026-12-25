// Author: Tanner
// Osmat — Native Win32 Host System Telemetry & Read-Only Remote Desktop Discovery (`system_telemetry.rs`).
// Collects real CPU, memory, disk, power, user activity, OS build, and non-secret OpenUU/Sunshine/RDP discovery.
// NEVER reads or emits plaintext remote-desktop PINs, passwords, or private keys.

use crate::safety_gate::take_process_snapshot;
use serde::Serialize;
use std::env;
use std::fs;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{FILETIME, SYSTEMTIME};
use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, REG_DWORD,
    REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::SystemInformation::{
    GetSystemTime, GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX,
};
use windows::Win32::System::Threading::GetSystemTimes;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePowerTelemetry {
    pub source: String,
    pub battery_pct: Option<u8>,
    pub charging: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCpuTelemetry {
    pub model: String,
    pub logical_cores: Option<usize>,
    pub usage_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceMemoryTelemetry {
    pub total_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub used_bytes: Option<u64>,
    pub used_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDiskTelemetry {
    pub mount: String,
    pub total_bytes: Option<u64>,
    pub free_bytes: Option<u64>,
    pub used_bytes: Option<u64>,
    pub used_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceVersionTelemetry {
    pub component: String,
    pub current_version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUuHostDiscovery {
    pub installed: bool,
    pub running: bool,
    pub service_installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coord_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRemoteDesktopHostInfo {
    pub openuu: OpenUuHostDiscovery,
    pub sunshine_detected: bool,
    pub rdp_enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSystemSnapshot {
    pub ok: bool,
    pub source: String,
    pub hostname: String,
    pub os_name: String,
    pub os_version: String,
    pub arch: String,
    pub activity_state: String,
    pub idle_seconds: Option<u64>,
    pub power: DevicePowerTelemetry,
    pub cpu: DeviceCpuTelemetry,
    pub memory: DeviceMemoryTelemetry,
    pub disk: DeviceDiskTelemetry,
    pub version: DeviceVersionTelemetry,
    pub remote_desktop: DeviceRemoteDesktopHostInfo,
    pub sampled_at: String,
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_hklm_sz(subkey: &str, value_name: &str) -> Option<String> {
    unsafe {
        let subkey_w = to_wide_null(subkey);
        let value_w = to_wide_null(value_name);
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(subkey_w.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return None;
        }
        let mut reg_type = REG_VALUE_TYPE(0);
        let mut buf_bytes = [0u8; 2048];
        let mut len = buf_bytes.len() as u32;
        let ok = RegQueryValueExW(
            hkey,
            PCWSTR(value_w.as_ptr()),
            None,
            Some(&mut reg_type),
            Some(buf_bytes.as_mut_ptr()),
            Some(&mut len),
        )
        .is_ok();
        let _ = RegCloseKey(hkey);
        if !ok || (reg_type != REG_SZ && reg_type != REG_EXPAND_SZ) || len < 2 {
            return None;
        }
        let u16_count = (len as usize) / 2;
        let mut wide = Vec::with_capacity(u16_count);
        for chunk in buf_bytes[..u16_count * 2].as_chunks::<2>().0 {
            wide.push(u16::from_le_bytes(*chunk));
        }
        while wide.last() == Some(&0) {
            wide.pop();
        }
        let s = String::from_utf16_lossy(&wide).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

fn read_hklm_dword(subkey: &str, value_name: &str) -> Option<u32> {
    unsafe {
        let subkey_w = to_wide_null(subkey);
        let value_w = to_wide_null(value_name);
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(subkey_w.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return None;
        }
        let mut reg_type = REG_VALUE_TYPE(0);
        let mut raw = 0u32;
        let mut len = size_of::<u32>() as u32;
        let ok = RegQueryValueExW(
            hkey,
            PCWSTR(value_w.as_ptr()),
            None,
            Some(&mut reg_type),
            Some((&mut raw as *mut u32).cast::<u8>()),
            Some(&mut len),
        )
        .is_ok();
        let _ = RegCloseKey(hkey);
        if ok && reg_type == REG_DWORD {
            Some(raw)
        } else {
            None
        }
    }
}

fn filetime_to_u64(ft: FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

fn sample_cpu_usage_pct() -> Option<f64> {
    unsafe {
        let (mut idle1, mut kernel1, mut user1) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if GetSystemTimes(Some(&mut idle1), Some(&mut kernel1), Some(&mut user1)).is_err() {
            return None;
        }
        thread::sleep(Duration::from_millis(180));
        let (mut idle2, mut kernel2, mut user2) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if GetSystemTimes(Some(&mut idle2), Some(&mut kernel2), Some(&mut user2)).is_err() {
            return None;
        }
        let d_idle = filetime_to_u64(idle2).saturating_sub(filetime_to_u64(idle1));
        let d_kernel = filetime_to_u64(kernel2).saturating_sub(filetime_to_u64(kernel1));
        let d_user = filetime_to_u64(user2).saturating_sub(filetime_to_u64(user1));
        let total = d_kernel.saturating_add(d_user);
        if total == 0 {
            return None;
        }
        let busy = total.saturating_sub(d_idle);
        let pct = (busy as f64 / total as f64) * 100.0;
        Some((pct.clamp(0.0, 100.0) * 10.0).round() / 10.0)
    }
}

fn sample_memory() -> DeviceMemoryTelemetry {
    unsafe {
        let mut mem = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if GlobalMemoryStatusEx(&mut mem).is_err() || mem.ullTotalPhys == 0 {
            return DeviceMemoryTelemetry {
                total_bytes: None,
                available_bytes: None,
                used_bytes: None,
                used_pct: None,
            };
        }
        let total = mem.ullTotalPhys;
        let avail = mem.ullAvailPhys.min(total);
        let used = total.saturating_sub(avail);
        let used_pct = ((used as f64 / total as f64) * 1000.0).round() / 10.0;
        DeviceMemoryTelemetry {
            total_bytes: Some(total),
            available_bytes: Some(avail),
            used_bytes: Some(used),
            used_pct: Some(used_pct),
        }
    }
}

fn sample_disk() -> DeviceDiskTelemetry {
    let drive = env::var("SystemDrive")
        .ok()
        .filter(|d| !d.trim().is_empty())
        .unwrap_or_else(|| "C:".to_string());
    let mount = if drive.ends_with('\\') {
        drive
    } else {
        format!("{drive}\\")
    };
    let mount_w = to_wide_null(&mount);
    unsafe {
        let mut free_avail = 0u64;
        let mut total = 0u64;
        let mut total_free = 0u64;
        if GetDiskFreeSpaceExW(
            PCWSTR(mount_w.as_ptr()),
            Some(&mut free_avail),
            Some(&mut total),
            Some(&mut total_free),
        )
        .is_err()
            || total == 0
        {
            return DeviceDiskTelemetry {
                mount,
                total_bytes: None,
                free_bytes: None,
                used_bytes: None,
                used_pct: None,
            };
        }
        let free = free_avail.min(total);
        let used = total.saturating_sub(free);
        let used_pct = ((used as f64 / total as f64) * 1000.0).round() / 10.0;
        DeviceDiskTelemetry {
            mount,
            total_bytes: Some(total),
            free_bytes: Some(free),
            used_bytes: Some(used),
            used_pct: Some(used_pct),
        }
    }
}

fn sample_power() -> DevicePowerTelemetry {
    unsafe {
        let mut ps = SYSTEM_POWER_STATUS::default();
        if GetSystemPowerStatus(&mut ps).is_err() {
            return DevicePowerTelemetry {
                source: "unknown".to_string(),
                battery_pct: None,
                charging: None,
            };
        }
        let source = match ps.ACLineStatus {
            1 => "ac",
            0 => "battery",
            _ => "unknown",
        }
        .to_string();
        let battery_pct = if ps.BatteryLifePercent <= 100 {
            Some(ps.BatteryLifePercent)
        } else {
            None
        };
        let charging = if ps.BatteryFlag == 255 || (ps.BatteryFlag & 128) != 0 {
            None
        } else {
            Some((ps.BatteryFlag & 8) != 0)
        };
        DevicePowerTelemetry {
            source,
            battery_pct,
            charging,
        }
    }
}

fn sample_activity() -> (String, Option<u64>) {
    unsafe {
        let mut lii = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if !GetLastInputInfo(&mut lii).as_bool() {
            return ("unknown".to_string(), None);
        }
        let now_ms = GetTickCount64();
        let last_ms = lii.dwTime as u64;
        // Handle 32-bit dwTime wrap cleanly against low 32 bits of GetTickCount64.
        let now_low32 = now_ms & 0xFFFF_FFFF;
        let delta_ms = if now_low32 >= last_ms {
            now_low32 - last_ms
        } else {
            (0x1_0000_0000u64 - last_ms) + now_low32
        };
        let idle_secs = delta_ms / 1000;
        let state = if idle_secs < 300 { "active" } else { "idle" };
        (state.to_string(), Some(idle_secs))
    }
}

fn sample_windows_version() -> String {
    let subkey = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let major = read_hklm_dword(subkey, "CurrentMajorVersionNumber");
    let minor = read_hklm_dword(subkey, "CurrentMinorVersionNumber");
    let build =
        read_hklm_sz(subkey, "CurrentBuildNumber").or_else(|| read_hklm_sz(subkey, "CurrentBuild"));
    match (major, minor, build) {
        (Some(maj), Some(min), Some(b)) => format!("{maj}.{min}.{b}"),
        (_, _, Some(b)) => format!("10.0.{b}"),
        _ => "Windows".to_string(),
    }
}

fn find_openuu_binary() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(env_bin) = env::var("OSMAT_OPENUU_BIN") {
        if !env_bin.trim().is_empty() {
            candidates.push(PathBuf::from(env_bin.trim()));
        }
    }
    if let Ok(pf) = env::var("ProgramFiles") {
        candidates.push(PathBuf::from(&pf).join("OpenUU").join("OpenUU.exe"));
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(&local).join("OpenUU").join("OpenUU.exe"));
        candidates.push(
            PathBuf::from(&local)
                .join("Programs")
                .join("OpenUU")
                .join("OpenUU.exe"),
        );
    }
    candidates.into_iter().find(|p| p.is_file())
}

const BLOCKED_PUBLIC_RELAY_SUFFIXES: &[&str] = &[
    "1kb.ren",
    "openuu.org",
    "iroh.network",
    "iroh.link",
    "iroh.computer",
    "n0.computer",
    "stun.l.google.com",
    "stun.cloudflare.com",
];

pub fn sanitize_openuu_endpoint_url(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    if raw.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let scheme_end = if lower.starts_with("https://") {
        8
    } else if lower.starts_with("http://") {
        7
    } else if lower.starts_with("wss://") {
        6
    } else if lower.starts_with("ws://") {
        5
    } else {
        return None;
    };
    let no_query = trimmed.split(&['?', '#'][..]).next().unwrap_or(trimmed);
    let rest = &no_query[scheme_end..];
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return None;
    }
    let host_only = if let Some(inner) = authority.strip_prefix('[') {
        let (host, after) = inner.split_once(']')?;
        if !after.is_empty() && !after.starts_with(':') {
            return None;
        }
        host
    } else {
        authority.split(':').next().unwrap_or("")
    }
    .to_ascii_lowercase();
    let host_clean = host_only.trim_end_matches('.');
    if host_clean.is_empty()
        || BLOCKED_PUBLIC_RELAY_SUFFIXES
            .iter()
            .any(|b| host_clean == *b || host_clean.ends_with(&format!(".{b}")))
    {
        return None;
    }
    Some(no_query.trim_end_matches('/').to_string())
}

fn read_non_secret_openuu_meta(
    paths: &[PathBuf],
) -> (Option<String>, Option<String>, Option<String>) {
    let mut device_code = None;
    let mut coord_url = None;
    let mut relay_url = None;
    for path in paths {
        let Ok(raw) = fs::read_to_string(path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if device_code.is_none() {
            device_code = val
                .get("device_code")
                .or_else(|| val.get("deviceCode"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| s.len() >= 6 && s.len() <= 32);
        }
        if coord_url.is_none() {
            coord_url = val
                .get("coord_url")
                .or_else(|| val.get("coordUrl"))
                .and_then(|v| v.as_str())
                .and_then(|s| sanitize_openuu_endpoint_url(Some(s)));
        }
        if relay_url.is_none() {
            relay_url = val
                .get("relay_url")
                .or_else(|| val.get("relayUrl"))
                .and_then(|v| v.as_str())
                .and_then(|s| sanitize_openuu_endpoint_url(Some(s)));
        }
    }
    (device_code, coord_url, relay_url)
}

fn probe_remote_desktop_hosts() -> DeviceRemoteDesktopHostInfo {
    let snap = take_process_snapshot();
    let openuu_running = snap
        .iter()
        .any(|p| p.exe_name.eq_ignore_ascii_case("openuu.exe"));
    let sunshine_detected = snap.iter().any(|p| {
        p.exe_name.eq_ignore_ascii_case("sunshine.exe")
            || p.exe_name.eq_ignore_ascii_case("apollo.exe")
    });
    let service_installed = read_hklm_sz(
        r"SYSTEM\CurrentControlSet\Services\OpenUUService",
        "ImagePath",
    )
    .is_some();
    let rdp_enabled = read_hklm_dword(
        r"SYSTEM\CurrentControlSet\Control\Terminal Server",
        "fDenyTSConnections",
    ) == Some(0);

    let binary = find_openuu_binary();
    let mut cfg_files = Vec::new();
    if let Ok(pd) = env::var("ProgramData") {
        let dir = Path::new(&pd).join("OpenUU");
        cfg_files.push(dir.join("service_host_config.json"));
        cfg_files.push(dir.join("identity.json"));
        cfg_files.push(dir.join("config.json"));
    }
    if let Ok(roaming) = env::var("APPDATA") {
        let dir = Path::new(&roaming).join("OpenUU");
        cfg_files.push(dir.join("identity.json"));
        cfg_files.push(dir.join("config.json"));
        cfg_files.push(dir.join("settings.json"));
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        let dir = Path::new(&local).join("OpenUU");
        cfg_files.push(dir.join("config.json"));
        cfg_files.push(dir.join("settings.json"));
        cfg_files.push(dir.join("identity.json"));
    }
    let (device_code, coord_url, relay_url) = read_non_secret_openuu_meta(&cfg_files);

    DeviceRemoteDesktopHostInfo {
        openuu: OpenUuHostDiscovery {
            installed: binary.is_some() || service_installed || openuu_running,
            running: openuu_running,
            service_installed,
            device_code,
            coord_url,
            relay_url,
            binary_path: None,
        },
        sunshine_detected,
        rdp_enabled,
    }
}

fn now_iso_utc() -> String {
    unsafe {
        let st: SYSTEMTIME = GetSystemTime();
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond
        )
    }
}

pub fn collect_system_snapshot() -> DeviceSystemSnapshot {
    let hostname = env::var("COMPUTERNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Windows-PC".to_string());
    let cpu_model = read_hklm_sz(
        r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
        "ProcessorNameString",
    )
    .unwrap_or_else(|| "Windows Processor".to_string());
    let logical_cores = thread::available_parallelism().ok().map(|n| n.get());
    let usage_pct = sample_cpu_usage_pct();
    let memory = sample_memory();
    let disk = sample_disk();
    let power = sample_power();
    let (activity_state, idle_seconds) = sample_activity();
    let os_version = sample_windows_version();
    let remote_desktop = probe_remote_desktop_hosts();

    DeviceSystemSnapshot {
        ok: true,
        source: "osmat-win-driver".to_string(),
        hostname,
        os_name: "Windows".to_string(),
        os_version,
        arch: env::consts::ARCH.to_string(),
        activity_state,
        idle_seconds,
        power,
        cpu: DeviceCpuTelemetry {
            model: cpu_model,
            logical_cores,
            usage_pct,
        },
        memory,
        disk,
        version: DeviceVersionTelemetry {
            component: "osmat-desktop".to_string(),
            current_version: env!("CARGO_PKG_VERSION").to_string(),
        },
        remote_desktop,
        sampled_at: now_iso_utc(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_system_snapshot_reads_real_host_metrics() {
        let snap = collect_system_snapshot();
        assert!(snap.ok);
        assert_eq!(snap.os_name, "Windows");
        assert!(!snap.hostname.is_empty());
        assert!(snap.cpu.logical_cores.is_some_and(|n| n >= 1));
        if let Some(pct) = snap.cpu.usage_pct {
            assert!((0.0..=100.0).contains(&pct));
        }
        assert!(snap.memory.total_bytes.is_some_and(|v| v > 0));
        assert!(snap.disk.total_bytes.is_some_and(|v| v > 0));
    }

    #[test]
    fn nullable_metrics_serialize_as_json_null() {
        let cpu = DeviceCpuTelemetry {
            model: "Test CPU".to_string(),
            logical_cores: None,
            usage_pct: None,
        };
        let mem = DeviceMemoryTelemetry {
            total_bytes: None,
            available_bytes: None,
            used_bytes: None,
            used_pct: None,
        };
        let disk = DeviceDiskTelemetry {
            mount: "C:\\".to_string(),
            total_bytes: None,
            free_bytes: None,
            used_bytes: None,
            used_pct: None,
        };
        let cpu_json: serde_json::Value = serde_json::to_value(&cpu).unwrap();
        let mem_json: serde_json::Value = serde_json::to_value(&mem).unwrap();
        let disk_json: serde_json::Value = serde_json::to_value(&disk).unwrap();
        assert!(cpu_json.get("logicalCores").is_some_and(|v| v.is_null()));
        assert!(cpu_json.get("usagePct").is_some_and(|v| v.is_null()));
        assert!(mem_json.get("totalBytes").is_some_and(|v| v.is_null()));
        assert!(mem_json.get("usedPct").is_some_and(|v| v.is_null()));
        assert!(disk_json.get("totalBytes").is_some_and(|v| v.is_null()));
        assert!(disk_json.get("freeBytes").is_some_and(|v| v.is_null()));
        assert!(disk_json.get("usedPct").is_some_and(|v| v.is_null()));
    }

    #[test]
    fn openuu_meta_reader_ignores_secrets() {
        let dir = env::temp_dir().join(format!("osmat-openuu-meta-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let cfg = dir.join("config.json");
        let _ = fs::write(
            &cfg,
            r#"{"device_code":"123456789","host_pin":"SUPER_SECRET_999","coord_url":"https://coord.example.com","relay_url":"https://relay.example.com"}"#,
        );
        let (code, coord, relay) = read_non_secret_openuu_meta(std::slice::from_ref(&cfg));
        assert_eq!(code.as_deref(), Some("123456789"));
        assert_eq!(coord.as_deref(), Some("https://coord.example.com"));
        assert_eq!(relay.as_deref(), Some("https://relay.example.com"));
        let discovery = OpenUuHostDiscovery {
            installed: true,
            running: false,
            service_installed: false,
            device_code: code,
            coord_url: coord,
            relay_url: relay,
            binary_path: None,
        };
        let serialized = serde_json::to_string(&discovery).unwrap();
        assert!(serialized.contains("123456789"));
        assert!(!serialized.contains("SUPER_SECRET_999"));
        assert!(!serialized.contains("binaryPath"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_openuu_endpoint_url_enforces_blocklist_credentials_and_formats() {
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://coord.example.com/")),
            Some("https://coord.example.com".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("http://100.64.0.42:3340/?token=leak#frag")),
            Some("http://100.64.0.42:3340".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("WSS://[::1]:8443/ws/")),
            Some("WSS://[::1]:8443/ws".to_string())
        );
        for blocked in [
            "https://1kb.ren",
            "https://relay.1kb.ren:443/",
            "https://openuu.org",
            "https://sub.openuu.org/api",
            "https://iroh.network",
            "https://n1.iroh.link",
            "https://node.iroh.computer",
            "https://relay.n0.computer",
            "https://stun.l.google.com:19302",
            "https://edge.stun.cloudflare.com",
            "HTTPS://RELAY.1KB.REN.",
            "https://user:pass@coord.example.com",
            "http://token@100.64.0.42:3340",
            "file:///C:/Windows/System32",
            "http://[::1",
            "https://relay.1kb.ren\t/api",
            "https://1kb.\tren/",
            "https://openuu.org\r\n/coord",
            "https://coord.example.com/a b",
            "https://coord.example.com/\x00",
            "https://coord.example.com/\x7f",
        ] {
            assert_eq!(
                sanitize_openuu_endpoint_url(Some(blocked)),
                None,
                "should reject {blocked}"
            );
        }
        let too_long = format!("https://coord.example.com/{}", "a".repeat(240));
        assert_eq!(sanitize_openuu_endpoint_url(Some(&too_long)), None);
    }

    #[test]
    fn openuu_meta_reader_filters_blocked_and_credentialed_urls() {
        let dir = env::temp_dir().join(format!("osmat-openuu-filter-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let cfg = dir.join("config.json");
        let _ = fs::write(
            &cfg,
            r#"{"device_code":"987654321","coord_url":"https://user:pass@relay.1kb.ren/?k=1","relay_url":"https://sub.iroh.link/r"}"#,
        );
        let (code, coord, relay) = read_non_secret_openuu_meta(&[cfg]);
        assert_eq!(code.as_deref(), Some("987654321"));
        assert_eq!(coord, None);
        assert_eq!(relay, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_remote_desktop_hosts_omits_binary_path() {
        let info = probe_remote_desktop_hosts();
        assert_eq!(info.openuu.binary_path, None);
    }

    #[test]
    fn now_iso_utc_formats_rfc3339() {
        let ts = now_iso_utc();
        assert_eq!(ts.len(), 20);
        assert!(ts.ends_with('Z'));
        assert_eq!(&ts[4..5], "-");
        assert_eq!(&ts[7..8], "-");
        assert_eq!(&ts[10..11], "T");
        assert_eq!(&ts[13..14], ":");
        assert_eq!(&ts[16..17], ":");
    }
}
