// Author: Tanner
// Osmat — Tauri IPC Command Handlers for Desktop Driver, Local Hub, Notifications & Runner

use crate::desktop_actions;
use crate::host_runtime::{
    cached_verify_floor_job, ensure_local_hub_online, osmat_local_data_dir, LocalHubBootStatus,
};
use crate::hub_auth;
use crate::runner_runtime::{
    get_launch_at_login, get_osmat_runner_status, migrate_legacy_agenthub_config,
    set_launch_at_login, set_runner_auto_start, start_osmat_runner, stop_osmat_runner_interactive,
    takeover_legacy_runner, LegacyMigrationOutcome, OsmatRunnerStatus, RunnerActionOutcome,
};
use osmat_win_driver::{
    build_doctor_report, capture_window_printwindow, inspect_window_uia, list_desktop_windows,
    DesktopHostDoctorReport, DesktopPrintWindowResult, DesktopUiaInspectionResult,
    FloorJobVerificationResult, LiveDesktopWindowInfo,
};
use std::fs;
use tauri::{AppHandle, Manager};

#[tauri::command]
pub(crate) async fn osmat_host_doctor(app: AppHandle) -> Result<DesktopHostDoctorReport, String> {
    let loaded = app.get_webview_window("main").is_some();
    tauri::async_runtime::spawn_blocking(move || build_doctor_report(Some(loaded)))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_desktop_windows() -> Result<Vec<LiveDesktopWindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(list_desktop_windows)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn osmat_inspect_uia(
    hwnd: usize,
    max_nodes: Option<usize>,
) -> Result<DesktopUiaInspectionResult, String> {
    let cap = max_nodes.unwrap_or(40);
    tauri::async_runtime::spawn_blocking(move || inspect_window_uia(hwnd, cap))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_capture_window(
    hwnd: usize,
    output_path: Option<String>,
) -> Result<DesktopPrintWindowResult, String> {
    let _ = output_path;
    if hwnd == 0 {
        return Err("Invalid HWND: 0".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let captures_dir = osmat_local_data_dir().join("captures");
        fs::create_dir_all(&captures_dir)
            .map_err(|e| format!("Failed to create jailed captures directory: {e}"))?;
        let jailed_path = captures_dir.join(format!("window-{hwnd}.bmp"));
        let result = capture_window_printwindow(hwnd, &jailed_path);
        desktop_actions::prune_recent_bmp_captures(
            &captures_dir,
            Some(&jailed_path),
            desktop_actions::MAX_RECENT_BMP_CAPTURES,
        );
        Ok(result)
    })
    .await
    .map_err(|e| format!("spawn_blocking failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn osmat_verify_floor_job() -> Result<FloorJobVerificationResult, String> {
    tauri::async_runtime::spawn_blocking(cached_verify_floor_job)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) fn osmat_get_local_hub_token() -> String {
    hub_auth::local_hub_api_token().to_string()
}

#[tauri::command]
pub(crate) fn osmat_notify_desktop(
    app: AppHandle,
    title: String,
    body: String,
    target: Option<desktop_actions::DesktopNotificationTarget>,
) -> bool {
    desktop_actions::notify(&app, &title, &body, target).unwrap_or(false)
}

#[tauri::command]
pub(crate) fn osmat_take_pending_notification_target(
) -> Option<desktop_actions::DesktopNotificationTarget> {
    desktop_actions::take_pending_notification_target()
}

#[tauri::command]
pub(crate) async fn osmat_ensure_local_hub() -> Result<LocalHubBootStatus, String> {
    tauri::async_runtime::spawn_blocking(ensure_local_hub_online)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_runner_status() -> Result<OsmatRunnerStatus, String> {
    tauri::async_runtime::spawn_blocking(get_osmat_runner_status)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_runner_start(
    workspace_path: Option<String>,
) -> Result<RunnerActionOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || start_osmat_runner(workspace_path))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_runner_stop() -> Result<RunnerActionOutcome, String> {
    tauri::async_runtime::spawn_blocking(stop_osmat_runner_interactive)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_runner_set_auto_start(
    enabled: bool,
) -> Result<OsmatRunnerStatus, String> {
    tauri::async_runtime::spawn_blocking(move || set_runner_auto_start(enabled))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn osmat_codex_control(
    action: String,
) -> Result<osmat_runner::control_cli::State, String> {
    tauri::async_runtime::spawn_blocking(move || osmat_runner::control_cli::manage(&action))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub(crate) async fn osmat_runner_migrate_legacy_config() -> Result<LegacyMigrationOutcome, String> {
    tauri::async_runtime::spawn_blocking(migrate_legacy_agenthub_config)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_runner_takeover_legacy(
    disable_legacy_autostart: Option<bool>,
) -> Result<RunnerActionOutcome, String> {
    let disable_autostart = disable_legacy_autostart.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || takeover_legacy_runner(disable_autostart))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) fn osmat_get_launch_at_login() -> bool {
    get_launch_at_login()
}

#[tauri::command]
pub(crate) fn osmat_set_launch_at_login(enabled: bool) -> Result<bool, String> {
    set_launch_at_login(enabled)
}
