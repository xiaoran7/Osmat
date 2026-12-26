// Author: Tanner
// Osmat Native Runner — Remote Control Host Readiness & Unified Platform Binding Probe (`remote_control.rs`)

use crate::config::{
    inspect_runner_meta, legacy_agenthub_home_dir, osmat_runner_home_dir, strip_utf8_bom,
    RunnerPublicMeta,
};
use osmat_win_driver::collect_system_snapshot;
use osmat_win_driver::system_telemetry::sanitize_openuu_endpoint_url;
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

fn read_gateway_sync_hint(runner_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(runner_dir.join("gateway-sync.json")).ok()?;
    let val: serde_json::Value = serde_json::from_str(strip_utf8_bom(&raw)).ok()?;
    val.get("gatewayUrl")
        .and_then(|v| v.as_str())
        .and_then(|s| sanitize_openuu_endpoint_url(Some(s)))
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
        sanitize_openuu_endpoint_url(rc.coord_url.as_deref()),
        sanitize_openuu_endpoint_url(rc.relay_url.as_deref()),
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
            sanitize_openuu_endpoint_url(Some("https://coord.example.com/")),
            Some("https://coord.example.com".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("http://100.64.0.10:3340/?token=leak")),
            Some("http://100.64.0.10:3340".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://relay.1kb.ren")),
            None
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://relay.1kb.ren\t/api")),
            None
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://1kb.\tren/")),
            None
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://openuu.org\r\n/coord")),
            None
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://n1.iroh.link")),
            None
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://user:pass@coord.example.com")),
            None
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("file:///C:/Windows")),
            None
        );
    }

    #[test]
    fn read_gateway_sync_hint_tolerates_utf8_bom() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("gateway-sync.json"),
            "\u{feff}{\"gatewayUrl\":\"https://coord.example.com/\"}",
        )
        .unwrap();
        assert_eq!(
            read_gateway_sync_hint(dir.path()).as_deref(),
            Some("https://coord.example.com")
        );
    }

    #[test]
    fn gateway_sync_hint_and_bound_gateway_strip_secrets_and_reject_control_chars() {
        let base = std::env::temp_dir().join(format!("osmat-rc-redact-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let osmat_dir = base.join("osmat");
        let legacy_dir = base.join("legacy");
        fs::create_dir_all(&osmat_dir).unwrap();
        fs::create_dir_all(&legacy_dir).unwrap();

        fs::write(
            osmat_dir.join("gateway-sync.json"),
            r#"{"gatewayUrl":"https://relay.1kb.ren\t/api"}"#,
        )
        .unwrap();
        assert_eq!(read_gateway_sync_hint(&osmat_dir), None);

        fs::write(
            osmat_dir.join("gateway-sync.json"),
            r#"{"gatewayUrl":"https://hub.example.test:8443/v1?token=secret#frag"}"#,
        )
        .unwrap();
        assert_eq!(
            read_gateway_sync_hint(&osmat_dir).as_deref(),
            Some("https://hub.example.test:8443/v1")
        );

        fs::write(
            osmat_dir.join("binding.json"),
            r#"{"gateway":"https://user:pass@hub.example.test:8443/api?key=1#frag"}"#,
        )
        .unwrap();
        let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
        assert_eq!(
            meta.bound_gateway.as_deref(),
            Some("https://hub.example.test:8443/api")
        );

        let _ = fs::remove_dir_all(&base);
    }
}
