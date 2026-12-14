// Author: Tanner
// Osmat Native Runner Core — Local Session Discovery Across Osmat Native + Multi-CLI Roots

use crate::config::is_ephemeral_workspace_path;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProviderSummary {
    pub provider: String,
    pub root_path: String,
    pub available: bool,
    pub recent_session_files: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerDiscoveryReport {
    pub ok: bool,
    pub osmat_home: String,
    pub providers: Vec<DiscoveredProviderSummary>,
    pub total_recent_artifacts: usize,
    pub clean_workspaces: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOsmatHubSessionsProbe {
    pub hub_reachable: bool,
    pub session_count: usize,
}

fn is_symlink_or_junction(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.is_dir() && (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn count_recent_files(dir: &Path, max_depth: usize, max_count: usize) -> usize {
    if max_depth == 0 || !dir.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0usize;
    for entry in entries.flatten() {
        if total >= max_count {
            break;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_junction(&meta) {
            continue;
        }
        if meta.is_file() {
            if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                if matches!(ext.to_ascii_lowercase().as_str(), "jsonl" | "json" | "sqlite" | "db") {
                    total += 1;
                }
            }
        } else if meta.is_dir() && max_depth > 1 {
            total += count_recent_files(&path, max_depth - 1, max_count - total);
        }
    }
    total
}

/// Filters raw workspace candidate paths into deduplicated, existing, human-readable directories
/// (excluding temporary/e2e/worktree clutter).
pub fn filter_clean_workspaces(candidates: &[PathBuf]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::<String>::new();
    for path in candidates {
        if !path.is_dir() || is_ephemeral_workspace_path(path) {
            continue;
        }
        let normalized = path.display().to_string();
        let key = normalized.replace('\\', "/").to_ascii_lowercase();
        if seen.insert(key) {
            out.push(normalized);
        }
    }
    out
}

pub fn discover_local_agent_providers(user_home: &Path, osmat_home: &Path) -> RunnerDiscoveryReport {
    let specs: [(&str, PathBuf); 5] = [
        ("osmat", osmat_home.to_path_buf()),
        ("claude", user_home.join(".claude").join("projects")),
        ("codex", user_home.join(".codex").join("sessions")),
        ("antigravity", user_home.join(".gemini").join("antigravity").join("brain")),
        ("gemini", user_home.join(".gemini").join("tmp")),
    ];

    let mut providers = Vec::with_capacity(specs.len());
    let mut total_recent_artifacts = 0usize;

    for (provider, root) in specs {
        let available = root.is_dir();
        let count = if available {
            count_recent_files(&root, 3, 250)
        } else {
            0
        };
        total_recent_artifacts += count;
        providers.push(DiscoveredProviderSummary {
            provider: provider.to_string(),
            root_path: root.display().to_string(),
            available,
            recent_session_files: count,
        });
    }

    let mut ws_candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        ws_candidates.push(cwd);
    }
    for rel in ["Projects", "workspace", "Documents"] {
        ws_candidates.push(user_home.join(rel));
    }

    RunnerDiscoveryReport {
        ok: true,
        osmat_home: osmat_home.display().to_string(),
        providers,
        total_recent_artifacts,
        clean_workspaces: filter_clean_workspaces(&ws_candidates),
    }
}

/// Probes local Osmat Hub (`127.0.0.1:<port>/v1/osmat-runner/local-sessions`) read-only
/// so `osmat-runner-native doctor` can surface live Osmat native session count.
pub fn probe_local_osmat_hub_sessions(hub_port: u16, timeout_ms: u64) -> LocalOsmatHubSessionsProbe {
    let addr = SocketAddr::from(([127, 0, 0, 1], hub_port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = format!(
        "GET /v1/osmat-runner/local-sessions HTTP/1.1\r\nHost: 127.0.0.1:{hub_port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return LocalOsmatHubSessionsProbe::default();
    }
    let mut raw = Vec::with_capacity(2048);
    let _ = (&mut stream).take(64 * 1024).read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw);
    let Some((_, body)) = text.split_once("\r\n\r\n").or_else(|| text.split_once("\n\n")) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let count = val.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    LocalOsmatHubSessionsProbe {
        hub_reachable: ok,
        session_count: count,
    }
}

pub fn file_modified_epoch_ms(path: &Path) -> Option<u64> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta.modified().ok()?;
    let dur = mtime.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as u64)
}
