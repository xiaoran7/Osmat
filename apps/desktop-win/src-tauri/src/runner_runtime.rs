// Author: Tanner
// Osmat v2.6.4 — First-Class Rust `osmat-runner` Lifecycle Supervisor, Legacy Takeover & Win32 Login Autostart
// Delegates config, unified launch spec, live process probing & migration to `osmat-runner` workspace crate.

use osmat_runner::{
    backup_and_disable_legacy_startup_files, build_unified_runner_launch_spec,
    configured_runner_port, default_windows_startup_dir, discover_osmat_runner_binary_full,
    ensure_runner_identity_initialized, inspect_runner_meta, is_ephemeral_workspace_path,
    legacy_agenthub_home_dir, load_runner_prefs_from, migrate_legacy_config_between,
    migrate_legacy_runtime_state_between, osmat_runner_home_dir, probe_local_runner_live,
    save_runner_prefs_to, terminate_verified_legacy_runner, OsmatRunnerPrefs, RunnerWatchdogState,
};
use osmat_win_driver::FloorJobCage;
use serde::Serialize;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use crate::host_runtime::osmat_local_data_dir;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const RUNNER_BOOT_LOG_FILE: &str = "runner-boot.log";
const RUN_REG_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_REG_VALUE_NAME: &str = "OsmatDesktop";

static APP_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static RUNNER_STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
static WATCHDOG_STARTED: AtomicBool = AtomicBool::new(false);
static WATCHDOG_ARMED: AtomicBool = AtomicBool::new(false);
static WATCHDOG_RESET_GEN: AtomicU64 = AtomicU64::new(0);

fn check_shutdown_guard(shutting_down: &AtomicBool) -> Option<RunnerActionOutcome> {
    if shutting_down.load(Ordering::SeqCst) {
        return Some(RunnerActionOutcome {
            ok: false, status: get_osmat_runner_status(),
            message: "Osmat 正在退出，已取消启动 osmat-runner".to_string(),
            error: Some("APP_SHUTTING_DOWN".to_string()),
        });
    }
    None
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerStatus {
    pub state: String,
    pub running: bool,
    pub managed_by_osmat: bool,
    pub supervised_by: String,
    pub binary_found: bool,
    pub binary_name: Option<String>,
    pub binary_path: Option<String>,
    pub running_binary_path: Option<String>,
    pub running_binary_kind: String,
    pub port: u16,
    pub console_url: String,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub bound_gateway: Option<String>,
    pub remote_connected: Option<bool>,
    pub remote_transport: Option<String>,
    pub remote_endpoint: Option<String>,
    pub config_dir: String,
    pub config_source: String,
    pub unified_home_active: bool,
    pub legacy_migration_available: bool,
    pub legacy_autostart_entries: Vec<String>,
    pub auto_start_with_osmat: bool,
    pub launch_at_login: bool,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerActionOutcome {
    pub ok: bool,
    pub status: OsmatRunnerStatus,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationOutcome {
    pub ok: bool,
    pub migrated_files: Vec<String>,
    pub skipped_files: Vec<String>,
    pub target_dir: String,
    pub status: OsmatRunnerStatus,
    pub message: String,
}

fn runner_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn runner_job_cage() -> &'static Mutex<Option<FloorJobCage>> {
    static JOB: OnceLock<Mutex<Option<FloorJobCage>>> = OnceLock::new();
    JOB.get_or_init(|| Mutex::new(None))
}

fn managed_runner_child() -> &'static Mutex<Option<Child>> {
    static CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
    CHILD.get_or_init(|| Mutex::new(None))
}

fn runner_last_error() -> &'static Mutex<Option<String>> {
    static LAST_ERR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    LAST_ERR.get_or_init(|| Mutex::new(None))
}

fn set_last_error(msg: Option<String>) {
    if let Ok(mut g) = runner_last_error().lock() {
        *g = msg;
    }
}

fn get_last_error() -> Option<String> {
    runner_last_error().lock().ok().and_then(|g| g.clone())
}

pub fn discover_osmat_runner_binary(exe_dir: Option<&Path>) -> Option<PathBuf> {
    discover_osmat_runner_binary_full(exe_dir, &osmat_runner_home_dir(), &legacy_agenthub_home_dir())
}

pub fn load_runner_prefs() -> OsmatRunnerPrefs {
    load_runner_prefs_from(&osmat_local_data_dir())
}

pub fn set_runner_auto_start(enabled: bool) -> OsmatRunnerStatus {
    let mut prefs = load_runner_prefs();
    prefs.auto_start_with_osmat = enabled;
    let _ = save_runner_prefs_to(&osmat_local_data_dir(), &prefs);
    if enabled {
        let _ = ensure_osmat_runner_online_if_enabled();
    }
    get_osmat_runner_status()
}

pub fn migrate_legacy_agenthub_config() -> LegacyMigrationOutcome {
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let (migrated_files, skipped_files) = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    let status = get_osmat_runner_status();
    let message = if migrated_files.is_empty() {
        "无需迁移：~/.Osmat/runner/ 已包含最新配置或未检测到旧版 ~/.agenthub 配置".to_string()
    } else {
        format!(
            "已无损迁移 {} 项配置至 ~/.Osmat/runner/（保留原设备标识）",
            migrated_files.len()
        )
    };
    LegacyMigrationOutcome {
        ok: true,
        migrated_files,
        skipped_files,
        target_dir: osmat_dir.display().to_string(),
        status,
        message,
    }
}

pub fn probe_runner_http_status(port: u16, timeout_ms: u64) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = format!("GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    if n < 12 {
        return false;
    }
    let head = String::from_utf8_lossy(&buf[..n]);
    let status_code = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("");
    matches!(status_code, "200" | "401" | "403")
}

fn is_managed_runner_alive() -> Option<u32> {
    let mut guard = managed_runner_child().lock().ok()?;
    let child = guard.as_mut()?;
    match child.try_wait() {
        Ok(None) => Some(child.id()),
        _ => {
            *guard = None;
            None
        }
    }
}

fn reap_managed_runner_locked() {
    let taken_child = managed_runner_child().lock().ok().and_then(|mut g| g.take());
    let taken_job = runner_job_cage().lock().ok().and_then(|mut g| g.take());
    if let Some(cage) = taken_job {
        let _ = cage.terminate(1);
        drop(cage);
    }
    if let Some(mut child) = taken_child {
        let _ = child.kill();
        let _ = child.wait();
    }
}

pub fn stop_managed_runner() {
    APP_SHUTTING_DOWN.store(true, Ordering::SeqCst);
    RUNNER_STOP_REQUESTED.store(true, Ordering::SeqCst);
    WATCHDOG_ARMED.store(false, Ordering::SeqCst);
    reap_managed_runner_locked();
    let _guard = runner_lock().lock().unwrap_or_else(|e| e.into_inner());
    reap_managed_runner_locked();
}

pub fn format_launch_at_login_command(exe_path: &Path) -> String {
    format!("\"{}\" --headless-tray", exe_path.display())
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
pub fn get_launch_at_login() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_VALUE_TYPE,
    };
    let subkey = to_wide_null(RUN_REG_SUBKEY);
    let value_name = to_wide_null(RUN_REG_VALUE_NAME);
    let mut hkey = HKEY::default();
    let open_res = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), Some(0), KEY_READ, &mut hkey)
    };
    if open_res.is_err() {
        return false;
    }
    let mut val_type = REG_VALUE_TYPE(0);
    let mut size: u32 = 0;
    let query_res = unsafe {
        RegQueryValueExW(hkey, PCWSTR(value_name.as_ptr()), None, Some(&mut val_type), None, Some(&mut size))
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    query_res.is_ok() && size >= 4
}

#[cfg(not(windows))]
pub fn get_launch_at_login() -> bool {
    false
}

#[cfg(windows)]
pub fn set_launch_at_login(enabled: bool) -> Result<bool, String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_SET_VALUE, REG_SZ,
    };
    let subkey = to_wide_null(RUN_REG_SUBKEY);
    let value_name = to_wide_null(RUN_REG_VALUE_NAME);
    let mut hkey = HKEY::default();
    let open_res = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), Some(0), KEY_SET_VALUE, &mut hkey)
    };
    if open_res.is_err() {
        return Err(format!("Failed to open HKCU Run key: {open_res:?}"));
    }
    let result = if enabled {
        let exe = env::current_exe().map_err(|e| format!("Failed to resolve current_exe: {e}"))?;
        let cmd_str = format_launch_at_login_command(&exe);
        let wide = to_wide_null(&cmd_str);
        let bytes = unsafe {
            std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * std::mem::size_of::<u16>())
        };
        let res = unsafe { RegSetValueExW(hkey, PCWSTR(value_name.as_ptr()), Some(0), REG_SZ, Some(bytes)) };
        if res.is_ok() { Ok(true) } else { Err(format!("RegSetValueExW failed: {res:?}")) }
    } else {
        let _ = unsafe { RegDeleteValueW(hkey, PCWSTR(value_name.as_ptr())) };
        Ok(false)
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    result
}

#[cfg(not(windows))]
pub fn set_launch_at_login(_enabled: bool) -> Result<bool, String> {
    Ok(false)
}

fn classify_runner_lifecycle_state(
    managed_pid: Option<u32>,
    http_reachable: bool,
    external_pid: Option<u32>,
    binary_found: bool,
) -> &'static str {
    if managed_pid.is_some() {
        "managed_running"
    } else if http_reachable || external_pid.is_some() {
        "external_running"
    } else if binary_found {
        "stopped"
    } else {
        "binary_missing"
    }
}

pub fn get_osmat_runner_status() -> OsmatRunnerStatus {
    let exe_dir = env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from));
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let bin = discover_osmat_runner_binary(exe_dir.as_deref());
    let port = configured_runner_port();
    let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    let prefs = load_runner_prefs();
    let managed_pid = is_managed_runner_alive();
    let live = probe_local_runner_live(port, &osmat_dir, &legacy_dir);

    let state = classify_runner_lifecycle_state(
        managed_pid,
        live.http_reachable,
        live.running_pid,
        bin.is_some(),
    );

    OsmatRunnerStatus {
        state: state.to_string(),
        running: state == "managed_running" || state == "external_running",
        managed_by_osmat: state == "managed_running",
        supervised_by: "tauri-host".to_string(),
        binary_found: bin.is_some(),
        binary_name: bin.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_string()),
        binary_path: bin.as_ref().map(|p| p.display().to_string()),
        running_binary_path: live.running_exe_path,
        running_binary_kind: live.running_kind,
        port,
        console_url: format!("http://127.0.0.1:{port}"),
        device_id: meta.device_id,
        device_name: meta.device_name,
        bound_gateway: meta.bound_gateway,
        remote_connected: live.remote_connected,
        remote_transport: live.remote_transport,
        remote_endpoint: live.remote_endpoint,
        config_dir: meta.config_dir.display().to_string(),
        config_source: meta.config_source,
        unified_home_active: meta.unified_home_active,
        legacy_migration_available: meta.legacy_migration_available,
        legacy_autostart_entries: live.legacy_autostart_entries,
        auto_start_with_osmat: prefs.auto_start_with_osmat,
        launch_at_login: get_launch_at_login(),
        pid: managed_pid.or(live.running_pid),
        last_error: get_last_error(),
    }
}

fn spawn_runner_watchdog_once() {
    if WATCHDOG_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    thread::spawn(|| {
        let mut wd = RunnerWatchdogState::new(Instant::now(), WATCHDOG_RESET_GEN.load(Ordering::SeqCst));
        loop {
            thread::sleep(wd.poll_interval());
            if APP_SHUTTING_DOWN.load(Ordering::SeqCst) { break; }
            wd.sync_reset_epoch(WATCHDOG_RESET_GEN.load(Ordering::SeqCst), Instant::now());
            if !WATCHDOG_ARMED.load(Ordering::SeqCst) || RUNNER_STOP_REQUESTED.load(Ordering::SeqCst) || !load_runner_prefs().auto_start_with_osmat {
                wd.record_idle();
                continue;
            }
            if is_managed_runner_alive().is_some() {
                if wd.record_healthy(Instant::now(), true) { set_last_error(None); }
                continue;
            }
            wd.record_unmanaged_check();
            let port = configured_runner_port();
            let live_now = probe_local_runner_live(port, &osmat_runner_home_dir(), &legacy_agenthub_home_dir());
            if live_now.http_reachable || live_now.running_pid.is_some() {
                if wd.record_healthy(Instant::now(), false) { set_last_error(None); }
                continue;
            }
            let decision = wd.next_restart_decision(Instant::now(), WATCHDOG_RESET_GEN.load(Ordering::SeqCst));
            if let Some(msg) = decision.cooldown_message { set_last_error(Some(msg.to_string())); }
            thread::sleep(decision.delay);
            if APP_SHUTTING_DOWN.load(Ordering::SeqCst) || RUNNER_STOP_REQUESTED.load(Ordering::SeqCst) { continue; }
            if wd.sync_reset_epoch(WATCHDOG_RESET_GEN.load(Ordering::SeqCst), Instant::now()) { continue; }
            let live_after = probe_local_runner_live(port, &osmat_runner_home_dir(), &legacy_agenthub_home_dir());
            if live_after.http_reachable || live_after.running_pid.is_some() {
                if wd.record_healthy(Instant::now(), false) { set_last_error(None); }
                continue;
            }
            let expected_self_gen = WATCHDOG_RESET_GEN.load(Ordering::SeqCst).wrapping_add(1);
            let res = start_osmat_runner(None);
            let gen_after = WATCHDOG_RESET_GEN.load(Ordering::SeqCst);
            if let Some(msg) = wd.record_restart_outcome(res.ok, Instant::now(), expected_self_gen, gen_after) {
                set_last_error(Some(msg.to_string()));
            }
        }
    });
}

fn start_osmat_runner_locked(workspace_path: Option<String>) -> RunnerActionOutcome {
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    WATCHDOG_RESET_GEN.fetch_add(1, Ordering::SeqCst);
    RUNNER_STOP_REQUESTED.store(false, Ordering::SeqCst);

    let current = get_osmat_runner_status();
    if current.state == "managed_running" {
        return RunnerActionOutcome { ok: true, status: current, message: "osmat-runner 已随 Osmat 运行中".to_string(), error: None };
    }
    if current.state == "external_running" {
        if should_arm_runner_watchdog(load_runner_prefs().auto_start_with_osmat, current.binary_found, true) {
            WATCHDOG_ARMED.store(true, Ordering::SeqCst);
            spawn_runner_watchdog_once();
        }
        return RunnerActionOutcome {
            ok: true, status: current,
            message: "检测到外部旧版 Runner 已在运行，已只读复用（关闭旧版后将自动接管启动 osmat-runner）".to_string(),
            error: None,
        };
    }
    let Some(bin_str) = current.binary_path.clone() else {
        let msg = "未找到内置 osmat-runner 可执行文件".to_string();
        set_last_error(Some(msg.clone()));
        return RunnerActionOutcome {
            ok: false,
            status: get_osmat_runner_status(),
            message: msg,
            error: Some("RUNNER_BINARY_NOT_FOUND".to_string()),
        };
    };

    // Losslessly migrate legacy ~/.agenthub state into ~/.Osmat/runner/ before spawning so
    // osmat-runner preserves the exact device_id & binding without registering a duplicate device.
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let _ = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, true);
    let bin_path = Path::new(&bin_str);
    if !osmat_dir.join("identity.json").is_file() {
        let _ = ensure_runner_identity_initialized(bin_path, &osmat_dir);
    }

    let mut requested_workspaces: Vec<PathBuf> = Vec::new();
    if let Some(ws) = workspace_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        requested_workspaces.push(PathBuf::from(ws));
    }
    if let Ok(cwd) = env::current_dir() {
        if cwd.is_dir() && !is_ephemeral_workspace_path(&cwd) { requested_workspaces.push(cwd); }
    }
    if requested_workspaces.is_empty() {
        if let Ok(home) = env::var("USERPROFILE") { requested_workspaces.push(PathBuf::from(home)); }
    }
    let spec = build_unified_runner_launch_spec(bin_path, &osmat_dir, current.port, &requested_workspaces);

    let data_root = osmat_local_data_dir();
    let _ = fs::create_dir_all(&data_root);
    let log_path = data_root.join(RUNNER_BOOT_LOG_FILE);

    let Ok(cage) = FloorJobCage::new() else {
        let msg = "无法初始化 osmat-runner Win32 FloorJobCage".to_string();
        set_last_error(Some(msg.clone()));
        return RunnerActionOutcome {
            ok: false,
            status: get_osmat_runner_status(),
            message: msg,
            error: Some("FLOOR_JOB_FAILED".to_string()),
        };
    };

    let stderr_cfg = fs::File::create(&log_path).map(Stdio::from).unwrap_or_else(|_| Stdio::null());
    let mut cmd = Command::new(&spec.binary_path);
    cmd.args(&spec.args)
        .current_dir(&spec.working_dir)
        .env("OSMAT_RUNNER_HOME", &spec.env_osmat_runner_home)
        .env("OSMAT_EMBEDDED_RUNNER", "1")
        .env("AGENTHUB_NO_TRAY", "true")
        .env("OSMAT_LOCAL_HUB_URL", "http://127.0.0.1:4390")
        .env("OSMAT_LOCAL_HUB_TOKEN", crate::hub_auth::local_hub_api_token())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr_cfg)
        .creation_flags(CREATE_NO_WINDOW);
    let exe = env::current_exe().ok();
    let exe_dir = exe.as_deref().and_then(Path::parent);
    if env::var_os("NODE_BINARY").is_none() {
        if let Some(node) = crate::host_runtime::resolve_node_binary(exe_dir) {
            cmd.env("NODE_BINARY", node);
        }
    }
    if let Some(entry) = exe_dir.and_then(crate::hub_auth::resolve_control_mcp) {
        cmd.env("OSMAT_CONTROL_MCP", entry);
    }
    if let Some(ref id_env) = spec.env_identity {
        cmd.env("AGENT_PLATFORM_IDENTITY", id_env);
    }

    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    if RUNNER_STOP_REQUESTED.load(Ordering::SeqCst) {
        return RunnerActionOutcome {
            ok: false,
            status: get_osmat_runner_status(),
            message: "启动前已收到停止请求".to_string(),
            error: Some("RUNNER_STOP_REQUESTED".to_string()),
        };
    }

    let child = match cage.spawn_command(&mut cmd) {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("启动 osmat-runner 失败: {e}");
            set_last_error(Some(msg.clone()));
            return RunnerActionOutcome {
                ok: false,
                status: get_osmat_runner_status(),
                message: msg,
                error: Some("RUNNER_SPAWN_FAILED".to_string()),
            };
        }
    };

    let child_pid = child.id();
    if let Ok(mut jg) = runner_job_cage().lock() { *jg = Some(cage); }
    if let Ok(mut cg) = managed_runner_child().lock() { *cg = Some(child); }
    crate::tray_and_selftest::spawn_embedded_runner_tray_suppressor(child_pid);

    let mut ready = false;
    let deadline = Instant::now() + Duration::from_millis(8000);
    while Instant::now() < deadline && !APP_SHUTTING_DOWN.load(Ordering::SeqCst) && !RUNNER_STOP_REQUESTED.load(Ordering::SeqCst) {
        if is_managed_runner_alive().is_none() { break; }
        if probe_runner_http_status(current.port, 500) { ready = true; break; }
        thread::sleep(Duration::from_millis(90));
    }
    if !ready && !APP_SHUTTING_DOWN.load(Ordering::SeqCst) && !RUNNER_STOP_REQUESTED.load(Ordering::SeqCst) {
        ready = probe_runner_http_status(current.port, 500);
    }
    if ready && !APP_SHUTTING_DOWN.load(Ordering::SeqCst) && !RUNNER_STOP_REQUESTED.load(Ordering::SeqCst) {
        set_last_error(None);
        WATCHDOG_ARMED.store(true, Ordering::SeqCst);
        spawn_runner_watchdog_once();
        return RunnerActionOutcome { ok: true, status: get_osmat_runner_status(), message: "osmat-runner 已以统一 ~/.Osmat/runner/ 模式启动并就绪".to_string(), error: None };
    }

    reap_managed_runner_locked();
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    let tail = fs::read_to_string(&log_path)
        .ok()
        .map(|s| s.trim().chars().rev().take(200).collect::<String>().chars().rev().collect::<String>())
        .filter(|s| !s.is_empty());
    let err_msg = tail.unwrap_or_else(|| "osmat-runner 启动超时未就绪".to_string());
    set_last_error(Some(err_msg.clone()));
    RunnerActionOutcome {
        ok: false,
        status: get_osmat_runner_status(),
        message: err_msg,
        error: Some("RUNNER_START_TIMEOUT".to_string()),
    }
}

pub fn start_osmat_runner(workspace_path: Option<String>) -> RunnerActionOutcome {
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    let _guard = runner_lock().lock().unwrap_or_else(|e| e.into_inner());
    start_osmat_runner_locked(workspace_path)
}

/// Safely cuts over this machine from an external standalone `agenthub-runner.exe` to
/// Osmat-managed `osmat-runner.exe` using the unified `~/.Osmat/runner/` store.
pub fn takeover_legacy_runner(disable_legacy_autostart: bool) -> RunnerActionOutcome {
    if let Some(outcome) = check_shutdown_guard(&APP_SHUTTING_DOWN) {
        return outcome;
    }
    WATCHDOG_RESET_GEN.fetch_add(1, Ordering::SeqCst);
    let _guard = runner_lock().lock().unwrap_or_else(|e| e.into_inner());
    if is_managed_runner_alive().is_some() {
        return RunnerActionOutcome {
            ok: true,
            status: get_osmat_runner_status(),
            message: "当前已由 Osmat 托管 osmat-runner，无需接管".to_string(),
            error: None,
        };
    }
    let exe_dir = env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from));
    if discover_osmat_runner_binary(exe_dir.as_deref()).is_none() {
        let msg = "未找到内置 osmat-runner 可执行文件，拒绝停止现有外部 Runner".to_string();
        set_last_error(Some(msg.clone()));
        return RunnerActionOutcome {
            ok: false,
            status: get_osmat_runner_status(),
            message: msg,
            error: Some("RUNNER_BINARY_NOT_FOUND".to_string()),
        };
    }

    let port = configured_runner_port();
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let live = probe_local_runner_live(port, &osmat_dir, &legacy_dir);
    let legacy_procs: Vec<_> = live
        .running_processes
        .iter()
        .filter(|p| p.kind == "legacy-agenthub-runner")
        .collect();

    if live.http_reachable && legacy_procs.is_empty() {
        let msg = "端口被非旧版 agenthub-runner 进程占用，为安全起见未自动终止".to_string();
        set_last_error(Some(msg.clone()));
        return RunnerActionOutcome {
            ok: false,
            status: get_osmat_runner_status(),
            message: msg,
            error: Some("NON_LEGACY_PORT_OCCUPANT".to_string()),
        };
    }

    for proc in legacy_procs {
        if let Err(err) = terminate_verified_legacy_runner(proc.pid, Path::new(&proc.exe_path)) {
            set_last_error(Some(err.clone()));
            return RunnerActionOutcome {
                ok: false,
                status: get_osmat_runner_status(),
                message: format!("停止旧版 agenthub-runner 失败: {err}"),
                error: Some("LEGACY_STOP_FAILED".to_string()),
            };
        }
    }

    let release_deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < release_deadline && probe_runner_http_status(port, 150) {
        thread::sleep(Duration::from_millis(120));
    }

    if disable_legacy_autostart {
        if let Some(startup_dir) = default_windows_startup_dir() {
            let backup_dir = osmat_dir.join("legacy-startup-backup");
            let _ = backup_and_disable_legacy_startup_files(&startup_dir, &backup_dir);
        }
    }

    start_osmat_runner_locked(None)
}

pub fn stop_osmat_runner_interactive() -> RunnerActionOutcome {
    RUNNER_STOP_REQUESTED.store(true, Ordering::SeqCst);
    WATCHDOG_ARMED.store(false, Ordering::SeqCst);
    let _guard = runner_lock().lock().unwrap_or_else(|e| e.into_inner());
    let current = get_osmat_runner_status();
    if current.state == "external_running" {
        return RunnerActionOutcome {
            ok: false,
            status: current,
            message: "当前运行的是外部独立启动的 Runner，Osmat 不会强行终止非自身托管进程".to_string(),
            error: Some("EXTERNAL_RUNNER_PROTECTED".to_string()),
        };
    }
    if current.state != "managed_running" {
        return RunnerActionOutcome {
            ok: true,
            status: current,
            message: "osmat-runner 当前未在运行".to_string(),
            error: None,
        };
    }
    reap_managed_runner_locked();
    RunnerActionOutcome {
        ok: true,
        status: get_osmat_runner_status(),
        message: "已安全停止 Osmat 托管的 osmat-runner".to_string(),
        error: None,
    }
}

pub fn restart_osmat_runner() -> RunnerActionOutcome {
    WATCHDOG_RESET_GEN.fetch_add(1, Ordering::SeqCst);
    let stop_res = stop_osmat_runner_interactive();
    if !stop_res.ok {
        return stop_res;
    }
    start_osmat_runner(None)
}

pub fn ensure_osmat_runner_online_if_enabled() -> OsmatRunnerStatus {
    if APP_SHUTTING_DOWN.load(Ordering::SeqCst)
        || env::var("OSMAT_AUTO_START_RUNNER").as_deref() == Ok("0")
        || !load_runner_prefs().auto_start_with_osmat
    {
        return get_osmat_runner_status();
    }
    let current = get_osmat_runner_status();
    if !current.binary_found { return current; }
    if current.state == "external_running" && current.running_binary_kind == "legacy-agenthub-runner" {
        let taken = takeover_legacy_runner(true);
        if taken.ok {
            return taken.status;
        }
    }
    if should_arm_runner_watchdog(true, current.binary_found, current.running) {
        WATCHDOG_ARMED.store(true, Ordering::SeqCst);
        spawn_runner_watchdog_once();
        return current;
    }
    start_osmat_runner(None).status
}

fn should_arm_runner_watchdog(auto_start: bool, binary_found: bool, running: bool) -> bool {
    auto_start && binary_found && running
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn probes_external_runner_status_and_formats_login_command() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
            }
        });
        assert!(probe_runner_http_status(port, 400));
        let _ = srv.join();

        let base = env::temp_dir().join(format!("osmat-runner-prefs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        assert!(load_runner_prefs_from(&base).auto_start_with_osmat);
        assert!(save_runner_prefs_to(&base, &OsmatRunnerPrefs { auto_start_with_osmat: false }));
        assert!(!load_runner_prefs_from(&base).auto_start_with_osmat);
        assert_eq!(
            format_launch_at_login_command(Path::new("C:\\Program Files\\Osmat\\osmat-desktop.exe")),
            "\"C:\\Program Files\\Osmat\\osmat-desktop.exe\" --headless-tray"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn refuses_runner_start_when_app_shutdown_flag_is_set() {
        let inactive = AtomicBool::new(false);
        assert!(check_shutdown_guard(&inactive).is_none());

        let shutting_down = AtomicBool::new(true);
        let outcome = check_shutdown_guard(&shutting_down).expect("must refuse during app shutdown");
        assert!(!outcome.ok);
        assert_eq!(outcome.error.as_deref(), Some("APP_SHUTTING_DOWN"));
        assert!(shutting_down.load(Ordering::SeqCst), "shutdown flag must remain irreversible");
        assert_eq!(classify_runner_lifecycle_state(None, false, Some(47524), true), "external_running");
        assert_eq!(classify_runner_lifecycle_state(Some(100), false, Some(100), true), "managed_running");
        assert_eq!(classify_runner_lifecycle_state(None, false, None, true), "stopped");
        assert_eq!(classify_runner_lifecycle_state(None, false, None, false), "binary_missing");
        assert!(should_arm_runner_watchdog(true, true, true));
        assert!(!should_arm_runner_watchdog(false, true, true));
        assert!(!should_arm_runner_watchdog(true, false, true));
    }
}
