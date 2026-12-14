// Author: Tanner
// Osmat Native Runner — Remote Control Host Readiness & Unified Platform Binding Probe (`remote_control.rs`)

use crate::config::{
    inspect_runner_meta, legacy_agenthub_home_dir, osmat_runner_home_dir, RunnerPublicMeta,
};
use osmat_win_driver::collect_system_snapshot;
use serde::Serialize;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerRemoteControlStatus {
    pub ok: bool,
    pub hostname: String,
    pub bound_gateway: Option<String>,
    pub device_id: Option<String>,
    pub gateway_hint_synced: Option<String>,
    pub host_installed: bool,
    pub host_running: bool,
    pub device_code: Option<String>,
    pub coord_url: Option<String>,
    pub relay_url: Option<String>,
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

fn sanitize_endpoint_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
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
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host_only = if authority.starts_with('[') {
        authority
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[')
    } else {
        authority.split(':').next().unwrap_or("")
    }
    .to_ascii_lowercase();
    if host_only.is_empty()
        || BLOCKED_PUBLIC_RELAY_SUFFIXES
            .iter()
            .any(|b| host_only == *b || host_only.ends_with(&format!(".{b}")))
    {
        return None;
    }
    Some(no_query.trim_end_matches('/').to_string())
}

fn read_gateway_sync_hint(runner_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(runner_dir.join("gateway-sync.json")).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("gatewayUrl")
        .and_then(|v| v.as_str())
        .and_then(|s| sanitize_endpoint_url(Some(s)))
}

/// Collects real non-secret Remote Control & unified platform binding readiness natively.
/// Strictly omits any PINs, passwords, or private keys.
pub fn collect_remote_control_status() -> OsmatRunnerRemoteControlStatus {
    let osmat_dir = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let meta: RunnerPublicMeta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    let snap = collect_system_snapshot();
    let hint = read_gateway_sync_hint(&osmat_dir);

    let rc = &snap.remote_desktop.openuu;
    let (host_installed, host_running, device_code, coord_url, relay_url) = (
        rc.installed,
        rc.running,
        rc.device_code.clone(),
        sanitize_endpoint_url(rc.coord_url.as_deref()),
        sanitize_endpoint_url(rc.relay_url.as_deref()),
    );

    OsmatRunnerRemoteControlStatus {
        ok: snap.ok,
        hostname: snap.hostname,
        bound_gateway: meta.bound_gateway,
        device_id: meta.device_id,
        gateway_hint_synced: hint,
        host_installed,
        host_running,
        device_code,
        coord_url,
        relay_url,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_endpoint_url_blocks_public_relays_and_embedded_credentials() {
        assert_eq!(
            sanitize_endpoint_url(Some("https://coord.example.com/")),
            Some("https://coord.example.com".to_string())
        );
        assert_eq!(
            sanitize_endpoint_url(Some("http://100.64.0.10:3340/?token=leak")),
            Some("http://100.64.0.10:3340".to_string())
        );
        assert_eq!(sanitize_endpoint_url(Some("https://relay.1kb.ren")), None);
        assert_eq!(sanitize_endpoint_url(Some("https://n1.iroh.link")), None);
        assert_eq!(sanitize_endpoint_url(Some("https://user:pass@coord.example.com")), None);
        assert_eq!(sanitize_endpoint_url(Some("file:///C:/Windows")), None);
    }
}
