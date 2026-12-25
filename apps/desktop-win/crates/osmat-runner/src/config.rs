// Author: Tanner
// Osmat Native Runner Core — Unified ~/.Osmat/runner/ Config Store, Legacy ~/.agenthub/ Migration & Binary Discovery
// Upstream protocol attribution: xiaoran7/agenthub (MIT)

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

pub const DEFAULT_RUNNER_PORT: u16 = 4200;
const RUNNER_PREFS_FILE: &str = "runner-prefs.json";
const TRACKED_RUNNER_FILES: [&str; 3] = ["identity.json", "device.json", "binding.json"];
const LOCAL_WEB_TOKEN_FILE: &str = "local-web.token";
const RUNNER_DB_FILE: &str = "agenthub.db";
const MTIME_FRESHNESS_TOLERANCE: Duration = Duration::from_millis(50);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerPrefs {
    pub auto_start_with_osmat: bool,
}

impl Default for OsmatRunnerPrefs {
    fn default() -> Self {
        Self {
            auto_start_with_osmat: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerPublicMeta {
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub bound_gateway: Option<String>,
    pub preferred_gateways: Vec<String>,
    pub config_dir: PathBuf,
    pub config_source: String,
    pub legacy_migration_available: bool,
    pub unified_home_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedRunnerLaunchSpec {
    pub binary_path: PathBuf,
    pub identity_path: PathBuf,
    pub db_path: PathBuf,
    pub working_dir: PathBuf,
    pub workspaces: Vec<PathBuf>,
    pub args: Vec<String>,
    pub env_identity: Option<String>,
    pub env_osmat_runner_home: String,
}

pub fn configured_runner_port() -> u16 {
    for key in ["OSMAT_RUNNER_PORT", "OSMAT_AGENTHUB_RUNNER_PORT"] {
        if let Ok(raw) = env::var(key) {
            if let Ok(port) = raw.trim().parse::<u16>() {
                if port >= 1024 {
                    return port;
                }
            }
        }
    }
    DEFAULT_RUNNER_PORT
}

pub fn default_user_home_dir() -> PathBuf {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir)
}

pub fn osmat_home_root() -> PathBuf {
    env::var_os("OSMAT_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_user_home_dir().join(".Osmat"))
}

pub fn osmat_runner_home_dir() -> PathBuf {
    if let Some(raw) = env::var_os("OSMAT_RUNNER_DIR") {
        if let Some(s) = raw.to_str() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        } else if !raw.is_empty() {
            return PathBuf::from(raw);
        }
    }
    osmat_home_root().join("runner")
}

pub fn legacy_agenthub_home_dir() -> PathBuf {
    default_user_home_dir().join(".agenthub")
}

pub fn load_runner_prefs_from(base_dir: &Path) -> OsmatRunnerPrefs {
    let path = base_dir.join(RUNNER_PREFS_FILE);
    let Ok(raw) = fs::read_to_string(&path) else {
        return OsmatRunnerPrefs::default();
    };
    serde_json::from_str::<OsmatRunnerPrefs>(&raw).unwrap_or_default()
}

pub fn save_runner_prefs_to(base_dir: &Path, prefs: &OsmatRunnerPrefs) -> bool {
    let _ = fs::create_dir_all(base_dir);
    let Ok(json) = serde_json::to_string_pretty(prefs) else {
        return false;
    };
    fs::write(base_dir.join(RUNNER_PREFS_FILE), format!("{json}\n")).is_ok()
}

fn read_json_object(path: &Path) -> Option<serde_json::Map<String, serde_json::Value>> {
    let raw = fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.as_object().cloned()
}

fn read_valid_runner_json(
    path: &Path,
    require_device_id: bool,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let obj = read_json_object(path)?;
    if require_device_id && read_non_empty_str(Some(&obj), &["device_id"]).is_none() {
        return None;
    }
    Some(obj)
}

pub fn has_valid_runner_identity(osmat_dir: &Path) -> bool {
    read_valid_runner_json(&osmat_dir.join("identity.json"), true).is_some()
}

fn write_atomic_bytes(dst: &Path, content: &[u8]) -> std::io::Result<()> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = dst.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dst.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    if let Err(err) = fs::write(&tmp, content) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, dst) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn align_mtime_if_newer(src: &Path, dst: &Path) {
    if let (Some(src_mtime), Some(dst_mtime)) = (file_mtime(src), file_mtime(dst)) {
        if src_mtime > dst_mtime {
            if let Ok(file) = fs::File::options().write(true).open(dst) {
                let _ = file.set_modified(src_mtime);
            }
        }
    }
}

/// Redacts embedded `user:pass@` credentials, `?query`, and `#fragment` from diagnostic
/// endpoint URLs while rejecting ASCII control characters and internal whitespace.
pub fn redact_diagnostic_endpoint_url(raw: &str) -> Option<String> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let no_qf = trimmed.split(&['?', '#'][..]).next().unwrap_or(trimmed);
    let (scheme, rest) = no_qf.split_once("://")?;
    if !matches!(
        scheme.to_ascii_lowercase().as_str(),
        "https" | "http" | "wss" | "ws"
    ) {
        return None;
    }
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let host_port = match authority.rsplit_once('@') {
        Some((_, hp)) => hp,
        None => authority,
    };
    if host_port.is_empty() || host_port.contains('\\') || host_port.contains('@') {
        return None;
    }
    if let Some(inner) = host_port.strip_prefix('[') {
        let (host, after) = inner.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        if !after.is_empty() {
            let port_str = after.strip_prefix(':')?;
            if port_str.parse::<u16>().ok().filter(|&p| p > 0).is_none() {
                return None;
            }
        }
    } else if let Some((host, port_str)) = host_port.split_once(':') {
        if host.is_empty() || port_str.parse::<u16>().ok().filter(|&p| p > 0).is_none() {
            return None;
        }
    }
    let clean_path = path.trim_end_matches('/');
    Some(format!("{scheme}://{host_port}{clean_path}"))
}

fn read_non_empty_str(
    map: Option<&serde_json::Map<String, serde_json::Value>>,
    keys: &[&str],
) -> Option<String> {
    let obj = map?;
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(|v| v.as_str()) {
            let clean = s.trim();
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }
    None
}

fn read_string_array(
    map: Option<&serde_json::Map<String, serde_json::Value>>,
    key: &str,
) -> Vec<String> {
    let Some(arr) = map.and_then(|obj| obj.get(key)).and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).ok()?.modified().ok()
}

fn is_file_strictly_newer(candidate: &Path, baseline: &Path) -> bool {
    let (Some(cand), Some(base)) = (file_mtime(candidate), file_mtime(baseline)) else {
        return false;
    };
    cand.duration_since(base)
        .map(|delta| delta >= MTIME_FRESHNESS_TOLERANCE)
        .unwrap_or(false)
}

fn is_legacy_runner_file_compatible(
    osmat_dir: &Path,
    legacy_dir: &Path,
    legacy_obj: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    let osmat_identity = read_valid_runner_json(&osmat_dir.join("identity.json"), true);
    let Some(osmat_id) = read_non_empty_str(osmat_identity.as_ref(), &["device_id", "deviceId"]) else {
        return true;
    };
    let file_id = read_non_empty_str(Some(legacy_obj), &["device_id", "deviceId"]);
    if file_id.as_deref().is_some_and(|id| id != osmat_id) {
        return false;
    }
    let legacy_identity = read_valid_runner_json(&legacy_dir.join("identity.json"), true);
    let legacy_id = read_non_empty_str(legacy_identity.as_ref(), &["device_id", "deviceId"]);
    if legacy_id.as_deref().is_some_and(|id| id != osmat_id) {
        return false;
    }
    file_id.as_deref() == Some(osmat_id.as_str())
        || legacy_id.as_deref() == Some(osmat_id.as_str())
}

fn read_freshest_json(
    osmat_dir: &Path,
    legacy_dir: &Path,
    file: &str,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let osmat_path = osmat_dir.join(file);
    let legacy_path = legacy_dir.join(file);
    if file == "identity.json" {
        return read_valid_runner_json(&osmat_path, true)
            .or_else(|| read_valid_runner_json(&legacy_path, true));
    }
    let osmat_obj = read_json_object(&osmat_path);
    let legacy_obj = read_json_object(&legacy_path)
        .filter(|obj| is_legacy_runner_file_compatible(osmat_dir, legacy_dir, obj));
    if osmat_obj.is_some() && legacy_obj.is_some() && is_file_strictly_newer(&legacy_path, &osmat_path) {
        return legacy_obj;
    }
    osmat_obj.or(legacy_obj)
}

/// Returns distinct local loopback auth tokens (`local-web.token`) ordered freshest-first
/// across `~/.Osmat/runner/` and `~/.agenthub/` so transition probing succeeds if either
/// directory owns the running `:4200` daemon. Never serialize these tokens.
pub fn read_candidate_local_web_tokens(osmat_dir: &Path, legacy_dir: &Path) -> Vec<String> {
    let osmat_path = osmat_dir.join(LOCAL_WEB_TOKEN_FILE);
    let legacy_path = legacy_dir.join(LOCAL_WEB_TOKEN_FILE);
    let order = if osmat_path.is_file()
        && legacy_path.is_file()
        && is_file_strictly_newer(&legacy_path, &osmat_path)
    {
        [&legacy_path, &osmat_path]
    } else {
        [&osmat_path, &legacy_path]
    };
    let mut tokens = Vec::new();
    for p in order {
        if let Ok(raw) = fs::read_to_string(p) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && !tokens.iter().any(|t| t == trimmed) {
                tokens.push(trimmed.to_string());
            }
        }
    }
    tokens
}

/// Reads the freshest local loopback auth token (`local-web.token`) strictly for
/// loopback `127.0.0.1:<port>` probing. Never serialize this token into public metadata.
pub fn read_freshest_local_web_token(osmat_dir: &Path, legacy_dir: &Path) -> Option<String> {
    read_candidate_local_web_tokens(osmat_dir, legacy_dir).into_iter().next()
}

/// Strictly inspects ONLY non-secret public metadata (`device_id`, `device_name`, `bound_gateway`,
/// `preferred_gateways`) comparing `~/.Osmat/runner/` and legacy `~/.agenthub/` by mtime so
/// transitional writes in `~/.agenthub/` never appear stale after a prior migration.
pub fn inspect_runner_meta(osmat_dir: &Path, legacy_dir: &Path) -> RunnerPublicMeta {
    let osmat_has_any = TRACKED_RUNNER_FILES.iter().any(|f| osmat_dir.join(f).is_file());
    let legacy_has_any = TRACKED_RUNNER_FILES.iter().any(|f| legacy_dir.join(f).is_file());
    let legacy_migration_available = TRACKED_RUNNER_FILES.iter().any(|f| {
        let legacy_path = legacy_dir.join(f);
        let osmat_path = osmat_dir.join(f);
        let is_identity = *f == "identity.json";
        let Some(legacy_obj) = read_valid_runner_json(&legacy_path, is_identity) else {
            return false;
        };
        let osmat_valid = read_valid_runner_json(&osmat_path, is_identity).is_some();
        if is_identity {
            return !osmat_valid;
        }
        if !is_legacy_runner_file_compatible(osmat_dir, legacy_dir, &legacy_obj) {
            return false;
        }
        !osmat_valid || is_file_strictly_newer(&legacy_path, &osmat_path)
    });

    let (active_dir, config_source) = if osmat_has_any {
        (osmat_dir.to_path_buf(), "osmat-home".to_string())
    } else if legacy_has_any {
        (legacy_dir.to_path_buf(), "agenthub-legacy".to_string())
    } else {
        (osmat_dir.to_path_buf(), "none".to_string())
    };

    let identity = read_freshest_json(osmat_dir, legacy_dir, "identity.json");
    let device = read_freshest_json(osmat_dir, legacy_dir, "device.json");
    let binding = read_freshest_json(osmat_dir, legacy_dir, "binding.json");

    let device_id = read_non_empty_str(identity.as_ref(), &["device_id", "deviceId"]);
    let device_name = read_non_empty_str(device.as_ref(), &["device_name", "name", "deviceName"]);
    let bound_gateway =
        read_non_empty_str(binding.as_ref(), &["gateway", "server", "gateway_url", "gatewayUrl"])
            .and_then(|s| redact_diagnostic_endpoint_url(&s));
    let preferred_gateways = read_string_array(binding.as_ref(), "preferred_gateways")
        .into_iter()
        .filter_map(|s| redact_diagnostic_endpoint_url(&s))
        .collect();
    let unified_home_active = has_valid_runner_identity(osmat_dir);

    RunnerPublicMeta {
        device_id,
        device_name,
        bound_gateway,
        preferred_gateways,
        config_dir: active_dir,
        config_source,
        legacy_migration_available,
        unified_home_active,
    }
}

/// Losslessly copies missing or newer runner files from `~/.agenthub/` into `~/.Osmat/runner/`
/// preserving `device_id`, never overwriting strictly newer Osmat config or deleting legacy files.
pub fn migrate_legacy_config_between(osmat_dir: &Path, legacy_dir: &Path) -> (Vec<String>, Vec<String>) {
    let _ = fs::create_dir_all(osmat_dir);
    let mut migrated = Vec::new();
    let mut skipped = Vec::new();
    for file in TRACKED_RUNNER_FILES {
        let src = legacy_dir.join(file);
        let dst = osmat_dir.join(file);
        if !src.is_file() {
            continue;
        }
        if src == dst {
            skipped.push(file.to_string());
            continue;
        }
        let is_identity = file == "identity.json";
        let Some(src_obj) = read_valid_runner_json(&src, is_identity) else {
            skipped.push(file.to_string());
            continue;
        };
        let dst_valid = read_valid_runner_json(&dst, is_identity).is_some();
        if is_identity && dst_valid {
            skipped.push(file.to_string());
            continue;
        }
        if !is_identity && !is_legacy_runner_file_compatible(osmat_dir, legacy_dir, &src_obj) {
            skipped.push(file.to_string());
            continue;
        }
        if !is_identity && dst_valid && !is_file_strictly_newer(&src, &dst) {
            skipped.push(file.to_string());
            continue;
        }
        match fs::read(&src).and_then(|bytes| write_atomic_bytes(&dst, &bytes)) {
            Ok(()) => {
                align_mtime_if_newer(&src, &dst);
                migrated.push(file.to_string());
            }
            Err(_) => skipped.push(file.to_string()),
        }
    }
    (migrated, skipped)
}

/// Extends lossless migration with `local-web.token` and optional one-time `agenthub.db` copy
/// (safe to copy DB only when no legacy runner process is actively writing its SQLite WAL).
pub fn migrate_legacy_runtime_state_between(
    osmat_dir: &Path,
    legacy_dir: &Path,
    include_db: bool,
) -> (Vec<String>, Vec<String>) {
    let (mut migrated, mut skipped) = migrate_legacy_config_between(osmat_dir, legacy_dir);

    let token_src = legacy_dir.join(LOCAL_WEB_TOKEN_FILE);
    let token_dst = osmat_dir.join(LOCAL_WEB_TOKEN_FILE);
    if token_src.is_file() && token_src != token_dst {
        if let Ok(raw) = fs::read_to_string(&token_src) {
            if !raw.trim().is_empty() {
                let dst_has_token = fs::read_to_string(&token_dst)
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                if !dst_has_token || is_file_strictly_newer(&token_src, &token_dst) {
                    if write_atomic_bytes(&token_dst, raw.as_bytes()).is_ok() {
                        align_mtime_if_newer(&token_src, &token_dst);
                        migrated.push(LOCAL_WEB_TOKEN_FILE.to_string());
                    }
                }
            }
        }
    }

    if include_db {
        let db_src = legacy_dir.join(RUNNER_DB_FILE);
        let db_dst = osmat_dir.join(RUNNER_DB_FILE);
        if db_src.is_file() && !db_dst.is_file() {
            if fs::copy(&db_src, &db_dst).is_ok() {
                migrated.push(RUNNER_DB_FILE.to_string());
                for suffix in ["-wal", "-shm"] {
                    let side_name = format!("{RUNNER_DB_FILE}{suffix}");
                    let side_src = legacy_dir.join(&side_name);
                    let side_dst = osmat_dir.join(&side_name);
                    if side_src.is_file() && !side_dst.is_file() {
                        let _ = fs::copy(&side_src, &side_dst);
                    }
                }
            } else {
                skipped.push(RUNNER_DB_FILE.to_string());
            }
        } else if db_dst.is_file() {
            skipped.push(RUNNER_DB_FILE.to_string());
        }
    }

    (migrated, skipped)
}

/// Returns true when a directory path looks like an ephemeral temp/test/worktree folder
/// that should not clutter advertised workstation workspaces.
pub fn is_ephemeral_workspace_path(path: &Path) -> bool {
    let normalized = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    if normalized.is_empty() {
        return true;
    }
    let ephemeral_markers = [
        "/appdata/local/temp/",
        "/appdata/local/temp",
        "/appdata/local/programs/",
        "/windows/system32",
        "/program files/",
        "/program files (x86)/",
        "/.claude/worktrees/",
        "/e2e-data/",
        "/_scratch/",
        "/probe-workspace",
        "/agenthub-mobile-sandbox/",
    ];
    if ephemeral_markers.iter().any(|m| normalized.contains(m)) {
        return true;
    }
    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
        let lower = name.to_ascii_lowercase();
        if lower.starts_with(".tmp")
            || lower.starts_with("_tmp")
            || lower.starts_with("agenthub-native-")
            || lower.starts_with("osmat-runner-")
            || lower.starts_with("osmat-srv-")
            || lower.starts_with("osmat-p2-")
        {
            return true;
        }
    }
    false
}

/// Initializes a real Ed25519 device identity directly inside `~/.Osmat/runner/identity.json`
/// for first-time installs that have no legacy `~/.agenthub/identity.json` to migrate.
pub fn ensure_runner_identity_initialized(binary_path: &Path, osmat_dir: &Path) -> Result<PathBuf, String> {
    let identity_path = osmat_dir.join("identity.json");
    if read_valid_runner_json(&identity_path, true).is_some() {
        return Ok(identity_path);
    }
    fs::create_dir_all(osmat_dir).map_err(|e| format!("Failed to create runner dir: {e}"))?;
    let mut cmd = Command::new(binary_path);
    cmd.args(["device", "init", "--identity"])
        .arg(&identity_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run osmat-runner device init: {e}"))?;
    if !output.status.success() || read_valid_runner_json(&identity_path, true).is_none() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("osmat-runner device init exited with {:?}", output.status.code())
        } else {
            err
        });
    }
    Ok(identity_path)
}

fn live_codex_endpoint() -> Option<String> {
    if env::var_os("AGENTHUB_CODEX_REMOTE").is_some()
        || env::var_os("AGENTHUB_CODEX_SHARED").is_some()
    {
        return None;
    }
    let path = env::var_os("AGENTHUB_CODEX_SHARED_STATE")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| legacy_agenthub_home_dir().join("codex-shared.json"));
    let state = read_json_object(&path)?;
    let url = state.get("listen_url")?.as_str()?;
    let port = url.strip_prefix("ws://127.0.0.1:")?.parse::<u16>().ok()?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(250)).ok()?;
    Some(url.to_owned())
}

/// Builds unified launch arguments so `osmat-runner.exe` reads/writes strictly from
/// `~/.Osmat/runner/` (`identity.json`, `device.json`, `binding.json`, `local-web.token`,
/// `agenthub.db`) instead of drifting back to `~/.agenthub/`.
pub fn build_unified_runner_launch_spec(
    binary_path: &Path,
    osmat_dir: &Path,
    port: u16,
    requested_workspaces: &[PathBuf],
) -> UnifiedRunnerLaunchSpec {
    let identity_path = osmat_dir.join("identity.json");
    let db_path = osmat_dir.join(RUNNER_DB_FILE);

    let mut clean_workspaces: Vec<PathBuf> = Vec::new();
    let mut seen = HashSet::<String>::new();
    for ws in requested_workspaces {
        if !ws.is_dir() || is_ephemeral_workspace_path(ws) {
            continue;
        }
        let key = ws.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        if seen.insert(key) {
            clean_workspaces.push(ws.clone());
        }
    }
    if clean_workspaces.is_empty() {
        if let Some(first_existing) = requested_workspaces.iter().find(|p| p.is_dir()) {
            clean_workspaces.push(first_existing.clone());
        } else {
            clean_workspaces.push(default_user_home_dir());
        }
    }

    let working_dir = clean_workspaces[0].clone();
    let mut args = Vec::new();
    let env_identity = if identity_path.is_file() {
        let id_str = identity_path.display().to_string();
        args.push("--identity".to_string());
        args.push(id_str.clone());
        Some(id_str)
    } else {
        None
    };

    args.push("web".to_string());
    if let Some(url) = live_codex_endpoint() {
        args.push("--codex-remote".to_string());
        args.push(url);
    }
    args.push("--port".to_string());
    args.push(port.to_string());
    args.push("--open-browser".to_string());
    args.push("false".to_string());
    args.push("--hide-console".to_string());
    args.push("true".to_string());
    args.push("--db".to_string());
    args.push(db_path.display().to_string());
    for ws in &clean_workspaces {
        args.push("--workspace".to_string());
        args.push(ws.display().to_string());
    }

    UnifiedRunnerLaunchSpec {
        binary_path: binary_path.to_path_buf(),
        identity_path,
        db_path,
        working_dir,
        workspaces: clean_workspaces,
        args,
        env_identity,
        env_osmat_runner_home: osmat_dir.display().to_string(),
    }
}

const HOST_WINDOWS_TRIPLE_SUFFIX: &str = if cfg!(target_arch = "aarch64") {
    "aarch64-pc-windows-msvc.exe"
} else {
    "x86_64-pc-windows-msvc.exe"
};

fn join_parts(base: &Path, parts: &[&str]) -> PathBuf {
    parts.iter().fold(base.to_path_buf(), |acc, part| acc.join(part))
}

fn find_dev_staged_runner_for_triple(start: &Path, triple_suffix: &str) -> Option<PathBuf> {
    let mut cur = Some(start);
    for _ in 0..8 {
        let dir = cur?;
        let mut candidates = vec![
            join_parts(dir, &["apps", "desktop-win", "src-tauri", "resources", "runner", "osmat-runner.exe"]),
            join_parts(dir, &["src-tauri", "resources", "runner", "osmat-runner.exe"]),
        ];
        for prefix in ["osmat-runner", "agenthub-runner"] {
            let bin = format!("{prefix}-{triple_suffix}");
            candidates.push(join_parts(dir, &["apps", "desktop-win", "src-tauri", "binaries", &bin]));
            candidates.push(join_parts(dir, &["src-tauri", "binaries", &bin]));
        }
        for candidate in candidates {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        cur = dir.parent();
    }
    None
}

fn find_dev_staged_runner(start: &Path) -> Option<PathBuf> {
    find_dev_staged_runner_for_triple(start, HOST_WINDOWS_TRIPLE_SUFFIX)
}

pub(crate) fn discover_osmat_runner_binary_in_for_triple(
    exe_dir: Option<&Path>,
    osmat_runner_dir: &Path,
    legacy_dir: &Path,
    triple_suffix: &str,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = exe_dir {
        candidates.push(join_parts(dir, &["runner", "osmat-runner.exe"]));
        candidates.push(join_parts(dir, &["resources", "runner", "osmat-runner.exe"]));
        candidates.push(dir.join("osmat-runner.exe"));
        candidates.push(join_parts(dir, &["binaries", "osmat-runner.exe"]));
        let osmat_bin = format!("osmat-runner-{triple_suffix}");
        candidates.push(join_parts(dir, &["binaries", &osmat_bin]));
        candidates.push(dir.join(&osmat_bin));
    }
    candidates.push(osmat_runner_dir.join("osmat-runner.exe"));
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("agenthub-runner.exe"));
        candidates.push(join_parts(dir, &["binaries", "agenthub-runner.exe"]));
        let legacy_bin = format!("agenthub-runner-{triple_suffix}");
        candidates.push(join_parts(dir, &["binaries", &legacy_bin]));
        candidates.push(dir.join(&legacy_bin));
    }
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }
    if let Some(dir) = exe_dir {
        if let Some(dev_bin) = find_dev_staged_runner_for_triple(dir, triple_suffix) {
            return Some(dev_bin);
        }
    }
    for candidate in [
        osmat_runner_dir.join("agenthub-runner.exe"),
        legacy_dir.join("agenthub-runner.exe"),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn discover_osmat_runner_binary_in(
    exe_dir: Option<&Path>,
    osmat_runner_dir: &Path,
    legacy_dir: &Path,
) -> Option<PathBuf> {
    discover_osmat_runner_binary_in_for_triple(
        exe_dir,
        osmat_runner_dir,
        legacy_dir,
        HOST_WINDOWS_TRIPLE_SUFFIX,
    )
}

pub fn discover_osmat_runner_binary_full(
    exe_dir: Option<&Path>,
    osmat_runner_dir: &Path,
    legacy_dir: &Path,
) -> Option<PathBuf> {
    for env_key in ["OSMAT_RUNNER_BIN", "OSMAT_AGENTHUB_RUNNER_BIN"] {
        if let Some(raw) = env::var_os(env_key).filter(|v| !v.is_empty()) {
            let p = PathBuf::from(raw);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(found) = discover_osmat_runner_binary_in(exe_dir, osmat_runner_dir, legacy_dir) {
        return Some(found);
    }
    if let Ok(cwd) = env::current_dir() {
        if let Some(dev_bin) = find_dev_staged_runner(&cwd) {
            return Some(dev_bin);
        }
    }
    if let Some(path_var) = env::var_os("PATH") {
        for name in ["osmat-runner.exe", "agenthub-runner.exe"] {
            for dir in env::split_paths(&path_var) {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}
