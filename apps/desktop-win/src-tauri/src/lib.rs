// Author: Tanner
// Osmat v2.4.4 — Lightweight Tauri v2 + WebView2 Host (Single-Instance Wakeup, Hub Auto-Boot, SW_SHOWNORMAL Reveal)

mod dictation;
mod desktop_actions;
mod file_links;
pub mod host_runtime;
pub mod hub_auth;
pub mod power_wake;
pub mod runner_runtime;
pub mod single_instance;
pub(crate) mod tray_and_selftest;
pub mod win32_shell;
mod window_events;
pub mod window_lifecycle;
pub mod window_state;

pub use tray_and_selftest::SelfTestBenchmarkReport;

use host_runtime::{
    cached_verify_floor_job, ensure_local_hub_online, osmat_local_data_dir,
    stop_managed_hub_child, LocalHubBootStatus,
};
use single_instance::{
    load_or_create_instance_token, notify_single_instance_handoff_failed,
    send_single_instance_command_with_ack_retry, should_notify_handoff_failure,
    SingleInstanceServer, SINGLE_INSTANCE_PORT,
};
use runner_runtime::{
    ensure_osmat_runner_online_if_enabled, get_launch_at_login, get_osmat_runner_status,
    migrate_legacy_agenthub_config, set_launch_at_login, set_runner_auto_start, start_osmat_runner,
    stop_managed_runner, stop_osmat_runner_interactive, takeover_legacy_runner,
    LegacyMigrationOutcome, OsmatRunnerStatus, RunnerActionOutcome,
};
use tray_and_selftest::{setup_tray_icon, spawn_self_test_runner};
use osmat_win_driver::{
    build_doctor_report, capture_window_printwindow, init_per_monitor_dpi_v2, inspect_window_uia,
    list_desktop_windows, DesktopHostDoctorReport, DesktopPrintWindowResult,
    DesktopUiaInspectionResult, FloorJobVerificationResult, LiveDesktopWindowInfo,
};
use std::env;
use std::fs;
use std::net::{SocketAddr, TcpListener};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::webview::Color;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use win32_shell::{
    allow_host_set_foreground, clear_caption_hit_rects, force_reveal_and_focus_hwnd_raw,
    get_zoom_factor, init_theme_preference, initial_window_bg_rgba,
    install_window_shell_hooks_raw, is_dark_theme_enabled, set_and_persist_theme_preference,
    set_caption_hit_rects, set_window_dark_theme_raw, set_zoom_factor, CssRect,
};
use window_events::{
    emit_window_zoom_event, handle_main_window_metric_event, notify_maximized_state_if_changed,
    reset_emitted_maximized_state, resolve_toggled_maximized_state,
};
use window_lifecycle::{
    merge_pending_activate_focus, reset_pending_activate_focus, take_pending_activate_focus,
    write_recovery_crash_log, FALLBACK_UNCLOAK_TIMEOUT_MS,
};

static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static QUIT_CLEANUP_STARTED: AtomicBool = AtomicBool::new(false);
static CLOSE_TO_TRAY_ENABLED: AtomicBool = AtomicBool::new(true);
static UNCLOAKED_READY: AtomicBool = AtomicBool::new(false);
static WINDOW_GEN: AtomicU64 = AtomicU64::new(0);
static FIRST_FRAME_SEQ: AtomicU64 = AtomicU64::new(0);
static RECOVERY_RETRIES_USED: AtomicU32 = AtomicU32::new(0);

fn window_create_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone)]
struct HostLaunchOptions {
    headless_tray: bool,
    quit_running: bool,
    self_test_out: Option<PathBuf>,
    self_test_stdout: bool,
}

pub(crate) fn mark_quit_requested() {
    QUIT_REQUESTED.store(true, Ordering::SeqCst);
}

pub(crate) fn request_app_quit(app: &AppHandle) {
    mark_quit_requested();
    if QUIT_CLEANUP_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let handle = app.clone();
    thread::spawn(move || {
        let _ = release_main_webview(&handle);
        power_wake::unregister_system_power_listener();
        stop_managed_runner();
        stop_managed_hub_child();
        power_wake::notify_watchdog_wake();
        handle.exit(0);
    });
}

fn parse_launch_options() -> HostLaunchOptions {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut opts = HostLaunchOptions {
        headless_tray: false,
        quit_running: false,
        self_test_out: None,
        self_test_stdout: false,
    };
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--headless-tray" => opts.headless_tray = true,
            "--quit" => opts.quit_running = true,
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

fn uncloak_and_reveal_main(app: &AppHandle, activate_focus: bool) -> bool {
    if app.get_webview_window("main").is_none() {
        UNCLOAKED_READY.store(false, Ordering::SeqCst);
        return false;
    }
    let expected_gen = WINDOW_GEN.load(Ordering::SeqCst);
    let plan = window_state::plan_window_reveal(
        window_state::take_pending_restore_maximized(),
        activate_focus,
    );
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if WINDOW_GEN.load(Ordering::SeqCst) != expected_gen {
            return;
        }
        let Some(live_win) = handle.get_webview_window("main") else {
            UNCLOAKED_READY.store(false, Ordering::SeqCst);
            return;
        };
        let _ = live_win.unminimize();
        if plan.maximize {
            let _ = live_win.maximize();
        }
        if plan.show {
            let _ = live_win.show();
        }
        if plan.uncloak {
            if let Ok(hwnd) = live_win.hwnd() {
                force_reveal_and_focus_hwnd_raw(hwnd.0 as usize, plan.focus);
            }
        }
        if plan.focus {
            let _ = live_win.set_focus();
        }
        UNCLOAKED_READY.store(true, Ordering::SeqCst);
    })
    .is_ok()
}

pub fn open_or_focus_main_window(app: &AppHandle, activate_focus: bool) -> Result<bool, String> {
    let _guard = window_create_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _ = init_theme_preference();
    if app.get_webview_window("main").is_some() {
        if !UNCLOAKED_READY.load(Ordering::SeqCst) {
            merge_pending_activate_focus(activate_focus);
            return Ok(true);
        }
        let _ = uncloak_and_reveal_main(app, activate_focus);
        return Ok(true);
    }

    let gen = WINDOW_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    UNCLOAKED_READY.store(false, Ordering::SeqCst);
    reset_pending_activate_focus(activate_focus);
    window_state::set_pending_restore_maximized(false);
    let (bg_r, bg_g, bg_b, bg_a) = initial_window_bg_rgba(is_dark_theme_enabled());
    let initial_bg = Color(bg_r, bg_g, bg_b, bg_a);
    let saved_placement = window_state::load_saved_window_placement();
    let build_once = || {
        let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
            .title("Osmat")
            .disable_drag_drop_handler()
            .decorations(false)
            .inner_size(window_state::DEFAULT_INNER_WIDTH, window_state::DEFAULT_INNER_HEIGHT)
            .min_inner_size(window_state::MIN_INNER_WIDTH, window_state::MIN_INNER_HEIGHT)
            .visible(false)
            .focused(activate_focus)
            .background_color(initial_bg);
        if saved_placement.is_none() {
            builder = builder.center();
        }
        builder.build()
    };

    let win = match build_once() {
        Ok(w) => w,
        Err(first_err) => {
            let prev = RECOVERY_RETRIES_USED.fetch_add(1, Ordering::SeqCst);
            if prev >= 1 {
                let msg = format!("WebView2 create failed after retry: {first_err}");
                write_recovery_crash_log(&msg);
                return Err(msg);
            }
            thread::sleep(Duration::from_millis(120));
            match build_once() {
                Ok(w) => w,
                Err(second_err) => {
                    let msg = format!("WebView2 retry failed: {second_err}");
                    write_recovery_crash_log(&msg);
                    return Err(msg);
                }
            }
        }
    };
    RECOVERY_RETRIES_USED.store(0, Ordering::SeqCst);

    let saved_zoom = get_zoom_factor();
    if (saved_zoom - 1.0).abs() > 0.001 {
        let _ = win.set_zoom(saved_zoom);
    }

    let cloak_verified = {
        let handle = app.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        if app
            .run_on_main_thread(move || {
                let ok = handle
                    .get_webview_window("main")
                    .and_then(|live_win| live_win.hwnd().ok())
                    .map(|hwnd| install_window_shell_hooks_raw(hwnd.0 as usize))
                    .unwrap_or(false);
                let _ = tx.send(ok);
            })
            .is_ok()
        {
            rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
        } else {
            false
        }
    };

    if let Some(ref saved) = saved_placement {
        if !window_state::apply_saved_window_placement(&win, saved) {
            let _ = win.center();
        }
    }

    if UNCLOAKED_READY.load(Ordering::SeqCst) {
        let should_focus = take_pending_activate_focus() || activate_focus;
        let _ = uncloak_and_reveal_main(app, should_focus);
    }

    let fallback_handle = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(FALLBACK_UNCLOAK_TIMEOUT_MS));
        let _g = window_create_lock().lock().unwrap_or_else(|e| e.into_inner());
        if WINDOW_GEN.load(Ordering::SeqCst) == gen && !UNCLOAKED_READY.load(Ordering::SeqCst) {
            let should_focus = take_pending_activate_focus();
            let _ = uncloak_and_reveal_main(&fallback_handle, should_focus);
        }
    });

    Ok(cloak_verified)
}

pub(crate) fn spawn_release_main_webview(app: AppHandle) {
    thread::spawn(move || {
        let _ = release_main_webview(&app);
    });
}

pub fn release_main_webview(app: &AppHandle) -> bool {
    if window_lifecycle::is_ui_thread() {
        spawn_release_main_webview(app.clone());
        return true;
    }
    let _guard = window_create_lock().lock().unwrap_or_else(|e| e.into_inner());
    WINDOW_GEN.fetch_add(1, Ordering::SeqCst);
    UNCLOAKED_READY.store(false, Ordering::SeqCst);
    reset_pending_activate_focus(false);
    reset_emitted_maximized_state();
    clear_caption_hit_rects();
    if let Some(win) = app.get_webview_window("main") {
        window_state::capture_and_persist_window_placement(&win);
        window_state::set_pending_restore_maximized(false);
        let _ = window_state::request_pre_release_flush(&win, window_state::PRE_RELEASE_FLUSH_TIMEOUT);
        let destroy_token = window_lifecycle::begin_main_window_destroy();
        if win.destroy().is_ok() {
            let _ = window_lifecycle::wait_for_main_window_destroyed(
                destroy_token,
                window_lifecycle::WINDOW_DESTROY_TIMEOUT,
            );
            true
        } else {
            window_lifecycle::cancel_main_window_destroy(destroy_token);
            false
        }
    } else {
        window_state::set_pending_restore_maximized(false);
        true
    }
}

#[tauri::command]
async fn osmat_first_frame_ready(app: AppHandle, seq: Option<u64>) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = window_create_lock().lock().unwrap_or_else(|e| e.into_inner());
        let next = seq.unwrap_or_else(|| FIRST_FRAME_SEQ.fetch_add(1, Ordering::SeqCst) + 1);
        FIRST_FRAME_SEQ.store(next, Ordering::SeqCst);
        let activate_focus = take_pending_activate_focus();
        let _ = uncloak_and_reveal_main(&app, activate_focus);
        next
    })
    .await
    .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
fn osmat_set_close_to_tray(enabled: bool) -> bool {
    CLOSE_TO_TRAY_ENABLED.store(enabled, Ordering::SeqCst);
    enabled
}

#[tauri::command]
fn osmat_update_caption_hit_rects(top_bar_height: f64, rects: Vec<CssRect>) -> bool {
    set_caption_hit_rects(top_bar_height, rects);
    true
}

#[tauri::command]
fn osmat_update_caption_rects(bar_height: f64, interactive_rects: Vec<CssRect>) -> bool {
    set_caption_hit_rects(bar_height, interactive_rects);
    true
}

#[tauri::command]
fn osmat_set_window_theme(app: AppHandle, dark: bool) -> bool {
    let _ = set_and_persist_theme_preference(dark);
    if app.get_webview_window("main").is_some() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(live_win) = handle.get_webview_window("main") {
                if let Ok(hwnd) = live_win.hwnd() {
                    let _ = set_window_dark_theme_raw(hwnd.0 as usize, dark);
                }
            }
        });
        return true;
    }
    false
}

#[tauri::command]
fn osmat_release_webview(app: AppHandle) -> bool {
    spawn_release_main_webview(app);
    true
}

#[tauri::command]
fn osmat_window_minimize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        return win.minimize().is_ok();
    }
    false
}

#[tauri::command]
fn osmat_window_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|win| win.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn osmat_window_toggle_maximize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let maximized = win.is_maximized().unwrap_or(false);
        let toggle_res = if maximized { win.unmaximize() } else { win.maximize() };
        let actual = resolve_toggled_maximized_state(maximized, toggle_res, win.is_maximized());
        notify_maximized_state_if_changed(&win, actual);
        return actual;
    }
    false
}

#[tauri::command]
fn osmat_window_start_dragging(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        return win.start_dragging().is_ok();
    }
    false
}

#[tauri::command]
fn osmat_window_close(app: AppHandle) -> bool {
    if CLOSE_TO_TRAY_ENABLED.load(Ordering::SeqCst) {
        spawn_release_main_webview(app);
    } else {
        request_app_quit(&app);
    }
    true
}

#[tauri::command]
fn osmat_window_set_zoom(app: AppHandle, factor: f64) -> bool {
    let safe_factor = set_zoom_factor(factor);
    if let Some(win) = app.get_webview_window("main") {
        let ok = win.set_zoom(safe_factor).is_ok();
        if ok {
            emit_window_zoom_event(&win, safe_factor);
        }
        return ok;
    }
    false
}

#[tauri::command]
async fn osmat_host_doctor(app: AppHandle) -> Result<DesktopHostDoctorReport, String> {
    let loaded = app.get_webview_window("main").is_some();
    tauri::async_runtime::spawn_blocking(move || build_doctor_report(Some(loaded)))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_desktop_windows() -> Result<Vec<LiveDesktopWindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(list_desktop_windows)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_inspect_uia(
    hwnd: usize,
    max_nodes: Option<usize>,
) -> Result<DesktopUiaInspectionResult, String> {
    let cap = max_nodes.unwrap_or(40);
    tauri::async_runtime::spawn_blocking(move || inspect_window_uia(hwnd, cap))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_capture_window(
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
async fn osmat_verify_floor_job() -> Result<FloorJobVerificationResult, String> {
    tauri::async_runtime::spawn_blocking(cached_verify_floor_job)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
fn osmat_get_local_hub_token() -> String {
    hub_auth::local_hub_api_token().to_string()
}

#[tauri::command]
fn osmat_notify_desktop(app: AppHandle, title: String, body: String) -> bool {
    desktop_actions::notify(&app, &title, &body).unwrap_or(false)
}

#[tauri::command]
async fn osmat_ensure_local_hub() -> Result<LocalHubBootStatus, String> {
    tauri::async_runtime::spawn_blocking(ensure_local_hub_online)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_runner_status() -> Result<OsmatRunnerStatus, String> {
    tauri::async_runtime::spawn_blocking(get_osmat_runner_status)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_runner_start(workspace_path: Option<String>) -> Result<RunnerActionOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || start_osmat_runner(workspace_path))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_runner_stop() -> Result<RunnerActionOutcome, String> {
    tauri::async_runtime::spawn_blocking(stop_osmat_runner_interactive)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_runner_set_auto_start(enabled: bool) -> Result<OsmatRunnerStatus, String> {
    tauri::async_runtime::spawn_blocking(move || set_runner_auto_start(enabled))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_codex_control(action: String) -> Result<osmat_runner::control_cli::State, String> {
    tauri::async_runtime::spawn_blocking(move || osmat_runner::control_cli::manage(&action))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())
}

#[tauri::command]
async fn osmat_runner_migrate_legacy_config() -> Result<LegacyMigrationOutcome, String> {
    tauri::async_runtime::spawn_blocking(migrate_legacy_agenthub_config)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
async fn osmat_runner_takeover_legacy(
    disable_legacy_autostart: Option<bool>,
) -> Result<RunnerActionOutcome, String> {
    let disable_autostart = disable_legacy_autostart.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || takeover_legacy_runner(disable_autostart))
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))
}

#[tauri::command]
fn osmat_get_launch_at_login() -> bool {
    get_launch_at_login()
}

#[tauri::command]
fn osmat_set_launch_at_login(enabled: bool) -> Result<bool, String> {
    set_launch_at_login(enabled)
}

pub fn run_desktop_host() {
    window_lifecycle::register_ui_thread();
    let _ = init_per_monitor_dpi_v2();
    let _ = init_theme_preference();
    let opts = parse_launch_options();
    let is_self_test = opts.self_test_out.is_some() || opts.self_test_stdout;

    if opts.quit_running {
        let _ = send_single_instance_command_with_ack_retry("QUIT");
        return;
    }

    let instance_server = if is_self_test {
        None
    } else {
        match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], SINGLE_INSTANCE_PORT))) {
            Ok(listener) => {
                let token = load_or_create_instance_token();
                Some(SingleInstanceServer::start(listener, token))
            }
            Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
                let handed_off = if opts.headless_tray {
                    send_single_instance_command_with_ack_retry("PING").is_some()
                } else if let Some(ack) = send_single_instance_command_with_ack_retry("PING") {
                    let _ = allow_host_set_foreground(ack.host_pid);
                    send_single_instance_command_with_ack_retry("SHOW").is_some()
                } else {
                    false
                };
                if !handed_off {
                    eprintln!(
                        "Osmat single-instance port 127.0.0.1:{SINGLE_INSTANCE_PORT} is already in use and IPC handoff failed after retries; exiting to prevent duplicate host."
                    );
                    if should_notify_handoff_failure(handed_off, opts.headless_tray) {
                        notify_single_instance_handoff_failed(SINGLE_INSTANCE_PORT);
                    }
                }
                return;
            }
            Err(err) => {
                eprintln!(
                    "Osmat failed to bind single-instance port 127.0.0.1:{SINGLE_INSTANCE_PORT}: {err}"
                );
                None
            }
        }
    };

    let app = tauri::Builder::default()
        .manage(dictation::Dictation::default())
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::Moved(_) => {
                        window_state::record_window_event(window);
                    }
                    WindowEvent::Resized(_) => {
                        window_state::record_window_event(window);
                        handle_main_window_metric_event(window, event);
                    }
                    WindowEvent::ScaleFactorChanged {
                        scale_factor,
                        new_inner_size,
                        ..
                    } => {
                        window_state::record_window_scale_factor_changed(
                            window,
                            *scale_factor,
                            *new_inner_size,
                        );
                        handle_main_window_metric_event(window, event);
                    }
                    WindowEvent::Destroyed => {
                        reset_emitted_maximized_state();
                        window.state::<dictation::Dictation>().cancel();
                        let _ = window_lifecycle::notify_main_window_destroyed();
                    }
                    _ => {
                        handle_main_window_metric_event(window, event);
                    }
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if QUIT_REQUESTED.load(Ordering::SeqCst) {
                    return;
                }
                api.prevent_close();
                if CLOSE_TO_TRAY_ENABLED.load(Ordering::SeqCst) {
                    spawn_release_main_webview(window.app_handle().clone());
                } else {
                    request_app_quit(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            dictation::osmat_start_dictation,
            dictation::osmat_finish_dictation,
            window_state::osmat_flush_complete,
            osmat_first_frame_ready,
            osmat_set_close_to_tray,
            osmat_update_caption_hit_rects,
            osmat_update_caption_rects,
            osmat_set_window_theme,
            osmat_release_webview,
            osmat_window_minimize,
            osmat_window_is_maximized,
            osmat_window_toggle_maximize,
            osmat_window_start_dragging,
            osmat_window_close,
            osmat_window_set_zoom,
            osmat_host_doctor,
            osmat_desktop_windows,
            osmat_inspect_uia,
            osmat_capture_window,
            osmat_verify_floor_job,
            osmat_ensure_local_hub,
            osmat_get_local_hub_token,
            osmat_notify_desktop,
            desktop_actions::osmat_open_external,
            file_links::osmat_file_link,
            osmat_runner_status,
            osmat_codex_control,
            osmat_runner_start,
            osmat_runner_stop,
            osmat_runner_set_auto_start,
            osmat_runner_migrate_legacy_config,
            osmat_runner_takeover_legacy,
            osmat_get_launch_at_login,
            osmat_set_launch_at_login,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            setup_tray_icon(&handle)?;
            let resume_handle = handle.clone();
            power_wake::set_system_resume_callback(move || {
                let eval_handle = resume_handle.clone();
                thread::spawn(move || {
                    if let Some(win) = eval_handle.get_webview_window("main") {
                        let _ = win.eval("window.dispatchEvent(new Event('online'))");
                    }
                });
            });
            if let Err(code) = power_wake::register_system_power_listener() {
                eprintln!("Osmat power resume listener registration failed: win32 error {code}");
            }
            if let Some(server) = instance_server {
                let show_app = handle.clone();
                let quit_app = handle.clone();
                server.attach_callbacks(
                    move || {
                        // Show/focus window immediately (<10ms) and ensure hub & runner health off-thread to prevent 2.7s wake stalls.
                        let _ = open_or_focus_main_window(&show_app, true);
                        thread::spawn(|| {
                            let _ = ensure_local_hub_online();
                        });
                        thread::spawn(|| {
                            let _ = ensure_osmat_runner_online_if_enabled();
                        });
                    },
                    move || {
                        request_app_quit(&quit_app);
                    },
                );
            }

            if is_self_test {
                spawn_self_test_runner(handle, opts.self_test_out.clone(), opts.self_test_stdout);
            } else if !QUIT_REQUESTED.load(Ordering::SeqCst) {
                // Start `osmat-runner` immediately without waiting for Codex CLI update latency
                thread::spawn(|| {
                    let _ = ensure_osmat_runner_online_if_enabled();
                });
                thread::spawn(|| {
                    if let Err(err) = osmat_runner::control_cli::manage("update") {
                        eprintln!("Osmat Codex CLI update: {err}");
                    }
                });
                thread::spawn(|| {
                    let _ = ensure_local_hub_online();
                });
                if !opts.headless_tray {
                    thread::spawn(move || {
                        let _ = open_or_focus_main_window(&handle, true);
                    });
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to initialize Osmat Tauri v2 host");

    app.run(|_app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            if !QUIT_REQUESTED.load(Ordering::SeqCst) {
                api.prevent_exit();
            } else if !QUIT_CLEANUP_STARTED.swap(true, Ordering::SeqCst) {
                power_wake::unregister_system_power_listener();
                stop_managed_runner();
                stop_managed_hub_child();
                power_wake::notify_watchdog_wake();
            }
        }
        RunEvent::Exit => {
            power_wake::unregister_system_power_listener();
            if !QUIT_CLEANUP_STARTED.swap(true, Ordering::SeqCst) {
                stop_managed_runner();
                stop_managed_hub_child();
                power_wake::notify_watchdog_wake();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_bg_color_matches_win32_shell_theme_palette() {
        let (lr, lg, lb, la) = initial_window_bg_rgba(false);
        let light = Color(lr, lg, lb, la);
        assert_eq!((light.0, light.1, light.2, light.3), (247, 249, 252, 255));
        let (dr, dg, db, da) = initial_window_bg_rgba(true);
        let dark = Color(dr, dg, db, da);
        assert_eq!((dark.0, dark.1, dark.2, dark.3), (14, 18, 27, 255));
    }
}
