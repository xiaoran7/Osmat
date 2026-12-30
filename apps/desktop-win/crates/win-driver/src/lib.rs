// Author: Tanner
// Osmat v0.5.0 (M2) — osmat-win-driver Library Surface & DesktopHostDoctorReport

pub mod actuation;
pub mod desktop_session;
mod drag;
pub mod floor_job;
mod floor_job_pipe;
mod l2_safety_gate;
pub mod safety_gate;
mod safety_gate_policy;
pub mod system_telemetry;
mod system_telemetry_helpers;
pub mod uia_and_capture;
mod uia_pid_gate;
pub mod uia_selector;
mod uia_session;
mod uia_walk;
pub mod window_capture;

pub use actuation::{
    click_window_point, drag_window_point, focus_desktop_window, invoke_window_uia,
    parse_hotkey_chord, scroll_window_point, send_window_keys, set_value_window_uia,
    DesktopActuationResult, UiaElementSelector,
};
pub use floor_job::{
    exec_jailed_command, exec_jailed_prepared_command, exec_jailed_prepared_command_with_cancel,
    is_pid_running, verify_floor_job_kernel_reap, FloorJobCage, FloorJobVerificationResult,
    JailedCommandResult,
};
pub use safety_gate::{
    collect_self_set_pids, count_descendant_processes_by_name, evaluate_window_gate,
    get_own_memory_mb, get_process_integrity, init_per_monitor_dpi_v2,
    is_protected_blacklisted_exe, normalize_window_class, take_process_snapshot,
    WindowGateDecision, PROTECTED_VAULT_BLACKLIST, SELF_OSMAT_BINARIES,
};
pub use system_telemetry::{collect_system_snapshot, DeviceSystemSnapshot};
pub use uia_and_capture::{
    capture_window_printwindow, inspect_window_uia, list_desktop_windows, two_hop_barrier_probe,
    DesktopPrintWindowResult, DesktopUiaInspectionResult, DesktopUiaNodeSummary,
    LiveDesktopWindowInfo,
};

use serde::Serialize;
use windows::Win32::System::Threading::GetCurrentProcessId;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostDoctorReport {
    pub ok: bool,
    pub platform: String,
    pub driver_available: bool,
    pub dpi_awareness: String,
    pub pid: u32,
    pub integrity_level: String,
    pub integrity_rid: u32,
    pub self_set_pids: Vec<u32>,
    pub floor_job_kernel_verified: bool,
    pub anti_flash_cloak_supported: bool,
    pub snap_layouts_supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webview_loaded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_set_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub private_bytes_mb: Option<f64>,
}

pub fn build_doctor_report(webview_loaded: Option<bool>) -> DesktopHostDoctorReport {
    let dpi_awareness = init_per_monitor_dpi_v2();
    let pid = unsafe { GetCurrentProcessId() };
    let (integrity_level, integrity_rid) = get_process_integrity(pid)
        .map(|(lbl, rid)| (lbl.to_string(), rid))
        .unwrap_or_else(|| ("Unknown".to_string(), 0));
    let self_set_pids = collect_self_set_pids();
    let floor_job_kernel_verified = FloorJobCage::new().is_ok();
    let (working_set_mb, private_bytes_mb) = get_own_memory_mb().unzip();

    DesktopHostDoctorReport {
        ok: floor_job_kernel_verified,
        platform: "win32".to_string(),
        driver_available: true,
        dpi_awareness,
        pid,
        integrity_level,
        integrity_rid,
        self_set_pids,
        floor_job_kernel_verified,
        anti_flash_cloak_supported: true,
        snap_layouts_supported: true,
        webview_loaded,
        working_set_mb,
        private_bytes_mb,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_doctor_report(
        floor_job_kernel_verified: bool,
        own_memory_mb: Option<(f64, f64)>,
    ) -> DesktopHostDoctorReport {
        let (working_set_mb, private_bytes_mb) = own_memory_mb.unzip();
        DesktopHostDoctorReport {
            ok: floor_job_kernel_verified,
            platform: "win32".to_string(),
            driver_available: true,
            dpi_awareness: "PerMonitorAwareV2".to_string(),
            pid: 4242,
            integrity_level: "Medium".to_string(),
            integrity_rid: 0x2000,
            self_set_pids: vec![4242],
            floor_job_kernel_verified,
            anti_flash_cloak_supported: true,
            snap_layouts_supported: true,
            webview_loaded: Some(true),
            working_set_mb,
            private_bytes_mb,
        }
    }

    #[test]
    fn doctor_report_serializes_present_memory_fields() {
        let report = sample_doctor_report(true, Some((19.4, 11.2)));
        let value = serde_json::to_value(&report).expect("serialize doctor report");

        assert_eq!(value.get("ok"), Some(&serde_json::json!(true)));
        assert_eq!(value.get("workingSetMb"), Some(&serde_json::json!(19.4)));
        assert_eq!(value.get("privateBytesMb"), Some(&serde_json::json!(11.2)));
    }

    #[test]
    fn doctor_report_omits_missing_memory_without_failing_ok() {
        let report = sample_doctor_report(true, None);
        let value = serde_json::to_value(&report).expect("serialize doctor report");

        assert_eq!(value.get("ok"), Some(&serde_json::json!(true)));
        assert_eq!(
            value.get("floorJobKernelVerified"),
            Some(&serde_json::json!(true))
        );
        assert!(value.get("workingSetMb").is_none());
        assert!(value.get("privateBytesMb").is_none());
    }
}
