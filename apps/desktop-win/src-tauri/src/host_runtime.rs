// Author: Tanner
// Osmat v2.4.4 — Hub FloorJobCage Lifecycle, /v1/health Readiness & Authenticated Single-Instance IPC

use osmat_win_driver::{verify_floor_job_kernel_reap, FloorJobCage, FloorJobVerificationResult};
use serde::Serialize;
use std::env;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(test)]
use crate::node_probe::parse_node_version_supports_use_env_proxy;
use crate::node_probe::{node_supports_use_env_proxy, probe_where_node};
pub(crate) use crate::single_instance::generate_csprng_hex_token;

const LOCAL_HUB_HOST: &str = "127.0.0.1";
const LOCAL_HUB_PORT: u16 = 4390;
const GRACEFUL_HUB_EXIT_WAIT_MS: u64 = 2_500;
const GRACEFUL_HUB_EXIT_POLL_MS: u64 = 25;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const HUB_TOKEN_MISMATCH_ERROR: &str =
    "Existing local hub on :4390 rejected this desktop session token (possible orphaned hub).";
static HUB_STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

#[path = "host_health_probe.rs"]
mod host_health_probe;

pub(crate) use host_health_probe::is_local_hub_healthy;
use host_health_probe::{
    format_hub_version_mismatch_error, probe_hub_readiness_on_port, HubProbeState,
};
#[cfg(test)]
use host_health_probe::{
    is_valid_osmat_health_http_response, is_valid_osmat_health_http_response_for_version,
    parse_osmat_health_http_response_for_version, HubHealthProbe,
};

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

fn remove_runtime_file_if_pid_matches(dir: &Path, expected_pid: u32) {
    if expected_pid == 0 {
        return;
    }
    let target = dir.join("local-hub-runtime.json");
    let Ok(raw) = fs::read_to_string(&target) else {
        return;
    };
    let trimmed = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return;
    };
    let file_pid = val
        .get("pid")
        .and_then(|v| v.as_u64())
        .and_then(|v| u32::try_from(v).ok());
    if file_pid == Some(expected_pid) {
        let _ = fs::remove_file(&target);
    }
}

fn cleanup_reaped_hub_runtime_file(reaped_pid: u32) {
    let mut dirs = Vec::new();
    if let Some(data_dir) = env::var_os("OSMAT_DATA_DIR").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(data_dir));
    }
    if let Some(home_dir) = env::var_os("OSMAT_HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(home_dir));
    } else if let Some(user_profile) = env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(user_profile).join(".Osmat"));
    }
    for dir in dirs {
        remove_runtime_file_if_pid_matches(&dir, reaped_pid);
    }
}

fn reap_registered_hub_child() {
    let taken_child = managed_hub_child().lock().ok().and_then(|mut g| g.take());
    let taken_job = hub_job_cage().lock().ok().and_then(|mut g| g.take());
    if let Some(child) = taken_child {
        let pid = child.id();
        reap_child_and_job(child, taken_job);
        cleanup_reaped_hub_runtime_file(pid);
    } else if let Some(cage) = taken_job {
        let _ = cage.terminate(1);
        drop(cage);
    }
}

pub(super) fn managed_hub_allows_quit() -> bool {
    let alive = {
        let mut guard = managed_hub_child()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .as_mut()
            .is_some_and(|child| !matches!(child.try_wait(), Ok(Some(_))))
    };
    !alive || crate::hub_auth::hub_allows_quit(LOCAL_HUB_PORT)
}

fn wait_until_exited<F>(timeout: Duration, poll_interval: Duration, mut check_exited: F) -> bool
where
    F: FnMut() -> bool,
{
    let deadline = Instant::now() + timeout;
    loop {
        if check_exited() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(poll_interval);
    }
}

pub fn stop_managed_hub_child() {
    HUB_STOP_REQUESTED.store(true, Ordering::SeqCst);
    let has_managed = managed_hub_child()
        .lock()
        .ok()
        .map(|g| g.is_some())
        .unwrap_or(false);
    if has_managed {
        let token = crate::hub_auth::local_hub_api_token();
        let shutdown_token = crate::hub_auth::local_hub_shutdown_token();
        if crate::hub_auth::request_graceful_hub_shutdown(LOCAL_HUB_PORT, token, shutdown_token) {
            let _ = wait_until_exited(
                Duration::from_millis(GRACEFUL_HUB_EXIT_WAIT_MS),
                Duration::from_millis(GRACEFUL_HUB_EXIT_POLL_MS),
                || {
                    managed_hub_child()
                        .lock()
                        .ok()
                        .and_then(|mut g| g.as_mut().map(|c| matches!(c.try_wait(), Ok(Some(_)))))
                        .unwrap_or(true)
                },
            );
        }
    }
    reap_registered_hub_child();
    let _boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
    reap_registered_hub_child();
}

fn hub_version_mismatch_status(
    found: Option<String>,
    node_path: Option<String>,
    entry_path: Option<String>,
) -> LocalHubBootStatus {
    if should_arm_hub_watchdog_after_failed_boot(HUB_STOP_REQUESTED.load(Ordering::SeqCst), false) {
        crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
    }
    LocalHubBootStatus {
        ok: false,
        healthy: false,
        port: LOCAL_HUB_PORT,
        node_path,
        entry_path,
        api_token: None,
        error: Some(format_hub_version_mismatch_error(
            found.as_deref(),
            env!("CARGO_PKG_VERSION"),
        )),
    }
}

fn hub_token_mismatch_status(
    node_path: Option<String>,
    entry_path: Option<String>,
) -> LocalHubBootStatus {
    if should_arm_hub_watchdog_after_failed_boot(HUB_STOP_REQUESTED.load(Ordering::SeqCst), false) {
        crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
    }
    LocalHubBootStatus {
        ok: false,
        healthy: false,
        port: LOCAL_HUB_PORT,
        node_path,
        entry_path,
        api_token: None,
        error: Some(HUB_TOKEN_MISMATCH_ERROR.to_string()),
    }
}

pub(crate) fn discover_dev_hub_entry(start: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut cur = Some(start);
    for _ in 0..8 {
        let dir = cur?;
        let candidate = dir
            .join("apps")
            .join("server")
            .join("dist")
            .join("index.js");
        if candidate.is_file() {
            return Some((candidate, dir.to_path_buf()));
        }
        cur = dir.parent();
    }
    None
}

pub(crate) fn resolve_node_binary(
    exe_dir: Option<&Path>,
    stop_flag: Option<&AtomicBool>,
) -> Option<PathBuf> {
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
    probe_where_node(stop_flag)
}

fn push_unique_candidate(
    candidates: &mut Vec<(PathBuf, PathBuf)>,
    entry: PathBuf,
    work_dir: PathBuf,
) {
    if !candidates.iter().any(|(e, _)| e == &entry) {
        candidates.push((entry, work_dir));
    }
}

fn resolve_hub_entry_candidates(
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
    data_root: &Path,
    env_hub_entry: Option<&Path>,
    is_debug: bool,
) -> Vec<(PathBuf, PathBuf)> {
    let mut candidates: Vec<(PathBuf, PathBuf)> = Vec::new();
    if let Some(p) = env_hub_entry.filter(|p| p.is_file()) {
        let wd = p
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_root.to_path_buf());
        push_unique_candidate(&mut candidates, p.to_path_buf(), wd);
    }
    if let Some(dir) = exe_dir {
        for bundled in [
            dir.join("hub").join("osmat-hub.mjs"),
            dir.join("resources").join("hub").join("osmat-hub.mjs"),
        ] {
            if bundled.is_file() {
                push_unique_candidate(&mut candidates, bundled, data_root.to_path_buf());
            }
        }
    }
    if is_debug && candidates.is_empty() {
        if let Some(dir) = exe_dir {
            if let Some((entry, wd)) = discover_dev_hub_entry(dir) {
                push_unique_candidate(&mut candidates, entry, wd);
            }
        }
        if let Some(dir) = cwd {
            if let Some((entry, wd)) = discover_dev_hub_entry(dir) {
                push_unique_candidate(&mut candidates, entry, wd);
            }
        }
    }
    candidates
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

fn should_arm_hub_watchdog_after_failed_boot(stop_requested: bool, runtime_missing: bool) -> bool {
    !stop_requested && !runtime_missing
}

pub fn ensure_local_hub_online() -> LocalHubBootStatus {
    if !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        crate::hub_auth::reset_hub_watchdog_backoff();
    }
    ensure_local_hub_online_for_watchdog()
}

fn hub_stop_requested_status(
    node_path: Option<String>,
    entry_path: Option<String>,
) -> LocalHubBootStatus {
    LocalHubBootStatus {
        ok: false,
        healthy: false,
        port: LOCAL_HUB_PORT,
        node_path,
        entry_path,
        api_token: None,
        error: Some("Hub stop requested".to_string()),
    }
}

pub(crate) fn ensure_local_hub_online_for_watchdog() -> LocalHubBootStatus {
    let boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
    let hub_token = crate::hub_auth::local_hub_api_token().to_string();
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return hub_stop_requested_status(None, None);
    }
    match probe_hub_readiness_on_port(LOCAL_HUB_PORT, &hub_token, 1200, 800) {
        HubProbeState::TokenMismatch => {
            return hub_token_mismatch_status(None, None);
        }
        HubProbeState::VersionMismatch(found) => {
            return hub_version_mismatch_status(found, None, None);
        }
        HubProbeState::Ready => {
            crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
            return LocalHubBootStatus {
                ok: true,
                healthy: true,
                port: LOCAL_HUB_PORT,
                node_path: None,
                entry_path: None,
                api_token: Some(hub_token),
                error: None,
            };
        }
        HubProbeState::Unhealthy => {}
    }

    let existing_alive = managed_hub_child()
        .lock()
        .ok()
        .and_then(|mut g| g.as_mut().map(|c| matches!(c.try_wait(), Ok(None))))
        .unwrap_or(false);
    if existing_alive {
        let wait_until = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < wait_until && !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            match probe_hub_readiness_on_port(LOCAL_HUB_PORT, &hub_token, 400, 600) {
                HubProbeState::Ready => {
                    crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
                    return LocalHubBootStatus {
                        ok: true,
                        healthy: true,
                        port: LOCAL_HUB_PORT,
                        node_path: None,
                        entry_path: None,
                        api_token: Some(hub_token),
                        error: None,
                    };
                }
                HubProbeState::TokenMismatch => {
                    return hub_token_mismatch_status(None, None);
                }
                HubProbeState::VersionMismatch(found) => {
                    return hub_version_mismatch_status(found, None, None);
                }
                HubProbeState::Unhealthy => {}
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    reap_registered_hub_child();
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return hub_stop_requested_status(None, None);
    }

    // Release `hub_boot_lock()` before running external Node binary / version probes so
    // `stop_managed_hub_child()` during app quit never deadlocks waiting on a stalled shim.
    drop(boot_guard);

    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));
    let node_bin = resolve_node_binary(exe_dir.as_deref(), Some(&HUB_STOP_REQUESTED));
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return hub_stop_requested_status(node_bin.map(|p| p.display().to_string()), None);
    }
    let Some(node_bin) = node_bin else {
        return LocalHubBootStatus {
            ok: false,
            healthy: false,
            port: LOCAL_HUB_PORT,
            node_path: None,
            entry_path: None,
            api_token: None,
            error: Some(
                "Node.js runtime not found on PATH or standard install locations".to_string(),
            ),
        };
    };

    let data_root = osmat_local_data_dir();
    let _ = fs::create_dir_all(&data_root);
    let env_hub_entry = env::var_os("OSMAT_HUB_ENTRY")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let cwd = env::current_dir().ok();
    let candidates = resolve_hub_entry_candidates(
        exe_dir.as_deref(),
        cwd.as_deref(),
        &data_root,
        env_hub_entry.as_deref(),
        cfg!(debug_assertions),
    );

    if candidates.is_empty() {
        return LocalHubBootStatus {
            ok: false,
            healthy: false,
            port: LOCAL_HUB_PORT,
            node_path: Some(node_bin.display().to_string()),
            entry_path: None,
            api_token: None,
            error: Some(
                "Bundled hub/osmat-hub.mjs not found alongside osmat-desktop.exe".to_string(),
            ),
        };
    }

    let runner_sidecar_bin =
        crate::runner_runtime::discover_osmat_runner_binary(exe_dir.as_deref());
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
    let use_env_proxy = node_supports_use_env_proxy(&node_bin, Some(&HUB_STOP_REQUESTED));
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return hub_stop_requested_status(Some(node_bin.display().to_string()), None);
    }

    let _boot_guard = hub_boot_lock().lock().unwrap_or_else(|e| e.into_inner());
    if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
        return hub_stop_requested_status(Some(node_bin.display().to_string()), None);
    }
    match probe_hub_readiness_on_port(LOCAL_HUB_PORT, &hub_token, 400, 600) {
        HubProbeState::TokenMismatch => {
            return hub_token_mismatch_status(Some(node_bin.display().to_string()), None);
        }
        HubProbeState::VersionMismatch(found) => {
            return hub_version_mismatch_status(found, Some(node_bin.display().to_string()), None);
        }
        HubProbeState::Ready => {
            crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
            return LocalHubBootStatus {
                ok: true,
                healthy: true,
                port: LOCAL_HUB_PORT,
                node_path: Some(node_bin.display().to_string()),
                entry_path: None,
                api_token: Some(hub_token),
                error: None,
            };
        }
        HubProbeState::Unhealthy => {}
    }

    let boot_log_path = data_root.join("hub-boot.log");
    let mut last_err = String::new();
    let mut last_entry: Option<String> = None;

    for (entry, work_dir) in candidates {
        if HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            reap_registered_hub_child();
            return hub_stop_requested_status(
                Some(node_bin.display().to_string()),
                Some(entry.display().to_string()),
            );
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
        cmd.args(["--max-semi-space-size=2", "--heap-growing-percent=10"]);
        if use_env_proxy {
            cmd.arg("--use-env-proxy");
        }
        cmd.arg(&entry)
            .current_dir(&work_dir)
            .env("OSMAT_HOST_PID", &host_pid_str)
            .env("OSMAT_API_TOKEN", &hub_token)
            .env(
                "OSMAT_HOST_SHUTDOWN_TOKEN",
                crate::hub_auth::local_hub_shutdown_token(),
            )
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
        apply_hub_runner_supervision_env(&mut cmd, runner_sidecar_bin.as_deref());
        apply_local_hub_bind_env(&mut cmd);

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
        let mut probe_state = HubProbeState::Unhealthy;
        let mut poll_ms = 25u64;
        while Instant::now() < deadline && !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            match probe_hub_readiness_on_port(LOCAL_HUB_PORT, &hub_token, 350, 800) {
                HubProbeState::Ready => {
                    probe_state = HubProbeState::Ready;
                    break;
                }
                HubProbeState::TokenMismatch => {
                    probe_state = HubProbeState::TokenMismatch;
                    break;
                }
                HubProbeState::VersionMismatch(found) => {
                    probe_state = HubProbeState::VersionMismatch(found);
                    break;
                }
                HubProbeState::Unhealthy => {}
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

        if probe_state == HubProbeState::Ready && !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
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
        if !HUB_STOP_REQUESTED.load(Ordering::SeqCst) {
            match probe_state {
                HubProbeState::TokenMismatch => {
                    return hub_token_mismatch_status(
                        Some(node_bin.display().to_string()),
                        Some(entry.display().to_string()),
                    );
                }
                HubProbeState::VersionMismatch(found) => {
                    return hub_version_mismatch_status(
                        found,
                        Some(node_bin.display().to_string()),
                        Some(entry.display().to_string()),
                    );
                }
                HubProbeState::Ready | HubProbeState::Unhealthy => {}
            }
        }
        let tail = fs::read_to_string(&boot_log_path)
            .ok()
            .and_then(|s| summarize_hub_boot_log(&s));
        last_err = tail
            .unwrap_or_else(|| "Local hub did not become healthy on :4390 within 8s".to_string());
    }

    if should_arm_hub_watchdog_after_failed_boot(HUB_STOP_REQUESTED.load(Ordering::SeqCst), false) {
        crate::hub_auth::spawn_hub_watchdog_once(&HUB_STOP_REQUESTED);
    }

    LocalHubBootStatus {
        ok: false,
        healthy: false,
        port: LOCAL_HUB_PORT,
        node_path: Some(node_bin.display().to_string()),
        entry_path: last_entry,
        api_token: None,
        error: Some(if last_err.is_empty() {
            "Local hub failed to start".to_string()
        } else {
            last_err
        }),
    }
}

pub(crate) fn apply_hub_runner_supervision_env(
    cmd: &mut Command,
    runner_sidecar_bin: Option<&Path>,
) {
    // Rust host exclusively supervises `osmat-runner` under its own FloorJobCage;
    // always prevent Node hub from spawning an uncaged runner even when the binary
    // is absent at hub boot.
    cmd.env("OSMAT_RUNNER_SUPERVISED_BY_HOST", "1");
    cmd.env("OSMAT_AUTO_START_RUNNER", "0");
    if let Some(bin) = runner_sidecar_bin {
        cmd.env("OSMAT_RUNNER_BIN", bin);
        cmd.env("OSMAT_AGENTHUB_RUNNER_BIN", bin);
    }
}

pub(crate) fn apply_local_hub_bind_env(cmd: &mut Command) {
    cmd.env("HOST", LOCAL_HUB_HOST);
    cmd.env("PORT", LOCAL_HUB_PORT.to_string());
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
#[path = "host_runtime_tests.rs"]
mod tests;
