// Author: Tanner
// Osmat — Tauri IPC Command Handlers for Desktop Driver, Local Hub, Notifications & Runner

use crate::desktop_actions;
use crate::global_hotkey::{
    get_global_hotkey_status, set_global_hotkey, GlobalHotkeyStatus, GlobalHotkeyUpdateResult,
};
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

async fn run_blocking_bool<F>(task: F) -> bool
where
    F: FnOnce() -> bool + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .unwrap_or(false)
}

async fn run_blocking_result<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))?
}

#[tauri::command]
pub(crate) async fn osmat_notify_desktop(
    app: AppHandle,
    title: String,
    body: String,
    target: Option<desktop_actions::DesktopNotificationTarget>,
    silent: Option<bool>,
) -> bool {
    let silent = silent.unwrap_or(false);
    run_blocking_bool(move || {
        desktop_actions::notify(&app, &title, &body, target, silent).unwrap_or(false)
    })
    .await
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
pub(crate) async fn osmat_get_launch_at_login() -> bool {
    run_blocking_bool(get_launch_at_login).await
}

#[tauri::command]
pub(crate) async fn osmat_set_launch_at_login(enabled: bool) -> Result<bool, String> {
    run_blocking_result(move || set_launch_at_login(enabled)).await
}

#[tauri::command]
pub(crate) async fn osmat_get_global_hotkey() -> Result<GlobalHotkeyStatus, String> {
    tauri::async_runtime::spawn_blocking(get_global_hotkey_status)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
pub(crate) async fn osmat_set_global_hotkey(
    enabled: bool,
    accelerator: String,
) -> Result<GlobalHotkeyUpdateResult, String> {
    tauri::async_runtime::spawn_blocking(move || set_global_hotkey(enabled, accelerator))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn run_blocking_bool_executes_off_caller_thread_and_handles_join_error() {
        tauri::async_runtime::block_on(async {
            let caller_id = thread::current().id();
            let ran_off_thread =
                run_blocking_bool(move || thread::current().id() != caller_id).await;
            assert!(ran_off_thread);

            assert!(!run_blocking_bool(|| false).await);
            assert!(
                !run_blocking_bool(|| -> bool {
                    panic!("simulated blocking bool failure");
                })
                .await
            );
        });
    }

    #[test]
    fn run_blocking_result_executes_off_caller_thread_and_preserves_contracts() {
        tauri::async_runtime::block_on(async {
            let caller_id = thread::current().id();
            let worker_id = run_blocking_result(move || Ok(thread::current().id()))
                .await
                .expect("blocking task should return worker thread id");
            assert_ne!(worker_id, caller_id);

            assert_eq!(run_blocking_result(|| Ok(true)).await, Ok(true));
            assert_eq!(run_blocking_result(|| Ok(false)).await, Ok(false));
            assert_eq!(
                run_blocking_result::<bool, _>(|| Err("registry error".to_string())).await,
                Err("registry error".to_string())
            );

            let join_err = run_blocking_result::<bool, _>(|| {
                panic!("simulated blocking result failure");
            })
            .await
            .expect_err("panicking blocking task should map to spawn_blocking error");
            assert!(
                join_err.starts_with("spawn_blocking failed: "),
                "unexpected join error message: {join_err}"
            );
        });
    }

    #[test]
    fn osmat_get_launch_at_login_matches_sync_reader() {
        let expected = get_launch_at_login();
        let actual = tauri::async_runtime::block_on(osmat_get_launch_at_login());
        assert_eq!(actual, expected);
    }
}
