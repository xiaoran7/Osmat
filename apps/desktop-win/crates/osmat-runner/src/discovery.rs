// Author: Tanner
// Osmat Native Runner Core — Local Session Discovery Across Osmat Native + Multi-CLI Roots

use crate::config::{is_ephemeral_workspace_path, strip_utf8_bom};
use crate::process_probe::decode_http_body;
use serde::Serialize;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

const DEFAULT_LOCAL_HUB_PORT: u16 = 4390;
const LOCAL_HUB_RUNTIME_FILE: &str = "local-hub-runtime.json";
const LOCAL_HUB_PROBE_MAX_BYTES: u64 = 1024 * 1024;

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
                if matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "jsonl" | "json" | "sqlite" | "db"
                ) {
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

pub fn discover_local_agent_providers(
    user_home: &Path,
    osmat_home: &Path,
) -> RunnerDiscoveryReport {
    let specs: [(&str, PathBuf); 5] = [
        ("osmat", osmat_home.to_path_buf()),
        ("claude", user_home.join(".claude").join("projects")),
        ("codex", user_home.join(".codex").join("sessions")),
        (
            "antigravity",
            user_home.join(".gemini").join("antigravity").join("brain"),
        ),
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocalHubEndpoint {
    pub(crate) addr: SocketAddr,
    pub(crate) host_header: String,
    pub(crate) token: Option<String>,
}

fn sanitize_header_token(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|t| !t.is_empty() && !t.contains('\r') && !t.contains('\n'))
        .map(ToString::to_string)
}

pub(crate) fn parse_loopback_hub_endpoint(raw: &str) -> Option<(SocketAddr, String)> {
    let trimmed = raw.trim();
    if !trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
    {
        return None;
    }
    let authority = trimmed[7..].trim_end_matches('/');
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@') || c.is_whitespace() || c.is_control())
    {
        return None;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, port_part) = rest.split_once(']')?;
        let ip = host.parse::<Ipv6Addr>().ok()?;
        if !ip.is_loopback() {
            return None;
        }
        let port = if port_part.is_empty() {
            80
        } else {
            port_part.strip_prefix(':')?.parse::<u16>().ok()?
        };
        if port == 0 {
            return None;
        }
        return Some((
            SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
            format!("[::1]:{port}"),
        ));
    }
    let (host, port) = if let Some((h, port_str)) = authority.split_once(':') {
        if port_str.contains(':') {
            return None;
        }
        (h, port_str.parse::<u16>().ok()?)
    } else {
        (authority, 80)
    };
    if port == 0 {
        return None;
    }
    if host == "127.0.0.1" {
        return Some((
            SocketAddr::from(([127, 0, 0, 1], port)),
            format!("127.0.0.1:{port}"),
        ));
    }
    if host.eq_ignore_ascii_case("localhost") {
        return Some((
            SocketAddr::from(([127, 0, 0, 1], port)),
            format!("localhost:{port}"),
        ));
    }
    None
}

fn read_runtime_hub_file(path: &Path) -> Option<((SocketAddr, String), Option<String>)> {
    let raw = fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(strip_utf8_bom(&raw)).ok()?;
    let url = val.get("url").and_then(|v| v.as_str())?;
    let parsed_endpoint = parse_loopback_hub_endpoint(url)?;
    let token = sanitize_header_token(val.get("token").and_then(|v| v.as_str()));
    Some((parsed_endpoint, token))
}

fn is_same_hub_origin(a: &(SocketAddr, String), b: &(SocketAddr, String)) -> bool {
    a.0 == b.0 && a.1.eq_ignore_ascii_case(&b.1)
}

pub(crate) fn resolve_local_hub_endpoint_with(
    env_url: Option<&str>,
    env_local_hub_token: Option<&str>,
    env_api_token: Option<&str>,
    env_data_dir: Option<&Path>,
    osmat_home: &Path,
) -> Option<LocalHubEndpoint> {
    let parsed_env_url = env_url.and_then(parse_loopback_hub_endpoint);
    let env_token =
        sanitize_header_token(env_local_hub_token).or_else(|| sanitize_header_token(env_api_token));

    if let (Some((addr, host_header)), Some(token)) = (parsed_env_url.clone(), env_token.clone()) {
        return Some(LocalHubEndpoint {
            addr,
            host_header,
            token: Some(token),
        });
    }

    let explicit_data_dir = env_data_dir.filter(|p| !p.as_os_str().is_empty());
    let candidate = explicit_data_dir
        .unwrap_or(osmat_home)
        .join(LOCAL_HUB_RUNTIME_FILE);

    if let Some((file_endpoint, file_token)) = read_runtime_hub_file(&candidate) {
        if let Some(env_ep) = parsed_env_url {
            let token = if is_same_hub_origin(&env_ep, &file_endpoint) {
                env_token.or(file_token)
            } else {
                env_token
            };
            return Some(LocalHubEndpoint {
                addr: env_ep.0,
                host_header: env_ep.1,
                token,
            });
        }
        return Some(LocalHubEndpoint {
            addr: file_endpoint.0,
            host_header: file_endpoint.1,
            token: env_token.or(file_token),
        });
    }

    if let Some((addr, host_header)) = parsed_env_url {
        return Some(LocalHubEndpoint {
            addr,
            host_header,
            token: env_token,
        });
    }

    if explicit_data_dir.is_some() {
        return None;
    }

    Some(LocalHubEndpoint {
        addr: SocketAddr::from(([127, 0, 0, 1], DEFAULT_LOCAL_HUB_PORT)),
        host_header: format!("127.0.0.1:{DEFAULT_LOCAL_HUB_PORT}"),
        token: env_token,
    })
}

pub(crate) fn resolve_local_hub_endpoint(osmat_home: &Path) -> Option<LocalHubEndpoint> {
    let env_url = env::var("OSMAT_LOCAL_HUB_URL").ok();
    let env_local_hub_token = env::var("OSMAT_LOCAL_HUB_TOKEN").ok();
    let env_api_token = env::var("OSMAT_API_TOKEN").ok();
    let env_data_dir = env::var_os("OSMAT_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    resolve_local_hub_endpoint_with(
        env_url.as_deref(),
        env_local_hub_token.as_deref(),
        env_api_token.as_deref(),
        env_data_dir.as_deref(),
        osmat_home,
    )
}

fn parse_http_status_code(raw: &[u8]) -> Option<u16> {
    let head = String::from_utf8_lossy(&raw[..raw.len().min(256)]);
    let line = head.lines().next()?;
    let mut parts = line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

fn connect_loopback_stream(endpoint: &LocalHubEndpoint, timeout: Duration) -> Option<TcpStream> {
    if let Ok(stream) = TcpStream::connect_timeout(&endpoint.addr, timeout) {
        return Some(stream);
    }
    if endpoint.host_header.starts_with("localhost:") {
        let ipv6_addr = SocketAddr::from((Ipv6Addr::LOCALHOST, endpoint.addr.port()));
        if ipv6_addr != endpoint.addr {
            if let Ok(stream) = TcpStream::connect_timeout(&ipv6_addr, timeout) {
                return Some(stream);
            }
        }
    }
    None
}

pub(crate) fn probe_local_osmat_hub_sessions_at(
    endpoint: &LocalHubEndpoint,
    timeout_ms: u64,
) -> LocalOsmatHubSessionsProbe {
    let timeout = Duration::from_millis(timeout_ms);
    let Some(mut stream) = connect_loopback_stream(endpoint, timeout) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let token_header = endpoint
        .token
        .as_deref()
        .and_then(|t| sanitize_header_token(Some(t)))
        .map(|t| format!("X-Osmat-Token: {t}\r\n"))
        .unwrap_or_default();
    let req = format!(
        "GET /v1/osmat-runner/local-sessions HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\n{token_header}Connection: close\r\n\r\n",
        endpoint.host_header
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return LocalOsmatHubSessionsProbe::default();
    }
    let mut raw = Vec::with_capacity(2048);
    let _ = (&mut stream)
        .take(LOCAL_HUB_PROBE_MAX_BYTES)
        .read_to_end(&mut raw);
    if parse_http_status_code(&raw) != Some(200) {
        return LocalOsmatHubSessionsProbe::default();
    }
    let Some(body) = decode_http_body(&raw) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let count = val.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    LocalOsmatHubSessionsProbe {
        hub_reachable: ok,
        session_count: if ok { count } else { 0 },
    }
}

/// Probes local Osmat Hub (`127.0.0.1:<port>/v1/osmat-runner/local-sessions`) read-only
/// so `osmat-runner-native doctor` can surface live Osmat native session count.
pub fn probe_local_osmat_hub_sessions(
    hub_port: u16,
    timeout_ms: u64,
) -> LocalOsmatHubSessionsProbe {
    let endpoint = LocalHubEndpoint {
        addr: SocketAddr::from(([127, 0, 0, 1], hub_port)),
        host_header: format!("127.0.0.1:{hub_port}"),
        token: None,
    };
    probe_local_osmat_hub_sessions_at(&endpoint, timeout_ms)
}

/// Probes the runtime-discovered local Osmat Hub (`/v1/osmat-runner/local-sessions`) read-only,
/// reading `OSMAT_LOCAL_HUB_URL`, `OSMAT_LOCAL_HUB_TOKEN`, `OSMAT_API_TOKEN`, and `local-hub-runtime.json`.
pub fn probe_local_osmat_hub_sessions_for_home(
    osmat_home: &Path,
    timeout_ms: u64,
) -> LocalOsmatHubSessionsProbe {
    let Some(endpoint) = resolve_local_hub_endpoint(osmat_home) else {
        return LocalOsmatHubSessionsProbe::default();
    };
    probe_local_osmat_hub_sessions_at(&endpoint, timeout_ms)
}

pub fn file_modified_epoch_ms(path: &Path) -> Option<u64> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta.modified().ok()?;
    let dur = mtime.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_loopback_hub_endpoint_handles_multibyte_utf8_and_strict_loopback() {
        assert_eq!(parse_loopback_hub_endpoint("中文中"), None);
        assert_eq!(parse_loopback_hub_endpoint("ab中文中"), None);
        assert_eq!(parse_loopback_hub_endpoint("😀😀"), None);
        assert_eq!(parse_loopback_hub_endpoint("http://中文:4390"), None);
        assert_eq!(parse_loopback_hub_endpoint("http://0.0.0.0:4390"), None);
        assert_eq!(parse_loopback_hub_endpoint("http://[::]:4390"), None);
        assert_eq!(parse_loopback_hub_endpoint("http://::1:4390"), None);
        assert_eq!(
            parse_loopback_hub_endpoint("HTTP://[::1]:4390/"),
            Some((
                SocketAddr::from((Ipv6Addr::LOCALHOST, 4390)),
                "[::1]:4390".to_string(),
            ))
        );
        assert_eq!(
            parse_loopback_hub_endpoint("http://127.0.0.1:4390"),
            Some((
                SocketAddr::from(([127, 0, 0, 1], 4390)),
                "127.0.0.1:4390".to_string(),
            ))
        );
    }
}
