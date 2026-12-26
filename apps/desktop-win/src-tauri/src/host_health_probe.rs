// Author: Tanner
// Osmat — Local Hub /v1/health & Token Readiness Probing (extracted from host_runtime.rs)

use super::LOCAL_HUB_PORT;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum HubHealthProbe {
    Healthy,
    VersionMismatch { found: Option<String> },
    Unhealthy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum HubProbeState {
    Unhealthy,
    TokenMismatch,
    VersionMismatch(Option<String>),
    Ready,
}

pub(super) fn parse_osmat_health_http_response_for_version(
    raw: &[u8],
    expected_version: &str,
) -> HubHealthProbe {
    if raw.len() < 16 {
        return HubHealthProbe::Unhealthy;
    }
    let text = String::from_utf8_lossy(raw);
    let status_line = text.lines().next().unwrap_or("");
    if !status_line.starts_with("HTTP/1.") || status_line.split_whitespace().nth(1) != Some("200") {
        return HubHealthProbe::Unhealthy;
    }
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .or_else(|| text.split_once("\n\n").map(|(_, b)| b))
        .unwrap_or("");
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return HubHealthProbe::Unhealthy;
    };
    if val.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return HubHealthProbe::Unhealthy;
    }
    let is_osmat_service = val
        .get("service")
        .and_then(serde_json::Value::as_str)
        .map(|s| s.to_ascii_lowercase().contains("osmat"))
        .unwrap_or(false);
    if !is_osmat_service {
        return HubHealthProbe::Unhealthy;
    }
    let found = val
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty());
    if found == Some(expected_version) {
        HubHealthProbe::Healthy
    } else {
        HubHealthProbe::VersionMismatch {
            found: found.map(ToOwned::to_owned),
        }
    }
}

#[cfg(test)]
pub(super) fn is_valid_osmat_health_http_response_for_version(
    raw: &[u8],
    expected_version: &str,
) -> bool {
    matches!(
        parse_osmat_health_http_response_for_version(raw, expected_version),
        HubHealthProbe::Healthy
    )
}

#[cfg(test)]
pub(super) fn is_valid_osmat_health_http_response(raw: &[u8]) -> bool {
    is_valid_osmat_health_http_response_for_version(raw, env!("CARGO_PKG_VERSION"))
}

pub(super) fn probe_local_hub_health_on_port(port: u16, timeout_ms: u64) -> HubHealthProbe {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return HubHealthProbe::Unhealthy;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req =
        format!("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return HubHealthProbe::Unhealthy;
    }
    let _ = stream.flush();
    let mut buf = Vec::with_capacity(512);
    if (&mut stream).take(2048).read_to_end(&mut buf).is_err() {
        return HubHealthProbe::Unhealthy;
    }
    parse_osmat_health_http_response_for_version(&buf, env!("CARGO_PKG_VERSION"))
}

pub(super) fn is_local_hub_healthy_on_port(port: u16, timeout_ms: u64) -> bool {
    probe_local_hub_health_on_port(port, timeout_ms) == HubHealthProbe::Healthy
}

pub(crate) fn is_local_hub_healthy(timeout_ms: u64) -> bool {
    is_local_hub_healthy_on_port(LOCAL_HUB_PORT, timeout_ms)
}

pub(super) fn probe_hub_readiness_on_port(
    port: u16,
    hub_token: &str,
    health_timeout_ms: u64,
    token_timeout_ms: u64,
) -> HubProbeState {
    match probe_local_hub_health_on_port(port, health_timeout_ms) {
        HubHealthProbe::Healthy => {}
        HubHealthProbe::VersionMismatch { found } => {
            return HubProbeState::VersionMismatch(found);
        }
        HubHealthProbe::Unhealthy => return HubProbeState::Unhealthy,
    }
    match crate::hub_auth::probe_local_hub_token(port, hub_token, token_timeout_ms) {
        crate::hub_auth::HubTokenProbeOutcome::Accepted => HubProbeState::Ready,
        crate::hub_auth::HubTokenProbeOutcome::Rejected => HubProbeState::TokenMismatch,
        crate::hub_auth::HubTokenProbeOutcome::TransientError => HubProbeState::Unhealthy,
    }
}

pub(super) fn format_hub_version_mismatch_error(found: Option<&str>, expected: &str) -> String {
    match found {
        Some(v) => format!(
            "Existing local hub on :4390 reported version {v}, expected {expected} (possible outdated orphaned hub)."
        ),
        None => format!(
            "Existing local hub on :4390 did not report a version, expected {expected} (possible outdated orphaned hub)."
        ),
    }
}
