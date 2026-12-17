use super::*;
use serde::Deserialize;
use std::path::{Component, Path};

const MAX_DIR_ENTRIES: usize = 200;
const MAX_SCAN_ENTRIES: usize = 10_000;
const MAX_FS_PATH_UTF16: usize = 1024;
const MAX_FS_NAME_UTF16: usize = 256;
const MAX_FS_ERROR_UTF16: usize = 200;
const FS_WORKER_QUEUE_CAP: usize = 16;

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Deserialize)]
pub(crate) struct RemoteFsCommand {
    pub(crate) request_id: String,
    pub(crate) action: String,
    #[serde(default)]
    pub(crate) path: Option<String>,
    #[serde(default)]
    pub(crate) prefix: Option<String>,
    #[serde(default)]
    pub(crate) name: Option<String>,
}

pub(crate) struct FsCommandTaskResult {
    pub(crate) epoch: u64,
    pub(crate) request_id: String,
    pub(crate) frame: Option<Value>,
    pub(crate) authorize_path: Option<PathBuf>,
}

struct FsWorkItem {
    epoch: u64,
    cmd: RemoteFsCommand,
}

const WORKER_IDLE_EXIT: Duration = Duration::from_secs(60);

/// Bounded lazy worker pool for blocking filesystem operations (`list`, `mkdir`, `select`
/// canonicalization) that spawns its worker on first request and exits when idle so
/// idle daemons hold zero extra OS threads.
pub(crate) struct FsWorkerPool {
    worker: LazySingleWorker<FsWorkItem>,
    result_tx: mpsc::Sender<FsCommandTaskResult>,
}

impl FsWorkerPool {
    pub(crate) fn start(result_tx: mpsc::Sender<FsCommandTaskResult>) -> Self {
        Self {
            worker: LazySingleWorker::new(
                "runner-fs-0",
                FS_WORKER_QUEUE_CAP,
                WORKER_IDLE_EXIT,
                1024 * 1024,
            ),
            result_tx,
        }
    }

    pub(crate) fn submit(&self, epoch: u64, cmd: RemoteFsCommand) -> Result<(), RemoteFsCommand> {
        let res_tx = self.result_tx.clone();
        self.worker
            .submit(FsWorkItem { epoch, cmd }, move || {
                move |item: FsWorkItem| {
                    let task_result = execute_fs_work_item(item.epoch, &item.cmd);
                    if res_tx.send(task_result).is_err() {
                        return false;
                    }
                    crate::remote_host::wake::notify();
                    true
                }
            })
            .map_err(|item| item.cmd)
    }
}

fn normalize_display_path(path: &Path) -> String {
    normalize_fs_display_path(path)
}

fn clamped_fs_path(path: &Path) -> String {
    truncate_utf16(&normalize_display_path(path), MAX_FS_PATH_UTF16)
}

fn fs_error_frame(request_id: &str, code: &str) -> Value {
    json!({
        "type": "fs_result",
        "request_id": request_id,
        "ok": false,
        "error": truncate_utf16(code, MAX_FS_ERROR_UTF16),
    })
}

fn enumerate_roots() -> Vec<String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};
        const DRIVE_UNKNOWN: u32 = 0;
        const DRIVE_NO_ROOT_DIR: u32 = 1;
        const DRIVE_REMOTE: u32 = 4;

        let mut roots = Vec::new();
        // SAFETY: `GetLogicalDrives` takes no arguments and returns a bitmask of drives A-Z.
        let mask = unsafe { GetLogicalDrives() };
        for idx in 0..26u32 {
            if (mask & (1u32 << idx)) == 0 {
                continue;
            }
            let letter = (b'A' + idx as u8) as char;
            let wide: Vec<u16> = format!("{letter}:\\\0").encode_utf16().collect();
            // SAFETY: `wide` is a NUL-terminated UTF-16 root path buffer.
            let drive_type = unsafe { GetDriveTypeW(wide.as_ptr()) };
            if matches!(drive_type, DRIVE_UNKNOWN | DRIVE_NO_ROOT_DIR | DRIVE_REMOTE) {
                continue;
            }
            roots.push(format!("{letter}:/"));
        }
        if roots.is_empty() {
            roots.push("C:/".to_string());
        }
        roots
    }
    #[cfg(not(windows))]
    {
        vec!["/".to_string()]
    }
}

fn is_unc_or_device_path(raw: &str) -> bool {
    raw.starts_with(r"\\") || raw.starts_with("//")
}

fn resolve_target_dir(raw_path: Option<&str>) -> Result<PathBuf, String> {
    let home = crate::collectors::home_dir();
    let candidate = match raw_path.map(str::trim).filter(|s| !s.is_empty()) {
        None => home
            .clone()
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from(".")),
        Some(p) => {
            if p.encode_utf16().count() > MAX_FS_PATH_UTF16
                || p.chars().any(|c| c == '\0' || c.is_control())
                || is_unc_or_device_path(p)
            {
                return Err("invalid_fs_path".to_string());
            }
            if p == "~" {
                home.clone().ok_or_else(|| "home_unavailable".to_string())?
            } else if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
                let has_drive_prefix = rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                    && rest.as_bytes().get(1) == Some(&b':');
                if rest.starts_with('/')
                    || rest.starts_with('\\')
                    || has_drive_prefix
                    || is_unc_or_device_path(rest)
                {
                    return Err("invalid_fs_path".to_string());
                }
                let base = home.clone().ok_or_else(|| "home_unavailable".to_string())?;
                let rel = PathBuf::from(rest);
                if rel
                    .components()
                    .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
                {
                    return Err("invalid_fs_path".to_string());
                }
                base.join(rel)
            } else {
                #[cfg(windows)]
                let pb = if p.len() == 2
                    && p.as_bytes()[0].is_ascii_alphabetic()
                    && p.as_bytes()[1] == b':'
                {
                    PathBuf::from(format!("{p}\\"))
                } else {
                    PathBuf::from(p)
                };
                #[cfg(not(windows))]
                let pb = PathBuf::from(p);
                if pb.components().any(|c| matches!(c, Component::ParentDir)) {
                    return Err("invalid_fs_path".to_string());
                }
                #[cfg(windows)]
                {
                    use std::path::Prefix;
                    let mut comps = pb.components();
                    match (comps.next(), comps.next()) {
                        (Some(Component::Prefix(prefix)), Some(Component::RootDir))
                            if matches!(prefix.kind(), Prefix::Disk(_)) => {}
                        _ => return Err("invalid_fs_path".to_string()),
                    }
                }
                #[cfg(not(windows))]
                {
                    if !pb.is_absolute() {
                        return Err("invalid_fs_path".to_string());
                    }
                }
                pb
            }
        }
    };
    let canonical = dunce::canonicalize(&candidate).map_err(|_| "path_not_found".to_string())?;
    let canon_raw = canonical.to_string_lossy();
    if canon_raw.starts_with(r"\\?\UNC\")
        || (canon_raw.starts_with(r"\\") && !canon_raw.starts_with(r"\\?\"))
    {
        return Err("invalid_fs_path".to_string());
    }
    if !canonical.is_dir() {
        return Err("not_a_directory".to_string());
    }
    Ok(canonical)
}

fn validate_folder_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.encode_utf16().count() > 120
        || trimmed == "."
        || trimmed == ".."
        || trimmed.ends_with('.')
        || trimmed.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    '/' | '\\' | '\0' | '<' | '>' | ':' | '"' | '|' | '?' | '*'
                )
        })
    {
        return Err("invalid_folder_name".to_string());
    }
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
        return Err("invalid_folder_name".to_string());
    }
    Ok(trimmed.to_string())
}

fn is_reparse_or_symlink(entry: &std::fs::DirEntry, ft: &std::fs::FileType) -> bool {
    if ft.is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        entry
            .metadata()
            .is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    }
    #[cfg(not(windows))]
    {
        let _ = entry;
        false
    }
}

fn is_safe_directory_entry(entry: &std::fs::DirEntry) -> bool {
    let Ok(ft) = entry.file_type() else {
        return false;
    };
    let path = entry.path();
    if is_reparse_or_symlink(entry, &ft) {
        if let Ok(target) = std::fs::read_link(&path)
            && is_unc_or_device_path(&target.to_string_lossy())
        {
            return false;
        }
        let Ok(resolved) = dunce::canonicalize(&path) else {
            return false;
        };
        let resolved_raw = resolved.to_string_lossy();
        if resolved_raw.starts_with(r"\\?\UNC\")
            || (resolved_raw.starts_with(r"\\") && !resolved_raw.starts_with(r"\\?\"))
        {
            return false;
        }
        return resolved.is_dir() && !is_forbidden_workspace_dir(&resolved);
    }
    ft.is_dir() && !is_forbidden_workspace_dir(&path)
}

pub(crate) fn list_directories_response(
    request_id: &str,
    path: Option<&str>,
    prefix: Option<&str>,
) -> Value {
    let canonical = match resolve_target_dir(path) {
        Ok(dir) => dir,
        Err(err) => return fs_error_frame(request_id, &err),
    };
    if is_forbidden_browse_dir(&canonical) {
        return fs_error_frame(request_id, "workspace_path_forbidden");
    }
    let read_iter = match std::fs::read_dir(&canonical) {
        Ok(it) => it,
        Err(err) => {
            let code = match err.kind() {
                std::io::ErrorKind::PermissionDenied => "permission_denied",
                std::io::ErrorKind::NotFound => "path_not_found",
                _ => "read_dir_failed",
            };
            return fs_error_frame(request_id, code);
        }
    };

    let prefix_clean = prefix.map(str::trim).unwrap_or("");
    let prefix_lower = prefix_clean.to_ascii_lowercase();
    let show_hidden = prefix_clean.starts_with('.');

    let mut dirs: Vec<(String, String, String)> = Vec::new();
    let mut scanned = 0usize;
    let mut scan_truncated = false;
    for entry in read_iter.flatten() {
        scanned += 1;
        if scanned > MAX_SCAN_ENTRIES {
            scan_truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty()
            || is_sensitive_dir_entry_name(&name)
            || (!show_hidden && name.starts_with('.'))
        {
            continue;
        }
        if !is_safe_directory_entry(&entry) {
            continue;
        }
        let name_lower = name.to_ascii_lowercase();
        if !prefix_lower.is_empty() && !name_lower.contains(&prefix_lower) {
            continue;
        }
        let full = normalize_display_path(&entry.path());
        if name.encode_utf16().count() > MAX_FS_NAME_UTF16
            || full.encode_utf16().count() > MAX_FS_PATH_UTF16
        {
            continue;
        }
        dirs.push((name_lower, name, full));
    }

    dirs.sort_by(|a, b| {
        if !prefix_lower.is_empty() {
            let a_starts = a.0.starts_with(&prefix_lower);
            let b_starts = b.0.starts_with(&prefix_lower);
            if a_starts != b_starts {
                return b_starts.cmp(&a_starts);
            }
        }
        a.0.cmp(&b.0)
    });

    let has_more = scan_truncated || dirs.len() > MAX_DIR_ENTRIES;
    dirs.truncate(MAX_DIR_ENTRIES);
    let entries: Vec<Value> = dirs
        .into_iter()
        .map(|(_, name, full_path)| json!({ "name": name, "path": full_path }))
        .collect();

    let current_path = clamped_fs_path(&canonical);
    let parent_path = canonical
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && *p != canonical)
        .map(clamped_fs_path);
    let home_path = crate::collectors::home_dir().map(|h| clamped_fs_path(&h));

    json!({
        "type": "fs_result",
        "request_id": request_id,
        "ok": true,
        "current_path": current_path,
        "display_path": current_path,
        "parent_path": parent_path,
        "home_path": home_path,
        "roots": enumerate_roots(),
        "entries": entries,
        "has_more": has_more,
    })
}

pub(crate) fn mkdir_response(request_id: &str, path: Option<&str>, name: Option<&str>) -> Value {
    let base = match resolve_target_dir(path) {
        Ok(dir) => dir,
        Err(err) => return fs_error_frame(request_id, &err),
    };
    if is_forbidden_workspace_dir(&base) {
        return fs_error_frame(request_id, "workspace_path_forbidden");
    }
    let folder_name = match name
        .ok_or("invalid_folder_name")
        .and_then(|n| validate_folder_name(n).map_err(|_| "invalid_folder_name"))
    {
        Ok(valid) => valid,
        Err(err) => return fs_error_frame(request_id, err),
    };
    let target = base.join(&folder_name);
    if is_sensitive_dir_entry_name(&folder_name) || is_forbidden_workspace_dir(&target) {
        return fs_error_frame(request_id, "workspace_path_forbidden");
    }
    match std::fs::create_dir(&target) {
        Ok(()) => {
            let created = dunce::canonicalize(&target).unwrap_or(target);
            json!({
                "type": "fs_result",
                "request_id": request_id,
                "ok": true,
                "created_path": clamped_fs_path(&created),
            })
        }
        Err(err) => {
            let code = match err.kind() {
                std::io::ErrorKind::AlreadyExists => "folder_already_exists",
                std::io::ErrorKind::PermissionDenied => "permission_denied",
                std::io::ErrorKind::NotFound => "path_not_found",
                _ => "mkdir_failed",
            };
            fs_error_frame(request_id, code)
        }
    }
}

pub(crate) fn finalize_select_workspace<T: NativeTransport>(
    durable: &mut DurableHost<T>,
    request_id: &str,
    canonical: PathBuf,
) -> (Value, bool) {
    match durable.host.authorize_workspace(canonical) {
        Ok(authorized) => {
            if let Err(err) = durable.journal.save_authorized_workspace(&authorized) {
                eprintln!("[Runner] Failed to persist authorized workspace: {err}");
            }
            let raw = authorized.to_string_lossy();
            let ws_id = crate::privacy::workspace_id_for_path(&raw);
            let label = truncate_utf16(
                &crate::privacy::workspace_display_path(&raw),
                MAX_WORKSPACE_LABEL_UTF16,
            );
            (
                json!({
                    "type": "fs_result",
                    "request_id": request_id,
                    "ok": true,
                    "workspace_id": ws_id,
                    "label": label,
                    "display_path": clamped_fs_path(&authorized),
                }),
                true,
            )
        }
        Err(err) => (fs_error_frame(request_id, &err.code), false),
    }
}

fn execute_fs_work_item(epoch: u64, cmd: &RemoteFsCommand) -> FsCommandTaskResult {
    match cmd.action.as_str() {
        "list" => FsCommandTaskResult {
            epoch,
            request_id: cmd.request_id.clone(),
            frame: Some(list_directories_response(
                &cmd.request_id,
                cmd.path.as_deref(),
                cmd.prefix.as_deref(),
            )),
            authorize_path: None,
        },
        "mkdir" => FsCommandTaskResult {
            epoch,
            request_id: cmd.request_id.clone(),
            frame: Some(mkdir_response(
                &cmd.request_id,
                cmd.path.as_deref(),
                cmd.name.as_deref(),
            )),
            authorize_path: None,
        },
        "select" => match resolve_target_dir(cmd.path.as_deref()) {
            Ok(canonical) if is_forbidden_workspace_dir(&canonical) => FsCommandTaskResult {
                epoch,
                request_id: cmd.request_id.clone(),
                frame: Some(fs_error_frame(&cmd.request_id, "workspace_path_forbidden")),
                authorize_path: None,
            },
            Ok(canonical) => FsCommandTaskResult {
                epoch,
                request_id: cmd.request_id.clone(),
                frame: None,
                authorize_path: Some(canonical),
            },
            Err(err) => FsCommandTaskResult {
                epoch,
                request_id: cmd.request_id.clone(),
                frame: Some(fs_error_frame(&cmd.request_id, &err)),
                authorize_path: None,
            },
        },
        _ => FsCommandTaskResult {
            epoch,
            request_id: cmd.request_id.clone(),
            frame: Some(fs_error_frame(&cmd.request_id, "unknown_fs_action")),
            authorize_path: None,
        },
    }
}

pub(crate) fn handle_fs_command_frame<T: NativeTransport>(
    epoch: u64,
    frame: &Value,
    durable: &mut DurableHost<T>,
    send_control: &mut impl FnMut(NetworkSend),
    fs_pool: Option<&FsWorkerPool>,
    codex_binary: Option<&Path>,
    cached_models: Option<&CompressedJsonCache>,
    cached_discovery: Option<&CompressedJsonCache>,
    device_name: &crate::device_name::DeviceNameSource,
) -> Result<()> {
    let cmd = match serde_json::from_value::<RemoteFsCommand>(frame.clone()) {
        Ok(cmd) => cmd,
        Err(_) => {
            let req_id = frame
                .get("request_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !req_id.is_empty() {
                send_control(NetworkSend::FsResponse(
                    epoch,
                    fs_error_frame(req_id, "invalid_fs_command"),
                ));
            }
            return Ok(());
        }
    };

    if let Some(pool) = fs_pool {
        if let Err(rejected) = pool.submit(epoch, cmd) {
            send_control(NetworkSend::FsResponse(
                epoch,
                fs_error_frame(&rejected.request_id, "fs_busy"),
            ));
        }
        return Ok(());
    }

    // Synchronous fallback for unit tests without a background worker pool.
    let result = execute_fs_work_item(epoch, &cmd);
    if let Some(canonical) = result.authorize_path {
        let (payload, authorized) =
            finalize_select_workspace(durable, &result.request_id, canonical);
        if authorized {
            let models_val = cached_models.and_then(CompressedJsonCache::inflate);
            let discovery_val = cached_discovery.and_then(CompressedJsonCache::inflate);
            let ready = remote_ready_payload(
                durable,
                codex_binary,
                models_val.as_ref(),
                discovery_val.as_ref(),
                device_name,
            );
            if let Err(err) = durable.journal.enqueue_remote(&ready) {
                eprintln!("[Runner] Failed to enqueue ready payload after fs select: {err}");
            }
        }
        send_control(NetworkSend::FsResponse(epoch, payload));
    } else if let Some(payload) = result.frame {
        send_control(NetworkSend::FsResponse(epoch, payload));
    }
    Ok(())
}

#[cfg(test)]
#[path = "fs_commands_tests.rs"]
mod tests;
