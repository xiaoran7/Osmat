// Author: Tanner
// Osmat v2.6.3 — System Tray Menu, Headless Wakeup (Window + Local Hub) & Benchmark Self-Test Runner

use crate::host_runtime::ensure_local_hub_online;
use crate::runner_runtime::{ensure_osmat_runner_online_if_enabled, restart_osmat_runner};
use crate::window_lifecycle::{
    WindowOpenFeedbackCoordinator, WindowOpenTooltip, WINDOW_ERROR_NOTIFY_COOLDOWN,
};
use crate::{
    is_quit_requested, mark_quit_requested, open_or_focus_main_window,
    open_or_focus_main_window_with_seq, release_main_webview, request_app_quit,
    spawn_release_main_webview,
};
use osmat_win_driver::{count_descendant_processes_by_name, get_own_memory_mb};
use serde::Serialize;
use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::AppHandle;

const TRAY_ID: &str = "osmat-tray";
const DEFAULT_TRAY_TOOLTIP: &str = "Osmat — 跨端智能体工作台 (含 osmat-runner)";
const WINDOW_OPEN_ERROR_TOOLTIP: &str = "Osmat — 窗口打开失败，点击托盘重试（详情见 crash.log）";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HostLaunchOptions {
    pub(crate) headless_tray: bool,
    pub(crate) quit_running: bool,
    pub(crate) toast_activated: bool,
    pub(crate) self_test_out: Option<PathBuf>,
    pub(crate) self_test_stdout: bool,
}

pub(crate) fn parse_launch_options() -> HostLaunchOptions {
    let args: Vec<String> = env::args().skip(1).collect();
    parse_launch_options_from(&args)
}

pub(crate) fn parse_launch_options_from(args: &[String]) -> HostLaunchOptions {
    let mut opts = HostLaunchOptions {
        headless_tray: false,
        quit_running: false,
        toast_activated: false,
        self_test_out: None,
        self_test_stdout: false,
    };
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--headless-tray" => opts.headless_tray = true,
            "--quit" => opts.quit_running = true,
            "--toast-activated" => opts.toast_activated = true,
            "--self-test-json" => opts.self_test_stdout = true,
            "--self-test-out" => {
                i += 1;
                if let Some(p) = args.get(i) {
                    opts.self_test_out = Some(PathBuf::from(p));
                }
            }
            _ => {}
        }
        i += 1;
    }
    opts
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestBenchmarkReport {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_tray_working_set_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_tray_private_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub windowed_shell_working_set_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub windowed_shell_private_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_release_tray_working_set_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_release_tray_private_mb: Option<f64>,
    pub remaining_webview_children_after_close: usize,
    pub cloak_verified: bool,
}

pub(crate) fn build_self_test_benchmark_report(
    idle_memory_mb: Option<(f64, f64)>,
    windowed_memory_mb: Option<(f64, f64)>,
    post_release_memory_mb: Option<(f64, f64)>,
    remaining_webview_children_after_close: usize,
    cloak_verified: bool,
) -> SelfTestBenchmarkReport {
    let (idle_tray_working_set_mb, idle_tray_private_mb) = idle_memory_mb.unzip();
    let (windowed_shell_working_set_mb, windowed_shell_private_mb) = windowed_memory_mb.unzip();
    let (post_release_tray_working_set_mb, post_release_tray_private_mb) =
        post_release_memory_mb.unzip();
    let ok = cloak_verified
        && remaining_webview_children_after_close == 0
        && idle_memory_mb.is_some()
        && windowed_memory_mb.is_some()
        && post_release_memory_mb.is_some();

    SelfTestBenchmarkReport {
        ok,
        idle_tray_working_set_mb,
        idle_tray_private_mb,
        windowed_shell_working_set_mb,
        windowed_shell_private_mb,
        post_release_tray_working_set_mb,
        post_release_tray_private_mb,
        remaining_webview_children_after_close,
        cloak_verified,
    }
}

#[cfg(windows)]
pub(crate) fn dismiss_embedded_runner_tray_window(child_pid: u32) -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, GetWindowThreadProcessId, PostMessageW, WM_CLOSE,
    };
    if child_pid == 0 {
        return false;
    }
    let class_wide: Vec<u16> = "AgentHubRunnerTrayClass\0".encode_utf16().collect();
    let mut after: Option<HWND> = None;
    let mut dismissed = false;
    for _ in 0..16 {
        let Ok(hwnd) =
            (unsafe { FindWindowExW(None, after, PCWSTR(class_wide.as_ptr()), PCWSTR::null()) })
        else {
            break;
        };
        if hwnd.0.is_null() {
            break;
        }
        let mut owner_pid: u32 = 0;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut owner_pid));
        }
        if owner_pid == child_pid {
            let _ = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
            dismissed = true;
        }
        after = Some(hwnd);
    }
    dismissed
}

#[cfg(not(windows))]
pub(crate) fn dismiss_embedded_runner_tray_window(_child_pid: u32) -> bool {
    false
}

/// Dismisses any redundant legacy tray icon registered by Osmat's own embedded `osmat-runner` child
/// without stopping its background HTTP/WebSocket daemon, so only Osmat's single tray icon appears.
pub(crate) fn spawn_embedded_runner_tray_suppressor(child_pid: u32) {
    if child_pid == 0 {
        return;
    }
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            if dismiss_embedded_runner_tray_window(child_pid) {
                // Re-check briefly in case the child retried Shell_NotifyIconW during boot
                thread::sleep(Duration::from_millis(350));
                let _ = dismiss_embedded_runner_tray_window(child_pid);
                break;
            }
            thread::sleep(Duration::from_millis(120));
        }
    });
}

fn window_feedback_coordinator() -> &'static WindowOpenFeedbackCoordinator {
    static COORDINATOR: OnceLock<WindowOpenFeedbackCoordinator> = OnceLock::new();
    COORDINATOR.get_or_init(|| WindowOpenFeedbackCoordinator::new(WINDOW_ERROR_NOTIFY_COOLDOWN))
}

fn update_tray_tooltip(app: &AppHandle, tooltip: &str) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

/// Opens or focuses the main workbench window and surfaces creation failures via
/// tray tooltip status and a rate-limited Windows toast notification.
pub(crate) fn open_or_focus_main_window_with_feedback(
    app: &AppHandle,
    activate_focus: bool,
    eval_script: Option<String>,
) {
    let (attempt_seq, result) =
        open_or_focus_main_window_with_seq(app, activate_focus, eval_script);
    window_feedback_coordinator().commit_outcome(
        attempt_seq,
        result.map(|_| ()),
        Instant::now(),
        is_quit_requested,
        |tooltip| {
            let text = match tooltip {
                WindowOpenTooltip::Default => DEFAULT_TRAY_TOOLTIP,
                WindowOpenTooltip::Error => WINDOW_OPEN_ERROR_TOOLTIP,
            };
            update_tray_tooltip(app, text);
        },
        |err| {
            let body = format!(
                "WebView2 窗口创建失败，可点击托盘图标重试。错误详情已写入 crash.log：{err}"
            );
            let _ = crate::desktop_actions::notify(
                app,
                "无法打开 Osmat 工作台窗口",
                &body,
                None,
                false,
            );
        },
    );
}

#[cfg(windows)]
pub(crate) fn report_webview_crash_circuit_breaker(app: &AppHandle, detail: &str) {
    let attempt_seq = crate::next_open_attempt_seq();
    window_feedback_coordinator().commit_outcome(
        attempt_seq,
        Err(detail),
        Instant::now(),
        is_quit_requested,
        |tooltip| {
            let text = match tooltip {
                WindowOpenTooltip::Default => DEFAULT_TRAY_TOOLTIP,
                WindowOpenTooltip::Error => WINDOW_OPEN_ERROR_TOOLTIP,
            };
            update_tray_tooltip(app, text);
        },
        |reason| {
            let body = format!(
                "WebView2 渲染进程连续异常，已退回托盘以防止空白卡死，请点击托盘图标重新打开（详情见 crash.log）：{reason}"
            );
            let _ = crate::desktop_actions::notify(
                app,
                "Osmat 窗口异常已退回托盘",
                &body,
                None,
                false,
            );
        },
    );
}

/// Opens or focuses the main workbench immediately (<10ms) and ensures the local Hub (:4390)
/// and `osmat-runner` are also woken off-thread — critical when the host was booted with `--headless-tray`.
pub(crate) fn wake_workbench_and_hub(app_handle: AppHandle) {
    wake_workbench_and_hub_with_script(app_handle, None);
}

pub(crate) fn wake_workbench_and_hub_with_script(
    app_handle: AppHandle,
    eval_script: Option<String>,
) {
    thread::spawn(move || {
        open_or_focus_main_window_with_feedback(&app_handle, true, eval_script);
    });
    thread::spawn(|| {
        let _ = ensure_local_hub_online();
    });
    thread::spawn(|| {
        let _ = ensure_osmat_runner_online_if_enabled();
    });
}

pub(crate) fn setup_tray_icon(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(
        app,
        "open_workbench",
        "打开 Osmat 工作台",
        true,
        None::<&str>,
    )?;
    let release_item = MenuItem::with_id(
        app,
        "release_webview",
        "最小化到托盘 (保持工作站在线)",
        true,
        None::<&str>,
    )?;
    let restart_runner_item = MenuItem::with_id(
        app,
        "restart_runner",
        "重启本机 osmat-runner",
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "quit_osmat", "退出 Osmat", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&open_item, &release_item, &restart_runner_item, &quit_item],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(DEFAULT_TRAY_TOOLTIP)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "open_workbench" => {
                wake_workbench_and_hub(app_handle.clone());
            }
            "release_webview" => {
                spawn_release_main_webview(app_handle.clone());
            }
            "restart_runner" => {
                let app_for_restart = app_handle.clone();
                thread::spawn(move || {
                    let outcome = restart_osmat_runner();
                    if !outcome.ok {
                        let _ = crate::desktop_actions::notify(
                            &app_for_restart,
                            "重启本机 osmat-runner 失败",
                            &outcome.message,
                            None,
                            false,
                        );
                    }
                });
            }
            "quit_osmat" => {
                request_app_quit(app_handle);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                wake_workbench_and_hub(tray.app_handle().clone());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    let _ = builder.build(app)?;
    Ok(())
}

pub(crate) fn spawn_self_test_runner(app: AppHandle, out_path: Option<PathBuf>, emit_stdout: bool) {
    thread::spawn(move || {
        let host_pid = std::process::id();
        thread::sleep(Duration::from_millis(150));
        let idle_memory_mb = get_own_memory_mb();

        let cloak_verified = open_or_focus_main_window(&app, false).unwrap_or(false);
        let wait_ms = std::env::var("OSMAT_SELF_TEST_WAIT_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(1500)
            .clamp(1500, 120_000);
        thread::sleep(Duration::from_millis(wait_ms));
        let windowed_memory_mb = get_own_memory_mb();

        let _ = release_main_webview(&app);
        thread::sleep(Duration::from_millis(600));
        let settle_deadline = Instant::now() + Duration::from_millis(600);
        let mut remaining = count_descendant_processes_by_name(host_pid, "msedgewebview2.exe");
        while remaining > 0 && Instant::now() < settle_deadline {
            thread::sleep(Duration::from_millis(50));
            remaining = count_descendant_processes_by_name(host_pid, "msedgewebview2.exe");
        }
        let post_release_memory_mb = get_own_memory_mb();

        let report = build_self_test_benchmark_report(
            idle_memory_mb,
            windowed_memory_mb,
            post_release_memory_mb,
            remaining,
            cloak_verified,
        );
        let ok = report.ok;

        if let Ok(mut json) = serde_json::to_string_pretty(&report) {
            json.push('\n');
            if let Some(dest) = out_path {
                if let Some(parent) = dest.parent() {
                    if !parent.as_os_str().is_empty() {
                        let _ = fs::create_dir_all(parent);
                    }
                }
                let _ = fs::write(dest, json.as_bytes());
            }
            if emit_stdout {
                let mut stdout = io::stdout().lock();
                let _ = stdout.write_all(json.as_bytes());
                let _ = stdout.flush();
            }
        }

        mark_quit_requested();
        app.exit(if ok { 0 } else { 1 });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_launch_options_handles_toast_activated_and_existing_flags() {
        let args = vec![
            "--toast-activated".to_string(),
            "--self-test-out".to_string(),
            "report.json".to_string(),
        ];
        let opts = parse_launch_options_from(&args);
        assert!(opts.toast_activated);
        assert!(!opts.headless_tray);
        assert!(!opts.quit_running);
        assert_eq!(opts.self_test_out, Some(PathBuf::from("report.json")));
    }

    #[test]
    fn self_test_benchmark_report_serializes_present_memory_readings() {
        let report = build_self_test_benchmark_report(
            Some((12.5, 6.25)),
            Some((48.0, 24.5)),
            Some((14.0, 7.0)),
            0,
            true,
        );
        let value = serde_json::to_value(&report).expect("serialize benchmark report");

        assert!(report.ok);
        assert_eq!(value.get("ok"), Some(&serde_json::json!(true)));
        assert_eq!(
            value.get("idleTrayWorkingSetMb"),
            Some(&serde_json::json!(12.5))
        );
        assert_eq!(
            value.get("idleTrayPrivateMb"),
            Some(&serde_json::json!(6.25))
        );
        assert_eq!(
            value.get("windowedShellWorkingSetMb"),
            Some(&serde_json::json!(48.0))
        );
        assert_eq!(
            value.get("windowedShellPrivateMb"),
            Some(&serde_json::json!(24.5))
        );
        assert_eq!(
            value.get("postReleaseTrayWorkingSetMb"),
            Some(&serde_json::json!(14.0))
        );
        assert_eq!(
            value.get("postReleaseTrayPrivateMb"),
            Some(&serde_json::json!(7.0))
        );
    }

    #[test]
    fn self_test_benchmark_report_fails_and_omits_missing_memory_readings() {
        let cases = [
            (
                None,
                Some((48.0, 24.5)),
                Some((14.0, 7.0)),
                &["idleTrayWorkingSetMb", "idleTrayPrivateMb"][..],
                &[
                    "windowedShellWorkingSetMb",
                    "windowedShellPrivateMb",
                    "postReleaseTrayWorkingSetMb",
                    "postReleaseTrayPrivateMb",
                ][..],
            ),
            (
                Some((12.5, 6.25)),
                None,
                Some((14.0, 7.0)),
                &["windowedShellWorkingSetMb", "windowedShellPrivateMb"][..],
                &[
                    "idleTrayWorkingSetMb",
                    "idleTrayPrivateMb",
                    "postReleaseTrayWorkingSetMb",
                    "postReleaseTrayPrivateMb",
                ][..],
            ),
            (
                Some((12.5, 6.25)),
                Some((48.0, 24.5)),
                None,
                &["postReleaseTrayWorkingSetMb", "postReleaseTrayPrivateMb"][..],
                &[
                    "idleTrayWorkingSetMb",
                    "idleTrayPrivateMb",
                    "windowedShellWorkingSetMb",
                    "windowedShellPrivateMb",
                ][..],
            ),
        ];

        for (idle, windowed, post_release, omitted_keys, present_keys) in cases {
            let report = build_self_test_benchmark_report(idle, windowed, post_release, 0, true);
            let value = serde_json::to_value(&report).expect("serialize benchmark report");

            assert!(!report.ok);
            assert_eq!(value.get("ok"), Some(&serde_json::json!(false)));
            for key in omitted_keys {
                assert!(value.get(*key).is_none(), "expected {key} to be omitted");
            }
            for key in present_keys {
                assert!(value.get(*key).is_some(), "expected {key} to be present");
            }
        }
    }
}
