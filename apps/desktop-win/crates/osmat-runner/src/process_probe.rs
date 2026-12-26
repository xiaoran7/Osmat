// Author: Tanner
// Osmat Native Runner Core — Pure Win32 Process Probe, Live Loopback /api/status & Legacy Autostart Hygiene
// Zero shell/PowerShell child processes; safe verified legacy runner termination & reversible startup backup.

use crate::config::{
    read_candidate_local_web_tokens, redact_diagnostic_endpoint_url, strip_utf8_bom,
};
use serde::Serialize;
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedRunnerProcess {
    pub pid: u32,
    pub name: String,
    pub exe_path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerHttpStatusProbe {
    pub reachable: bool,
    pub starting: bool,
    pub unauthorized: bool,
    pub port_occupied_by_other: bool,
    pub status_code: Option<u16>,
    pub remote_connected: Option<bool>,
    pub remote_enabled: Option<bool>,
    pub remote_endpoint: Option<String>,
    pub remote_transport: Option<String>,
    pub host_generation: Option<String>,
    pub advertised_workspaces: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRunnerLiveProbe {
    pub port: u16,
    pub http_reachable: bool,
    pub http_starting: bool,
    pub http_unauthorized: bool,
    pub port_occupied_by_other: bool,
    pub remote_connected: Option<bool>,
    pub remote_enabled: Option<bool>,
    pub remote_endpoint: Option<String>,
    pub remote_transport: Option<String>,
    pub host_generation: Option<String>,
    pub advertised_workspaces: Vec<String>,
    pub running_processes: Vec<DetectedRunnerProcess>,
    pub running_pid: Option<u32>,
    pub running_exe_path: Option<String>,
    pub running_kind: String,
    pub duplicate_runners_detected: bool,
    pub legacy_autostart_entries: Vec<String>,
}

pub fn classify_runner_executable(path: &Path) -> &'static str {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return "unknown";
    };
    let lower = name.to_ascii_lowercase();
    if lower == "osmat-runner-native.exe" || lower == "osmat-runner-native" {
        return "diagnostic-cli";
    }
    if lower == "osmat-runner.exe"
        || lower == "osmat-runner"
        || lower.starts_with("osmat-runner-")
    {
        return "osmat-runner";
    }
    if lower == "agenthub-runner.exe"
        || lower == "agenthub-runner"
        || lower.starts_with("agenthub-runner-")
    {
        return "legacy-agenthub-runner";
    }
    "unknown"
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

pub(crate) fn decode_http_body(raw: &[u8]) -> Option<String> {
    let (headers_bytes, body_bytes) = if let Some(idx) = find_subslice(raw, b"\r\n\r\n") {
        (&raw[..idx], &raw[idx + 4..])
    } else {
        let idx = find_subslice(raw, b"\n\n")?;
        (&raw[..idx], &raw[idx + 2..])
    };
    let headers = String::from_utf8_lossy(headers_bytes);
    let is_chunked = headers.lines().any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.contains("transfer-encoding:") && lower.contains("chunked")
    });
    if !is_chunked {
        return Some(String::from_utf8_lossy(body_bytes).trim().to_string());
    }
    let mut out = Vec::with_capacity(body_bytes.len());
    let mut rest = body_bytes;
    while let Some(line_end) = find_subslice(rest, b"\r\n") {
        let size_line = String::from_utf8_lossy(&rest[..line_end]);
        let after = &rest[line_end + 2..];
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        if chunk_len == 0 || after.len() < chunk_len {
            break;
        }
        out.extend_from_slice(&after[..chunk_len]);
        rest = after[chunk_len..]
            .strip_prefix(b"\r\n")
            .unwrap_or(&after[chunk_len..]);
    }
    Some(String::from_utf8_lossy(&out).trim().to_string())
}

pub fn format_port_conflict_message(port: u16) -> String {
    format!(
        "端口 127.0.0.1:{port} 已被其他非 Runner 服务占用，无法启动或复用 osmat-runner；请释放该端口或通过 OSMAT_RUNNER_PORT 指定其他端口。"
    )
}

fn has_json_content_type(raw: &[u8]) -> bool {
    let text = String::from_utf8_lossy(raw);
    let headers = text
        .split_once("\r\n\r\n")
        .or_else(|| text.split_once("\n\n"))
        .map(|(h, _)| h)
        .unwrap_or(&text);
    headers.lines().any(|line| {
        line.to_ascii_lowercase()
            .strip_prefix("content-type:")
            .map(|val| val.contains("application/json"))
            .unwrap_or(false)
    })
}

fn is_runner_daemon_starting_json(val: &serde_json::Value) -> bool {
    val.get("type").and_then(|v| v.as_str()) == Some("error")
        && val
            .get("result")
            .and_then(|v| v.as_object())
            .and_then(|obj| obj.get("code"))
            .and_then(|v| v.as_str())
            == Some("daemon_starting")
}

fn is_runner_status_json(val: &serde_json::Value, result: &serde_json::Value) -> bool {
    val.get("type").and_then(|v| v.as_str()) == Some("status")
        || result.get("type").and_then(|v| v.as_str()) == Some("status")
        || result.get("host_generation").and_then(|v| v.as_str()).is_some()
        || result.get("remote_connected").and_then(|v| v.as_bool()).is_some()
        || result.get("remote_enabled").and_then(|v| v.as_bool()).is_some()
        || result.get("workspaces").and_then(|v| v.as_array()).is_some()
}

fn is_runner_auth_error_json(raw: &[u8]) -> bool {
    if !has_json_content_type(raw) {
        return false;
    }
    let Some(body) = decode_http_body(raw) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) else {
        return false;
    };
    matches!(
        val.get("error").and_then(|v| v.as_str()),
        Some("unauthorized" | "csrf_required")
    )
}

fn is_timeout_io_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    )
}

fn is_possible_http_prefix(raw: &[u8]) -> bool {
    const HTTP_PREFIX: &[u8] = b"HTTP/";
    if raw.len() <= HTTP_PREFIX.len() {
        HTTP_PREFIX.starts_with(raw)
    } else {
        raw.starts_with(HTTP_PREFIX)
    }
}

pub fn probe_runner_http_api_status(
    port: u16,
    local_web_token: Option<&str>,
    timeout_ms: u64,
) -> RunnerHttpStatusProbe {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return RunnerHttpStatusProbe::default();
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let auth_header = local_web_token
        .map(|raw| strip_utf8_bom(raw).trim())
        .filter(|t| !t.is_empty() && t.is_ascii() && !t.bytes().any(|b| b.is_ascii_control()))
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default();
    let req = format!(
        "GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\n{auth_header}Connection: close\r\n\r\n"
    );
    if let Err(err) = stream.write_all(req.as_bytes()).and_then(|()| stream.flush()) {
        return if is_timeout_io_error(&err) {
            RunnerHttpStatusProbe::default()
        } else {
            RunnerHttpStatusProbe {
                port_occupied_by_other: true,
                ..RunnerHttpStatusProbe::default()
            }
        };
    }
    let mut raw = Vec::with_capacity(2048);
    let read_timed_out = matches!(
        (&mut stream).take(32 * 1024).read_to_end(&mut raw),
        Err(ref err) if is_timeout_io_error(err)
    );
    if raw.len() < 12 {
        if read_timed_out && is_possible_http_prefix(&raw) {
            return RunnerHttpStatusProbe::default();
        }
        return RunnerHttpStatusProbe {
            port_occupied_by_other: true,
            ..RunnerHttpStatusProbe::default()
        };
    }

    let head = String::from_utf8_lossy(&raw[..raw.len().min(256)]);
    let code = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok());
    let mut probe = RunnerHttpStatusProbe {
        reachable: false,
        port_occupied_by_other: false,
        status_code: code,
        ..RunnerHttpStatusProbe::default()
    };

    match code {
        Some(200) => {
            let Some(body) = decode_http_body(&raw) else {
                if !read_timed_out {
                    probe.port_occupied_by_other = true;
                }
                return probe;
            };
            if !has_json_content_type(&raw) {
                probe.port_occupied_by_other = true;
                return probe;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) else {
                if !read_timed_out {
                    probe.port_occupied_by_other = true;
                }
                return probe;
            };
            if !val.is_object() {
                probe.port_occupied_by_other = true;
                return probe;
            }
            if is_runner_daemon_starting_json(&val) {
                probe.starting = true;
                return probe;
            }
            let result = val
                .get("result")
                .filter(|v| v.is_object())
                .unwrap_or(&val);
            if !is_runner_status_json(&val, result) {
                probe.port_occupied_by_other = true;
                return probe;
            }
            probe.reachable = true;
            probe.remote_connected = result.get("remote_connected").and_then(|v| v.as_bool());
            probe.remote_enabled = result.get("remote_enabled").and_then(|v| v.as_bool());
            probe.remote_endpoint = result
                .get("remote_endpoint")
                .and_then(|v| v.as_str())
                .and_then(redact_diagnostic_endpoint_url);
            probe.remote_transport = result
                .get("remote_transport")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            probe.host_generation = result
                .get("host_generation")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(arr) = result.get("workspaces").and_then(|v| v.as_array()) {
                probe.advertised_workspaces = arr
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .collect();
            }
            probe
        }
        Some(401 | 403) => {
            if is_runner_auth_error_json(&raw) {
                probe.unauthorized = true;
            } else if !(read_timed_out && decode_http_body(&raw).is_none()) {
                probe.port_occupied_by_other = true;
            }
            probe
        }
        _ => {
            probe.port_occupied_by_other = true;
            probe
        }
    }
}

#[cfg(windows)]
fn query_image_path_from_handle(handle: windows::Win32::Foundation::HANDLE) -> Option<PathBuf> {
    use windows::core::PWSTR;
    use windows::Win32::System::Threading::{QueryFullProcessImageNameW, PROCESS_NAME_WIN32};
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
    }
    .is_ok();
    if ok && len > 0 {
        Some(PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
    } else {
        None
    }
}

#[cfg(windows)]
fn query_process_image_path(pid: u32) -> Option<PathBuf> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let path = query_image_path_from_handle(handle);
    unsafe {
        let _ = CloseHandle(handle);
    }
    path
}

#[cfg(windows)]
pub fn list_running_runner_processes() -> Vec<DetectedRunnerProcess> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let self_pid = std::process::id();
    let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return Vec::new();
    };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = Vec::new();
    if unsafe { Process32FirstW(snap, &mut entry) }.is_ok() {
        loop {
            let pid = entry.th32ProcessID;
            if pid != 0 && pid != self_pid {
                let nul = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..nul]);
                let name_kind = classify_runner_executable(Path::new(&name));
                if name_kind == "osmat-runner" || name_kind == "legacy-agenthub-runner" {
                    let exe_path = query_process_image_path(pid)
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|| name.clone());
                    let kind = classify_runner_executable(Path::new(&exe_path));
                    if kind == "osmat-runner" || kind == "legacy-agenthub-runner" {
                        found.push(DetectedRunnerProcess {
                            pid,
                            name,
                            exe_path,
                            kind: kind.to_string(),
                        });
                    }
                }
            }
            if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                break;
            }
        }
    }
    unsafe {
        let _ = CloseHandle(snap);
    }
    found.sort_by_key(|p| p.pid);
    found
}

#[cfg(not(windows))]
pub fn list_running_runner_processes() -> Vec<DetectedRunnerProcess> {
    Vec::new()
}

/// Safely terminates ONLY a legacy `agenthub-runner` process re-verified via the SAME open
/// kernel handle (eliminating PID-reuse TOCTOU). Refuses `osmat-runner` or unrelated processes.
#[cfg(windows)]
pub fn terminate_verified_legacy_runner(pid: u32, expected_exe_path: &Path) -> Result<(), String> {
    use windows::Win32::Foundation::{CloseHandle, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };
    if pid == 0 || pid == std::process::id() {
        return Err("Refusing to terminate invalid or self PID".to_string());
    }
    let access = PROCESS_TERMINATE | PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
    let handle = unsafe { OpenProcess(access, false, pid) }
        .map_err(|e| format!("OpenProcess({pid}) failed: {e}"))?;
    let outcome = (|| -> Result<(), String> {
        let live_path = query_image_path_from_handle(handle)
            .ok_or_else(|| format!("PID {pid} image path unavailable on open handle"))?;
        if classify_runner_executable(&live_path) != "legacy-agenthub-runner" {
            return Err(format!(
                "Refusing to terminate non-legacy process at {}",
                live_path.display()
            ));
        }
        if !live_path
            .to_string_lossy()
            .eq_ignore_ascii_case(&expected_exe_path.to_string_lossy())
        {
            return Err(format!(
                "PID {pid} executable path changed ({} != {})",
                live_path.display(),
                expected_exe_path.display()
            ));
        }
        unsafe { TerminateProcess(handle, 0) }
            .map_err(|e| format!("TerminateProcess({pid}) failed: {e}"))?;
        let wait_res = unsafe { WaitForSingleObject(handle, 3500) };
        if wait_res == WAIT_OBJECT_0 {
            Ok(())
        } else if wait_res == WAIT_TIMEOUT {
            Err(format!("WaitForSingleObject({pid}) timed out after 3500ms"))
        } else if wait_res == WAIT_FAILED {
            Err(format!("WaitForSingleObject({pid}) failed"))
        } else {
            Err(format!(
                "WaitForSingleObject({pid}) returned unexpected status 0x{:08X}",
                wait_res.0
            ))
        }
    })();
    unsafe {
        let _ = CloseHandle(handle);
    }
    outcome
}

#[cfg(not(windows))]
pub fn terminate_verified_legacy_runner(_pid: u32, _expected_exe_path: &Path) -> Result<(), String> {
    Err("Legacy runner termination is only supported on Windows".to_string())
}

pub fn default_windows_startup_dir() -> Option<PathBuf> {
    env::var_os("APPDATA")
        .filter(|v| !v.is_empty())
        .map(|base| {
            PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs")
                .join("Startup")
        })
}

fn is_legacy_agenthub_startup_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    if lower.contains("agenthub") && lower.contains("runner") {
        return true;
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(ext.as_str(), "vbs" | "bat" | "cmd" | "ps1") {
        if let Ok(content) = fs::read_to_string(path) {
            if content.to_ascii_lowercase().contains("agenthub-runner") {
                return true;
            }
        }
    }
    false
}

pub fn scan_legacy_autostart_entries_in(startup_dir: Option<&Path>) -> Vec<String> {
    let mut entries = Vec::new();
    if let Some(dir) = startup_dir {
        if let Ok(rd) = fs::read_dir(dir) {
            for item in rd.flatten() {
                let p = item.path();
                if p.is_file() && is_legacy_agenthub_startup_file(&p) {
                    entries.push(p.display().to_string());
                }
            }
        }
    }
    entries.sort();
    entries
}

/// Non-destructively moves legacy `AgentHub Runner.*` Startup folder launchers into
/// `backup_dir` so rollback is always a single file restore.
pub fn backup_and_disable_legacy_startup_files(
    startup_dir: &Path,
    backup_dir: &Path,
) -> Result<Vec<String>, String> {
    let targets = scan_legacy_autostart_entries_in(Some(startup_dir));
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    fs::create_dir_all(backup_dir).map_err(|e| format!("Failed to create startup backup dir: {e}"))?;
    let mut moved = Vec::new();
    for raw in targets {
        let src = PathBuf::from(&raw);
        let Some(fname) = src.file_name() else {
            continue;
        };
        let dst = backup_dir.join(fname);
        if fs::rename(&src, &dst).is_ok() {
            moved.push(raw);
            continue;
        }
        fs::copy(&src, &dst).map_err(|e| format!("Failed to backup {}: {e}", src.display()))?;
        fs::remove_file(&src)
            .map_err(|e| format!("Failed to disable {}: {e}", src.display()))?;
        moved.push(raw);
    }
    Ok(moved)
}

/// Disables legacy Startup launchers only after `osmat-runner` has started successfully.
/// Leaves legacy Startup files untouched when `start_ok` or `disable_legacy_autostart` is false.
pub fn disable_legacy_startup_after_start(
    start_ok: bool,
    disable_legacy_autostart: bool,
    startup_dir: Option<&Path>,
    backup_dir: &Path,
) -> Result<Vec<String>, String> {
    if !start_ok || !disable_legacy_autostart {
        return Ok(Vec::new());
    }
    let Some(dir) = startup_dir else {
        return Ok(Vec::new());
    };
    backup_and_disable_legacy_startup_files(dir, backup_dir)
}

pub fn probe_runner_http_api_status_with_tokens(
    port: u16,
    osmat_dir: &Path,
    legacy_dir: &Path,
    timeout_ms: u64,
) -> RunnerHttpStatusProbe {
    let tokens = read_candidate_local_web_tokens(osmat_dir, legacy_dir);
    let mut http =
        probe_runner_http_api_status(port, tokens.first().map(String::as_str), timeout_ms);
    if matches!(http.status_code, Some(401 | 403)) && tokens.len() > 1 {
        for alt in &tokens[1..] {
            let retry = probe_runner_http_api_status(port, Some(alt.as_str()), timeout_ms);
            if retry.status_code == Some(200) {
                http = retry;
                break;
            }
        }
    }
    http
}

pub fn build_local_runner_live_probe(
    port: u16,
    http: RunnerHttpStatusProbe,
    procs: Vec<DetectedRunnerProcess>,
    legacy_autostart_entries: Vec<String>,
) -> LocalRunnerLiveProbe {
    let preferred = procs
        .iter()
        .find(|p| p.kind == "osmat-runner")
        .or_else(|| procs.first());
    let running_pid = preferred.map(|p| p.pid);
    let running_exe_path = preferred.map(|p| p.exe_path.clone());
    let running_kind = preferred
        .map(|p| p.kind.clone())
        .unwrap_or_else(|| {
            if http.reachable || http.unauthorized {
                "unknown".to_string()
            } else {
                "none".to_string()
            }
        });

    LocalRunnerLiveProbe {
        port,
        http_reachable: http.reachable,
        http_starting: http.starting,
        http_unauthorized: http.unauthorized,
        port_occupied_by_other: http.port_occupied_by_other,
        remote_connected: http.remote_connected,
        remote_enabled: http.remote_enabled,
        remote_endpoint: http.remote_endpoint,
        remote_transport: http.remote_transport,
        host_generation: http.host_generation,
        advertised_workspaces: http.advertised_workspaces,
        duplicate_runners_detected: procs.len() > 1,
        running_processes: procs,
        running_pid,
        running_exe_path,
        running_kind,
        legacy_autostart_entries,
    }
}

pub fn probe_local_runner_live(
    port: u16,
    osmat_dir: &Path,
    legacy_dir: &Path,
) -> LocalRunnerLiveProbe {
    const LIVE_HTTP_TIMEOUT_MS: u64 = 1500;
    let http = probe_runner_http_api_status_with_tokens(
        port,
        osmat_dir,
        legacy_dir,
        LIVE_HTTP_TIMEOUT_MS,
    );
    let procs = list_running_runner_processes();
    let startup_dir = default_windows_startup_dir();
    let legacy_autostart_entries = scan_legacy_autostart_entries_in(startup_dir.as_deref());
    build_local_runner_live_probe(port, http, procs, legacy_autostart_entries)
}

#[cfg(test)]
mod tests {
    use super::probe_runner_http_api_status;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    fn serve_bytes_once(
        payload: &'static [u8],
        delay_before_close_ms: u64,
    ) -> super::RunnerHttpStatusProbe {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 512];
                let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
                let _ = stream.read(&mut req);
                if !payload.is_empty() {
                    let _ = stream.write_all(payload);
                    let _ = stream.flush();
                }
                if delay_before_close_ms > 0 {
                    thread::sleep(Duration::from_millis(delay_before_close_ms));
                }
            }
        });
        let probe = probe_runner_http_api_status(port, None, 150);
        let _ = srv.join();
        probe
    }

    #[test]
    fn treats_read_timeout_without_non_http_data_as_probe_timeout() {
        let silent = serve_bytes_once(b"", 250);
        assert!(!silent.reachable);
        assert!(!silent.port_occupied_by_other);
        assert_eq!(silent.status_code, None);

        let partial_prefix = serve_bytes_once(b"HTTP/1.1", 250);
        assert!(!partial_prefix.reachable);
        assert!(!partial_prefix.port_occupied_by_other);
        assert_eq!(partial_prefix.status_code, None);

        let partial_headers = serve_bytes_once(b"HTTP/1.1 200 OK\r\n", 250);
        assert!(!partial_headers.reachable);
        assert!(!partial_headers.port_occupied_by_other);
        assert_eq!(partial_headers.status_code, Some(200));

        let partial_json_body = serve_bytes_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"type\":\"sta",
            250,
        );
        assert!(!partial_json_body.reachable);
        assert!(!partial_json_body.port_occupied_by_other);
        assert_eq!(partial_json_body.status_code, Some(200));
    }

    #[test]
    fn marks_immediate_close_and_short_non_http_banner_as_occupied() {
        let immediate_eof = serve_bytes_once(b"", 0);
        assert!(!immediate_eof.reachable);
        assert!(immediate_eof.port_occupied_by_other);
        assert_eq!(immediate_eof.status_code, None);

        let short_closed = serve_bytes_once(b"HELLO\r\n", 0);
        assert!(!short_closed.reachable);
        assert!(short_closed.port_occupied_by_other);
        assert_eq!(short_closed.status_code, None);

        let short_open_timeout = serve_bytes_once(b"HELLO\r\n", 250);
        assert!(!short_open_timeout.reachable);
        assert!(short_open_timeout.port_occupied_by_other);
        assert_eq!(short_open_timeout.status_code, None);
    }

    #[test]
    fn classifies_daemon_starting_as_not_reachable_and_not_occupied() {
        let bare = serve_bytes_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 49\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"daemon_starting\"}}",
            0,
        );
        assert!(!bare.reachable);
        assert!(bare.starting);
        assert!(!bare.port_occupied_by_other);
        assert_eq!(bare.status_code, Some(200));

        let enriched = serve_bytes_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 78\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"daemon_starting\",\"remote_transport\":\"relay\"}}",
            0,
        );
        assert!(!enriched.reachable);
        assert!(enriched.starting);
        assert!(!enriched.port_occupied_by_other);
        assert_eq!(enriched.status_code, Some(200));
    }

    #[test]
    fn keeps_other_errors_and_generic_json_occupied_and_genuine_status_reachable() {
        let other_err = serve_bytes_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 45\r\n\r\n{\"type\":\"error\",\"result\":{\"code\":\"other_err\"}}",
            0,
        );
        assert!(!other_err.reachable);
        assert!(other_err.port_occupied_by_other);

        let generic_ok = serve_bytes_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
            0,
        );
        assert!(!generic_ok.reachable);
        assert!(generic_ok.port_occupied_by_other);

        let status = serve_bytes_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 54\r\n\r\n{\"type\":\"status\",\"result\":{\"host_generation\":\"gen-7\"}}",
            0,
        );
        assert!(status.reachable);
        assert!(!status.port_occupied_by_other);
        assert_eq!(status.host_generation.as_deref(), Some("gen-7"));
    }
}
