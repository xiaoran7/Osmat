// Author: Tanner
// Osmat v2.4.4 — Hub FloorJobCage Lifecycle, /v1/health Readiness & Authenticated Single-Instance IPC

use osmat_win_driver::{
    verify_floor_job_kernel_reap, FloorJobCage, FloorJobVerificationResult,
};
use serde::Serialize;
use std::collections::hash_map::RandomState;
use std::env;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const SINGLE_INSTANCE_PORT: u16 = 4392;
const LOCAL_HUB_PORT: u16 = 4390;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
static HUB_STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHubBootStatus {
    pub ok: bool,
    pub healthy: bool,
    pub port: u16,
    pub node_path: Option<String>,
    pub entry_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_token: Option<String>,
    pub error: Option<String>,
}

fn hub_boot_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn hub_job_cage() -> &'static Mutex<Option<FloorJobCage>> {
    static JOB: OnceLock<Mutex<Option<FloorJobCage>>> = OnceLock::new();
    JOB.get_or_init(|| Mutex::new(None))
}

fn managed_hub_child() -> &'static Mutex<Option<Child>> {
    static CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
    CHILD.get_or_init(|| Mutex::new(None))
}

pub fn osmat_local_data_dir() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("USERPROFILE")
                .filter(|v| !v.is_empty())
                .map(|p| PathBuf::from(p).join("AppData").join("Local"))
        })
        .unwrap_or_else(env::temp_dir)
        .join("dev.tanner.osmat.desktop")
}

fn reap_child_and_job(mut child: Child, job: Option<FloorJobCage>) {
    if let Some(cage) = job {
        // Kernel-instant atomic process-tree termination (<2ms) via Windows Job Object,
        // avoiding a 150-500ms `taskkill.exe` process spawn on every shutdown.
        let _ = cage.terminate(1);
        drop(cage);
    } else {
        let pid = child.id();
        let _ = Command::new("taskkill.exe")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn reap_registered_hub_child() {
    let taken_child = managed_hub_child().lock().ok().and_then(|mut g| g.take());
    let taken_job = hub_job_cage().lock().ok().and_then(|mut g| g.take());
    if let Some(child) = taken_child {
        reap_child_and_job(child, taken_job);
    } else if let Some(cage) = taken_job {
        let _ = cage.terminate(1);
        drop(cage);
    }
}

pub fn stop_managed_hub_child() {
    HUB_STOP_REQUESTED.store(true, Ordering::SeqCst);
    let has_managed = managed_hub_child().lock().ok().map(|g| g.is_some()).unwrap_or(false);
    if has_managed {
        let token = crate::hub_auth::local_hub_api_token();
        let shutdown_token = crate::hub_auth::local_hub_shutdown_token();
        if crate::hub_auth::request_graceful_hub_shutdown(LOCAL_HUB_PORT, token, shutdown_token) {
            let deadline = Instant::now() + Duration::from_millis(600);
            while Instant::now() < deadline {
                let exited = managed_hub_child()
                    .lock()
                    .ok()
                    .and_then(|mut g| g.as_mut().map(|c| matches!(c.try_wait(), Ok(Some(_)))))
                    .unwrap_or(true);
                if exited {
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
        }
    }
    reap_registered_hub_child();
    let _boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
    reap_registered_hub_child();
}

fn is_valid_osmat_health_http_response(raw: &[u8]) -> bool {
    if raw.len() < 16 {
        return false;
    }
    let text = String::from_utf8_lossy(raw);
    let status_line = text.lines().next().unwrap_or("");
    if !status_line.starts_with("HTTP/1.") || status_line.split_whitespace().nth(1) != Some("200") {
        return false;
    }
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .or_else(|| text.split_once("\n\n").map(|(_, b)| b))
        .unwrap_or("");
    let body_lower = body.to_ascii_lowercase();
    body_lower.contains("osmat") && body_lower.contains("\"ok\"") && body_lower.contains("true")
}

pub(crate) fn is_local_hub_healthy(timeout_ms: u64) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], LOCAL_HUB_PORT));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = b"GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:4390\r\nConnection: close\r\n\r\n";
    if stream.write_all(req).is_err() {
        return false;
    }
    let _ = stream.flush();
    let mut buf = Vec::with_capacity(512);
    if (&mut stream).take(2048).read_to_end(&mut buf).is_err() {
        return false;
    }
    is_valid_osmat_health_http_response(&buf)
}

pub(crate) fn discover_dev_hub_entry(start: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut cur = Some(start);
    for _ in 0..8 {
        let dir = cur?;
        let candidate = dir.join("apps").join("server").join("dist").join("index.js");
        if candidate.is_file() {
            return Some((candidate, dir.to_path_buf()));
        }
        cur = dir.parent();
    }
    None
}

fn parse_node_version_supports_use_env_proxy(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    major >= 24 || (major == 22 && minor >= 16)
}

fn node_supports_use_env_proxy(node_bin: &Path) -> bool {
    Command::new(node_bin)
        .arg("-v")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_node_version_supports_use_env_proxy(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(false)
}

pub(crate) fn resolve_node_binary(exe_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(env_node) = env::var_os("OSMAT_NODE_BIN").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(env_node);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(dir) = exe_dir {
        for relative in [r"hub\node.exe", r"resources\hub\node.exe", "node.exe"] {
            let bundled_node = dir.join(relative);
            if bundled_node.is_file() {
                return Some(bundled_node);
            }
        }
    }
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            for name in ["node.exe", "node"] {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    for (env_key, rel) in [
        ("NVM_SYMLINK", "node.exe"),
        ("ProgramFiles", "nodejs\\node.exe"),
        ("ProgramFiles(x86)", "nodejs\\node.exe"),
        ("LOCALAPPDATA", "Programs\\nodejs\\node.exe"),
    ] {
        if let Some(base) = env::var_os(env_key).filter(|v| !v.is_empty()) {
            let candidate = PathBuf::from(base).join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Ok(output) = Command::new("where.exe")
        .arg("node")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        if output.status.success() {
            if let Some(first) = String::from_utf8_lossy(&output.stdout)
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
            {
                let p = PathBuf::from(first);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn push_unique_candidate(candidates: &mut Vec<(PathBuf, PathBuf)>, entry: PathBuf, work_dir: PathBuf) {
    if !candidates.iter().any(|(e, _)| e == &entry) {
        candidates.push((entry, work_dir));
    }
}

fn summarize_hub_boot_log(raw: &str) -> Option<String> {
    let meaningful: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.contains("ExperimentalWarning:")
                && !line.contains("--trace-warnings")
        })
        .collect();
    let joined = if meaningful.is_empty() {
        raw.lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" | ")
    } else {
        meaningful.join(" | ")
    };
    if joined.is_empty() {
        return None;
    }
    let chars: Vec<char> = joined.chars().collect();
    if chars.len() <= 240 {
        Some(joined)
    } else {
        let tail: String = chars[chars.len() - 240..].iter().collect();
        Some(format!("…{tail}"))
    }
}

pub fn ensure_local_hub_online() -> LocalHubBootStatus {
    let _boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
    let hub_token = crate::hub_auth::local_hub_api_token().to_string();
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return LocalHubBootStatus { ok: false, healthy: false, port: LOCAL_HUB_PORT, node_path: None, entry_path: None, api_token: None, error: Some("Hub stop requested".to_string()) };
    }
    if is_local_hub_healthy(1200) {
        if !crate::hub_auth::verify_local_hub_token_accepted(LOCAL_HUB_PORT, &hub_token, 800) {
            return LocalHubBootStatus {
                ok: false,
                healthy: true,
                port: LOCAL_HUB_PORT,
                node_path: None,
                entry_path: None,
                api_token: None,
                error: Some("Existing local hub on :4390 rejected this desktop session token (possible orphaned hub).".to_string()),
            };
        }
        crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
        return LocalHubBootStatus { ok: true, healthy: true, port: LOCAL_HUB_PORT, node_path: None, entry_path: None, api_token: Some(hub_token), error: None };
    }

    let existing_alive = managed_hub_child()
        .lock()
        .ok()
        .and_then(|mut g| g.as_mut().map(|c| matches!(c.try_wait(), Ok(None))))
        .unwrap_or(false);
    if existing_alive {
        let wait_until = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < wait_until && !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            if is_local_hub_healthy(400) {
                crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
                return LocalHubBootStatus { ok: true, healthy: true, port: LOCAL_HUB_PORT, node_path: None, entry_path: None, api_token: Some(hub_token), error: None };
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    reap_registered_hub_child();
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return LocalHubBootStatus { ok: false, healthy: false, port: LOCAL_HUB_PORT, node_path: None, entry_path: None, api_token: None, error: Some("Hub stop requested".to_string()) };
    }

    let exe_dir = env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from));
    let Some(node_bin) = resolve_node_binary(exe_dir.as_deref()) else {
        return LocalHubBootStatus { ok: false, healthy: false, port: LOCAL_HUB_PORT, node_path: None, entry_path: None, api_token: None, error: Some("Node.js runtime not found on PATH or standard install locations".to_string()) };
    };

    let data_root = osmat_local_data_dir();
    let _ = fs::create_dir_all(&data_root);
    let mut candidates: Vec<(PathBuf, PathBuf)> = Vec::new();
    if let Some(env_entry) = env::var_os("OSMAT_HUB_ENTRY") {
        let p = PathBuf::from(env_entry);
        if p.is_file() {
            let wd = p.parent().map(PathBuf::from).unwrap_or_else(|| data_root.clone());
            push_unique_candidate(&mut candidates, p, wd);
        }
    }
    if let Some(ref dir) = exe_dir {
        for rel in ["hub\\osmat-hub.mjs", "resources\\hub\\osmat-hub.mjs"] {
            let bundled = dir.join(rel);
            if bundled.is_file() {
                push_unique_candidate(&mut candidates, bundled, data_root.clone());
            }
        }
        if let Some((entry, wd)) = discover_dev_hub_entry(dir) {
            push_unique_candidate(&mut candidates, entry, wd);
        }
    }
    let local_cached_hub = data_root.join("hub").join("osmat-hub.mjs");
    if local_cached_hub.is_file() {
        push_unique_candidate(&mut candidates, local_cached_hub, data_root.clone());
    }
    if let Ok(cwd) = env::current_dir() {
        if let Some((entry, wd)) = discover_dev_hub_entry(&cwd) {
            push_unique_candidate(&mut candidates, entry, wd);
        }
    }

    if candidates.is_empty() {
        return LocalHubBootStatus { ok: false, healthy: false, port: LOCAL_HUB_PORT, node_path: Some(node_bin.display().to_string()), entry_path: None, api_token: None, error: Some("Bundled hub/osmat-hub.mjs not found alongside osmat-desktop.exe".to_string()) };
    }

    let runner_sidecar_bin = crate::runner_runtime::discover_osmat_runner_binary(exe_dir.as_deref());
    let runner_home_dir = osmat_runner::osmat_runner_home_dir();
    let win_driver_bin = crate::hub_auth::resolve_win_driver_binary(exe_dir.as_deref());
    let osmat_home_dir = env::var_os("OSMAT_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("USERPROFILE")
                .filter(|v| !v.is_empty())
                .map(|p| PathBuf::from(p).join(".Osmat"))
        });

    let host_pid_str = std::process::id().to_string();
    let use_env_proxy = node_supports_use_env_proxy(&node_bin);
    let boot_log_path = data_root.join("hub-boot.log");
    let mut last_err = String::new();
    let mut last_entry: Option<String> = None;

    for (entry, work_dir) in candidates {
        if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            reap_registered_hub_child();
            return LocalHubBootStatus { ok: false, healthy: false, port: LOCAL_HUB_PORT, node_path: Some(node_bin.display().to_string()), entry_path: Some(entry.display().to_string()), api_token: None, error: Some("Hub stop requested".to_string()) };
        }
        last_entry = Some(entry.display().to_string());
        let Ok(cage) = FloorJobCage::new() else {
            last_err = "Failed to initialize Win32 FloorJobCage".to_string();
            continue;
        };
        let stderr_cfg = fs::File::create(&boot_log_path)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        let mut cmd = Command::new(&node_bin);
        if use_env_proxy {
            cmd.arg("--use-env-proxy");
        }
        cmd.arg(&entry)
            .current_dir(&work_dir)
            .env("OSMAT_HOST_PID", &host_pid_str)
            .env("OSMAT_API_TOKEN", &hub_token)
            .env("OSMAT_HOST_SHUTDOWN_TOKEN", crate::hub_auth::local_hub_shutdown_token())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr_cfg)
            .creation_flags(CREATE_NO_WINDOW);
        if let Some(ref home_dir) = osmat_home_dir {
            let _ = fs::create_dir_all(home_dir);
            cmd.env("OSMAT_HOME", home_dir);
        }
        cmd.env("OSMAT_RUNNER_DIR", &runner_home_dir);
        if let Some(ref drv) = win_driver_bin {
            cmd.env("OSMAT_WIN_DRIVER_BIN", drv);
        }
        if let Some(ref bin) = runner_sidecar_bin {
            cmd.env("OSMAT_RUNNER_BIN", bin);
            cmd.env("OSMAT_AGENTHUB_RUNNER_BIN", bin);
            // Rust host directly supervises `osmat-runner` under its own FloorJobCage;
            // prevent Node hub from racing a duplicate auto-spawn.
            cmd.env("OSMAT_RUNNER_SUPERVISED_BY_HOST", "1");
            cmd.env("OSMAT_AUTO_START_RUNNER", "0");
        }

        let child = match cage.spawn_command(&mut cmd) {
            Ok(c) => c,
            Err(e) => {
                last_err = format!("Failed to spawn local hub: {e}");
                continue;
            }
        };

        // Register FloorJobCage + child handle under lock immediately on spawn (before the 4s /v1/health poll).
        if let Ok(mut jg) = hub_job_cage().lock() {
            *jg = Some(cage);
        }
        if let Ok(mut cg) = managed_hub_child().lock() {
            *cg = Some(child);
        }

        let deadline = Instant::now() + Duration::from_millis(8000);
        let mut online = false;
        let mut poll_ms = 25u64;
        while Instant::now() < deadline && !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            if is_local_hub_healthy(350) {
                online = true;
                break;
            }
            let still_running = managed_hub_child()
                .lock()
                .ok()
                .and_then(|mut g| g.as_mut().map(|c| matches!(c.try_wait(), Ok(None))))
                .unwrap_or(false);
            if !still_running {
                break;
            }
            thread::sleep(Duration::from_millis(poll_ms));
            poll_ms = (poll_ms + 10).min(50);
        }

        if online && !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
            return LocalHubBootStatus {
                ok: true,
                healthy: true,
                port: LOCAL_HUB_PORT,
                node_path: Some(node_bin.display().to_string()),
                entry_path: Some(entry.display().to_string()),
                api_token: Some(hub_token),
                error: None,
            };
        }

        reap_registered_hub_child();
        let tail = fs::read_to_string(&boot_log_path)
            .ok()
            .and_then(|s| summarize_hub_boot_log(&s));
        last_err = tail.unwrap_or_else(|| "Local hub did not become healthy on :4390 within 8s".to_string());
    }

    LocalHubBootStatus {
        ok: false,
        healthy: false,
        port: LOCAL_HUB_PORT,
        node_path: Some(node_bin.display().to_string()),
        entry_path: last_entry,
        api_token: None,
        error: Some(if last_err.is_empty() { "Local hub failed to start".to_string() } else { last_err }),
    }
}

fn instance_token_path() -> PathBuf {
    osmat_local_data_dir().join("instance.token")
}

fn is_valid_instance_token(s: &str) -> bool {
    (32..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(windows)]
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(
        h_algorithm: *mut core::ffi::c_void,
        pb_buffer: *mut u8,
        cb_buffer: u32,
        dw_flags: u32,
    ) -> i32;
}

fn fill_os_csprng_bytes(buf: &mut [u8]) -> bool {
    #[cfg(windows)]
    {
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let status = unsafe {
            BCryptGenRandom(
                core::ptr::null_mut(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        return status == 0;
    }
    #[cfg(not(windows))]
    {
        let _ = buf;
        false
    }
}

pub(crate) fn generate_csprng_hex_token() -> String {
    generate_instance_token()
}

fn generate_instance_token() -> String {
    let mut bytes = [0u8; 16];
    if fill_os_csprng_bytes(&mut bytes) {
        let mut out = String::with_capacity(32);
        for b in bytes {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{b:02x}");
        }
        return out;
    }
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u32(std::process::id());
    h1.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    let mut h2 = RandomState::new().build_hasher();
    h2.write_usize(&h1 as *const _ as usize);
    format!("{:016x}{:016x}", h1.finish(), h2.finish())
}

fn read_instance_token() -> Option<String> {
    let raw = fs::read_to_string(instance_token_path()).ok()?;
    let trimmed = raw.trim();
    if is_valid_instance_token(trimmed) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub fn load_or_create_instance_token() -> String {
    if let Some(existing) = read_instance_token() {
        return existing;
    }
    let token = generate_instance_token();
    let dir = osmat_local_data_dir();
    let _ = fs::create_dir_all(&dir);
    let _ = fs::write(instance_token_path(), format!("{token}\n"));
    token
}

fn parse_authenticated_ipc_line<'a>(line: &'a str, expected_token: &str) -> Option<&'a str> {
    if expected_token.is_empty() {
        return None;
    }
    let (cmd, rest) = line.trim().split_once(char::is_whitespace)?;
    let provided = rest.trim();
    if !constant_time_eq(provided.as_bytes(), expected_token.as_bytes()) {
        return None;
    }
    if cmd.eq_ignore_ascii_case("SHOW")
        || cmd.eq_ignore_ascii_case("QUIT")
        || cmd.eq_ignore_ascii_case("PING")
    {
        Some(cmd)
    } else {
        None
    }
}

fn send_authenticated_command_to_port(
    port: u16,
    cmd: &str,
    token: &str,
) -> Option<crate::window_lifecycle::SingleInstanceAck> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(500);
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));
    let line = format!("{cmd} {token}\n");
    if stream.write_all(line.as_bytes()).is_err() || stream.flush().is_err() {
        return None;
    }
    let mut ack = String::with_capacity(32);
    let mut reader = BufReader::new(&stream).take(64);
    if reader.read_line(&mut ack).is_err() {
        return None;
    }
    crate::window_lifecycle::parse_single_instance_ack(&ack)
}

pub fn send_single_instance_command_with_ack(
    cmd: &str,
) -> Option<crate::window_lifecycle::SingleInstanceAck> {
    let token = read_instance_token()?;
    send_authenticated_command_to_port(SINGLE_INSTANCE_PORT, cmd, &token)
}

pub fn send_single_instance_command(cmd: &str) -> bool {
    send_single_instance_command_with_ack(cmd).is_some()
}

pub fn spawn_coalesced_instance_listener<S, Q>(
    listener: TcpListener,
    expected_token: String,
    mut on_show: S,
    on_quit: Q,
) where
    S: FnMut() + Send + 'static,
    Q: FnOnce() + Send + 'static,
{
    let (show_tx, show_rx) = mpsc::sync_channel::<()>(1);
    thread::spawn(move || {
        while show_rx.recv().is_ok() {
            on_show();
        }
    });

    thread::spawn(move || {
        let io_timeout = Some(Duration::from_millis(500));
        for incoming in listener.incoming() {
            let Ok(mut stream) = incoming else { continue };
            let _ = stream.set_read_timeout(io_timeout);
            let _ = stream.set_write_timeout(io_timeout);
            let mut line = String::with_capacity(64);
            let mut reader = BufReader::new(&stream).take(128);
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let Some(cmd) = parse_authenticated_ipc_line(&line, &expected_token) else {
                continue;
            };
            let ack = crate::window_lifecycle::format_single_instance_ack(std::process::id());
            let _ = stream.write_all(ack.as_bytes());
            let _ = stream.flush();

            if cmd.eq_ignore_ascii_case("QUIT") {
                on_quit();
                break;
            }
            if cmd.eq_ignore_ascii_case("SHOW") {
                let _ = show_tx.try_send(());
            }
        }
    });
}

pub fn cached_verify_floor_job() -> FloorJobVerificationResult {
    static CACHE: OnceLock<Mutex<Option<(Instant, FloorJobVerificationResult)>>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, ref cached)) = *guard {
        // Once kernel Job Object verification succeeds, cache for process lifetime; retry failures after 10s.
        if cached.ok || at.elapsed() < Duration::from_secs(10) {
            return cached.clone();
        }
    }
    let fresh = verify_floor_job_kernel_reap();
    *guard = Some((Instant::now(), fresh.clone()));
    fresh
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authenticated_ipc_parser_enforces_token_and_command_allowlist() {
        let tok = generate_instance_token();
        assert!(is_valid_instance_token(&tok));

        assert_eq!(parse_authenticated_ipc_line(&format!("SHOW {tok}\n"), &tok), Some("SHOW"));
        assert_eq!(parse_authenticated_ipc_line(&format!("quit {tok}\r\n"), &tok), Some("quit"));
        assert_eq!(parse_authenticated_ipc_line("SHOW\n", &tok), None);
        assert_eq!(parse_authenticated_ipc_line("SHOW wrongtoken\n", &tok), None);
        assert_eq!(parse_authenticated_ipc_line(&format!("EXEC {tok}\n"), &tok), None);
    }

    #[test]
    fn non_osmat_port_occupant_fails_handshake_instead_of_false_positive() {
        let fake_server = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = fake_server.local_addr().expect("local_addr").port();
        let server_thread = thread::spawn(move || {
            if let Ok((mut conn, _)) = fake_server.accept() {
                let _ = conn.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
            }
        });

        let tok = generate_instance_token();
        assert_eq!(send_authenticated_command_to_port(port, "SHOW", &tok), None);
        let _ = server_thread.join();
    }

    #[test]
    fn authenticated_ipc_listener_returns_host_pid_and_rejects_wrong_token() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = listener.local_addr().expect("local_addr").port();
        let tok = generate_instance_token();
        spawn_coalesced_instance_listener(listener, tok.clone(), || {}, || {});

        assert_eq!(send_authenticated_command_to_port(port, "PING", "wrongtoken"), None);
        let ack = send_authenticated_command_to_port(port, "PING", &tok);
        assert_eq!(
            ack,
            Some(crate::window_lifecycle::SingleInstanceAck {
                host_pid: Some(std::process::id())
            })
        );
        assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());
    }

    #[test]
    fn health_probe_verifies_osmat_and_ok_in_response_body() {
        let valid = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"service\":\"osmat-hub\",\"version\":\"2.6.2\"}";
        assert!(is_valid_osmat_health_http_response(valid));

        let foreign_200 = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"healthy\",\"service\":\"other-app\"}";
        assert!(!is_valid_osmat_health_http_response(foreign_200));

        let non_200 = b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":false,\"service\":\"osmat-hub\"}";
        assert!(!is_valid_osmat_health_http_response(non_200));
    }

    #[test]
    fn candidate_dedup_and_boot_log_tail_filter_experimental_warnings() {
        let mut list = Vec::new();
        let entry = PathBuf::from("hub\\osmat-hub.mjs");
        push_unique_candidate(&mut list, entry.clone(), PathBuf::from("wd1"));
        push_unique_candidate(&mut list, entry, PathBuf::from("wd2"));
        assert_eq!(list.len(), 1);

        let noisy = "(node:1234) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\
            (Use `node --trace-warnings ...` to show where the warning was created)\n\
            Error: listen EADDRINUSE: address already in use 127.0.0.1:4390\n";
        let summary = summarize_hub_boot_log(noisy).expect("should extract error tail");
        assert!(!summary.contains("ExperimentalWarning"));
        assert!(summary.contains("EADDRINUSE"));
        assert!(parse_node_version_supports_use_env_proxy("v24.14.1\n"));
        assert!(parse_node_version_supports_use_env_proxy("v22.16.0"));
        assert!(!parse_node_version_supports_use_env_proxy("v22.13.0"));
        assert!(!parse_node_version_supports_use_env_proxy("v20.18.1"));
    }
}
