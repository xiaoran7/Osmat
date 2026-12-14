// Author: Tanner
// Osmat v2.6.5 — Per-Launch Hub Auth Token, Graceful WAL Shutdown, Watchdog, Driver Lookup & Desktop Notifications

use crate::host_runtime::{ensure_local_hub_online, generate_csprng_hex_token, is_local_hub_healthy};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
static HUB_WATCHDOG_STARTED: AtomicBool = AtomicBool::new(false);
static NOTIFY_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
const STATIC_NOTIFY_PS_SCRIPT: &str = "Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(4500, $env:OSMAT_NOTIFY_TITLE, $env:OSMAT_NOTIFY_BODY, [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Milliseconds 4800; $n.Dispose()";

pub fn local_hub_api_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(generate_csprng_hex_token).as_str()
}

pub fn local_hub_shutdown_token() -> &'static str {
    static SHUTDOWN_TOKEN: OnceLock<String> = OnceLock::new();
    SHUTDOWN_TOKEN.get_or_init(generate_csprng_hex_token).as_str()
}

fn http_status_is_200(raw: &[u8]) -> bool {
    let text = String::from_utf8_lossy(raw);
    let status_line = text.lines().next().unwrap_or("");
    status_line.starts_with("HTTP/1.") && status_line.split_whitespace().nth(1) == Some("200")
}

/// Verifies an existing local hub on `port` accepts `api_token` on an auth-gated endpoint.
pub fn verify_local_hub_token_accepted(port: u16, api_token: &str, timeout_ms: u64) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));
    let req = format!(
        "GET /v1/sessions?limit=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Osmat-Token: {api_token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity(256);
    let _ = (&mut stream).take(512).read_to_end(&mut buf);
    http_status_is_200(&buf)
}

pub fn resolve_win_driver_binary(exe_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(env_bin) = std::env::var_os("OSMAT_WIN_DRIVER_BIN") {
        let p = PathBuf::from(env_bin);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(dir) = exe_dir {
        for rel in [
            "hub\\osmat-win-driver.exe",
            "resources\\hub\\osmat-win-driver.exe",
            "osmat-win-driver.exe",
            "resources\\osmat-win-driver.exe",
        ] {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        let mut cursor = dir.to_path_buf();
        for _ in 0..6 {
            for rel in [
                "target\\release\\osmat-win-driver.exe",
                "target\\debug\\osmat-win-driver.exe",
                "apps\\desktop-win\\target\\release\\osmat-win-driver.exe",
            ] {
                let candidate = cursor.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            if !cursor.pop() {
                break;
            }
        }
    }
    None
}

/// Sends an authenticated loopback shutdown request and confirms HTTP 200 so Node flushes SQLite WAL before FloorJobCage reap.
pub fn request_graceful_hub_shutdown(port: u16, api_token: &str, shutdown_token: &str) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2200)));
    let req = format!(
        "POST /v1/internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Osmat-Token: {api_token}\r\nX-Osmat-Shutdown-Token: {shutdown_token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity(256);
    let _ = (&mut stream).take(512).read_to_end(&mut buf);
    http_status_is_200(&buf)
}

pub fn spawn_hub_watchdog_once(stop_flag: &'static AtomicBool) {
    if HUB_WATCHDOG_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let _ = thread::Builder::new()
        .name("osmat-hub-watchdog".to_string())
        .spawn(move || {
            let mut consecutive_failures = 0u32;
            loop {
                thread::sleep(Duration::from_secs(5));
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                if is_local_hub_healthy(600)
                    && verify_local_hub_token_accepted(4390, local_hub_api_token(), 600)
                {
                    consecutive_failures = 0;
                    continue;
                }
                consecutive_failures = consecutive_failures.saturating_add(1);
                if consecutive_failures > 5 {
                    for _ in 0..15 {
                        thread::sleep(Duration::from_secs(1));
                        if stop_flag.load(Ordering::SeqCst) {
                            return;
                        }
                    }
                }
                let _ = ensure_local_hub_online();
            }
        });
}

fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|c| match c {
            '\0' | '\r' | '\n' => ' ',
            other => other,
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

struct NotifyInFlightGuard;

impl Drop for NotifyInFlightGuard {
    fn drop(&mut self) {
        NOTIFY_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

/// Native Windows notification (taskbar attention flash + single-flight env-bound balloon toast with zero PowerShell interpolation).
pub fn notify_desktop_native(app: &AppHandle, title: &str, body: &str) -> bool {
    let clean_title = sanitize_notification_text(title, 80);
    let clean_body = sanitize_notification_text(body, 220);
    if clean_title.is_empty() && clean_body.is_empty() {
        return false;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    if NOTIFY_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return true;
    }
    let env_title = if clean_title.is_empty() { "Osmat".to_string() } else { clean_title };
    let env_body = clean_body;
    if thread::Builder::new()
        .name("osmat-notify".to_string())
        .spawn(move || {
            let _guard = NotifyInFlightGuard;
            if let Ok(mut child) = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", STATIC_NOTIFY_PS_SCRIPT])
                .env("OSMAT_NOTIFY_TITLE", &env_title)
                .env("OSMAT_NOTIFY_BODY", &env_body)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
            {
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                loop {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => break,
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                break;
                            }
                            thread::sleep(Duration::from_millis(200));
                        }
                    }
                }
            }
        })
        .is_err()
    {
        NOTIFY_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn local_hub_tokens_are_distinct_stable_and_hex() {
        let t1 = local_hub_api_token();
        let t2 = local_hub_api_token();
        let s1 = local_hub_shutdown_token();
        let s2 = local_hub_shutdown_token();
        assert_eq!(t1, t2);
        assert_eq!(s1, s2);
        assert_ne!(t1, s1);
        assert_eq!(t1.len(), 32);
        assert_eq!(s1.len(), 32);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(s1.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn notify_uses_static_env_script_and_sanitizes_control_chars_without_injection() {
        assert!(STATIC_NOTIFY_PS_SCRIPT.contains("$env:OSMAT_NOTIFY_TITLE"));
        assert!(STATIC_NOTIFY_PS_SCRIPT.contains("$env:OSMAT_NOTIFY_BODY"));
        assert!(!STATIC_NOTIFY_PS_SCRIPT.contains('{'));
        let curly_payload = "Alert \u{2019}; calc.exe #\r\nNext\0Line";
        let sanitized = sanitize_notification_text(curly_payload, 80);
        assert!(!sanitized.contains('\r'));
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\0'));
        assert!(sanitized.contains('\u{2019}'));
    }

    #[test]
    fn graceful_shutdown_sends_both_tokens_and_checks_http_200() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = thread::spawn(move || {
            let (mut conn, _) = listener.accept().expect("accept");
            let mut req_buf = [0u8; 1024];
            let n = conn.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]).to_string();
            let resp = if req.contains("X-Osmat-Token: api123") && req.contains("X-Osmat-Shutdown-Token: shut456") {
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"
            } else {
                "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
            };
            let _ = conn.write_all(resp.as_bytes());
        });
        assert!(request_graceful_hub_shutdown(port, "api123", "shut456"));
        let _ = handle.join();

        let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind2");
        let port2 = listener2.local_addr().expect("addr2").port();
        let handle2 = thread::spawn(move || {
            let (mut conn, _) = listener2.accept().expect("accept2");
            let mut req_buf = [0u8; 512];
            let _ = conn.read(&mut req_buf);
            let _ = conn.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        });
        assert!(!verify_local_hub_token_accepted(port2, "wrong", 500));
        let _ = handle2.join();
    }
}
