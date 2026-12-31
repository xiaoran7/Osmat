// Author: Tanner
// Osmat v2.4.4 — Lightweight Tauri v2 + WebView2 Host (Single-Instance Wakeup, Hub Auto-Boot, SW_SHOWNORMAL Reveal)

mod desktop_actions;
mod dictation;
mod file_links;
pub mod global_hotkey;
mod host_commands;
pub mod host_runtime;
pub mod hub_auth;
mod node_probe;
pub mod power_wake;
pub mod runner_runtime;
pub mod single_instance;
pub mod taskbar_status;
mod toast_activation;
pub(crate) mod tray_and_selftest;
pub mod webview_recovery;
pub mod win32_shell;
mod window_events;
pub mod window_lifecycle;
mod window_reveal_state;
pub mod window_state;
pub mod window_theme;

pub use tray_and_selftest::SelfTestBenchmarkReport;

use host_runtime::{ensure_local_hub_online, stop_managed_hub_child};
use osmat_win_driver::init_per_monitor_dpi_v2;
use runner_runtime::{ensure_osmat_runner_online_if_enabled, stop_managed_runner};
use single_instance::{
    bind_single_instance_or_handoff, load_or_create_instance_token,
    mark_active_single_instance_server_shutting_down, notify_single_instance_handoff_failed,
    register_active_single_instance_server, send_single_instance_command_with_ack_retry,
    should_notify_handoff_failure, shutdown_active_single_instance_server,
    SingleInstanceBindOutcome, SingleInstanceServer, SINGLE_INSTANCE_PORT,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tray_and_selftest::{parse_launch_options, setup_tray_icon, spawn_self_test_runner};
use win32_shell::{
    allow_host_set_foreground, clear_caption_hit_rects, force_reveal_and_focus_hwnd_raw,
    get_zoom_factor, install_window_shell_hooks_raw, sanitize_zoom_factor, set_caption_hit_rects,
    set_zoom_factor, show_cloaked_hwnd_no_activate_raw, CssRect,
};
use window_events::{
    emit_window_zoom_event, handle_main_window_metric_event, notify_maximized_state_if_changed,
    reset_emitted_maximized_state, resolve_toggled_maximized_state,
};
use window_lifecycle::{
    write_recovery_crash_log, ExistingWindowAction, FALLBACK_UNCLOAK_TIMEOUT_MS,
};
use window_theme::{init_theme_preference, initial_window_bg_color};

static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static QUIT_CLEANUP_STARTED: AtomicBool = AtomicBool::new(false);
static QUIT_CLEANUP_DONE: AtomicBool = AtomicBool::new(false);
static CLOSE_TO_TRAY_ENABLED: AtomicBool = AtomicBool::new(true);
static FIRST_FRAME_SEQ: AtomicU64 = AtomicU64::new(0);
static OPEN_ATTEMPT_SEQ: AtomicU64 = AtomicU64::new(0);

fn window_create_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub(crate) fn is_quit_requested() -> bool {
    QUIT_REQUESTED.load(Ordering::SeqCst)
}

pub(crate) fn is_close_to_tray_enabled() -> bool {
    CLOSE_TO_TRAY_ENABLED.load(Ordering::SeqCst)
}

pub(crate) fn mark_quit_requested() {
    QUIT_REQUESTED.store(true, Ordering::SeqCst);
}

pub(crate) fn next_open_attempt_seq() -> u64 {
    OPEN_ATTEMPT_SEQ.fetch_add(1, Ordering::SeqCst) + 1
}

pub(crate) fn request_app_quit(app: &AppHandle) {
    mark_quit_requested();
    mark_active_single_instance_server_shutting_down();
    if QUIT_CLEANUP_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let handle = app.clone();
    thread::spawn(move || {
        shutdown_active_single_instance_server();
        global_hotkey::shutdown_global_hotkey();
        toast_activation::shutdown_toast_activator();
        let _ = release_main_webview(&handle);
        power_wake::unregister_system_power_listener();
        stop_managed_runner();
        stop_managed_hub_child();
        power_wake::notify_all_watchdogs_wake();
        QUIT_CLEANUP_DONE.store(true, Ordering::SeqCst);
        handle.exit(0);
    });
}

fn uncloak_and_reveal_main(
    app: &AppHandle,
    expected_gen: u64,
    activate_focus: bool,
    pending_eval_script: Option<String>,
) -> bool {
    if app.get_webview_window("main").is_none() {
        return false;
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if window_lifecycle::current_window_generation() != expected_gen {
            return;
        }
        let Some(live_win) = handle.get_webview_window("main") else {
            return;
        };
        let plan = window_state::plan_window_reveal(
            window_state::is_pending_restore_maximized(),
            activate_focus,
        );
        if plan.focus {
            let _ = live_win.unminimize();
        }
        if plan.maximize {
            let _ = live_win.maximize();
        }
        if plan.show {
            let _ = live_win.show();
        }
        if plan.maximize {
            window_state::set_pending_restore_maximized(false);
        }
        if plan.uncloak {
            if let Ok(hwnd) = live_win.hwnd() {
                force_reveal_and_focus_hwnd_raw(hwnd.0 as usize, plan.focus);
            }
        }
        if !plan.focus && !plan.maximize {
            window_state::mark_pending_restore_maximized_deferred();
        }
        if plan.focus {
            let _ = live_win.set_focus();
        }
        if let Some(script) = pending_eval_script {
            let _ = live_win.eval(&script);
        }
    })
    .is_ok()
}

pub fn open_or_focus_main_window(app: &AppHandle, activate_focus: bool) -> Result<bool, String> {
    open_or_focus_main_window_with_seq(app, activate_focus, None).1
}

pub(crate) fn open_or_focus_main_window_with_seq(
    app: &AppHandle,
    activate_focus: bool,
    eval_script: Option<String>,
) -> (u64, Result<bool, String>) {
    if QUIT_REQUESTED.load(Ordering::SeqCst) {
        return (0, Ok(false));
    }
    let _guard = window_create_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if QUIT_REQUESTED.load(Ordering::SeqCst) {
        return (0, Ok(false));
    }
    let attempt_seq = next_open_attempt_seq();
    let _ = init_theme_preference();
    if let Some(win) = app.get_webview_window("main") {
        if let ExistingWindowAction::RevealNow {
            generation,
            activate_focus: focus,
        } = window_lifecycle::on_open_or_focus_existing(activate_focus, eval_script.clone())
        {
            let _ = uncloak_and_reveal_main(app, generation, focus, None);
            if let Some(script) = eval_script {
                let _ = win.eval(&script);
            }
        }
        return (attempt_seq, Ok(true));
    }

    let gen = window_lifecycle::begin_window_create(activate_focus);
    window_state::set_pending_restore_maximized(false);
    let initial_bg = initial_window_bg_color();
    let saved_placement = window_state::load_saved_window_placement();
    let init_script = format!("window.__OSMAT_WINDOW_GEN__ = {gen};");
    let build_once = || {
        let mut builder =
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Osmat")
                .disable_drag_drop_handler()
                .decorations(false)
                .inner_size(
                    window_state::DEFAULT_INNER_WIDTH,
                    window_state::DEFAULT_INNER_HEIGHT,
                )
                .min_inner_size(
                    window_state::MIN_INNER_WIDTH,
                    window_state::MIN_INNER_HEIGHT,
                )
                .visible(false)
                .focused(activate_focus)
                .background_color(initial_bg)
                .initialization_script(&init_script);
        if saved_placement.is_none() {
            builder = builder.center();
        }
        builder.build()
    };

    let win = match window_lifecycle::try_build_window_with_retry(
        build_once,
        thread::sleep,
        window_lifecycle::WEBVIEW_CREATE_RETRY_DELAY,
    ) {
        Ok(w) => w,
        Err(err) => {
            window_lifecycle::on_release_window();
            let msg = format!("WebView2 create failed after retry: {err}");
            write_recovery_crash_log(&msg);
            return (attempt_seq, Err(msg));
        }
    };

    webview_recovery::on_window_created(gen);
    webview_recovery::attach_process_failed_handler(app, &win, gen);

    let saved_zoom = get_zoom_factor();
    if (saved_zoom - 1.0).abs() > 0.001 && win.set_zoom(saved_zoom).is_err() {
        set_zoom_factor(1.0);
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
        if !window_state::apply_saved_window_placement(app, &win, saved, gen) {
            let _ = win.center();
        }
    }

    if cloak_verified {
        let pump_handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let current_gen = window_lifecycle::current_window_generation();
            if current_gen != gen {
                return;
            }
            if let Some(hwnd) = pump_handle
                .get_webview_window("main")
                .and_then(|live_win| live_win.hwnd().ok())
            {
                let _ = show_cloaked_hwnd_no_activate_raw(
                    hwnd.0 as usize,
                    cloak_verified,
                    gen,
                    current_gen,
                );
            }
        });
    }

    let fallback_handle = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(FALLBACK_UNCLOAK_TIMEOUT_MS));
        let _g = window_create_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !QUIT_REQUESTED.load(Ordering::SeqCst) {
            if let Some(claim) = window_lifecycle::claim_initial_reveal(Some(gen)) {
                let _ = uncloak_and_reveal_main(
                    &fallback_handle,
                    claim.generation,
                    claim.activate_focus,
                    claim.pending_eval_script,
                );
            }
        }
    });

    (attempt_seq, Ok(cloak_verified))
}

pub(crate) fn spawn_release_main_webview(app: AppHandle) {
    let Some(target_gen) = window_lifecycle::try_schedule_release() else {
        return;
    };
    thread::spawn(move || {
        let _ = release_main_webview_for_generation(&app, Some(target_gen));
    });
}

pub fn release_main_webview(app: &AppHandle) -> bool {
    if window_lifecycle::is_ui_thread() {
        spawn_release_main_webview(app.clone());
        return true;
    }
    release_main_webview_for_generation(app, None)
}

fn release_main_webview_for_generation(app: &AppHandle, expected_generation: Option<u64>) -> bool {
    let _guard = window_create_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if window_lifecycle::begin_release_window(expected_generation).is_none() {
        return false;
    }
    webview_recovery::on_window_released();
    reset_emitted_maximized_state();
    taskbar_status::reset();
    clear_caption_hit_rects();
    if let Some(win) = app.get_webview_window("main") {
        window_state::capture_and_persist_window_placement(&win);
        window_state::set_pending_restore_maximized(false);
        let _ =
            window_state::request_pre_release_flush(&win, window_state::PRE_RELEASE_FLUSH_TIMEOUT);
        let destroy_token = window_lifecycle::begin_main_window_destroy();
        match win.destroy() {
            Ok(()) => {
                if window_lifecycle::wait_for_main_window_destroyed(
                    destroy_token,
                    window_lifecycle::WINDOW_DESTROY_TIMEOUT,
                ) {
                    return true;
                }
                eprintln!(
                    "Osmat main window destroy timed out after {}ms (expected_gen={expected_generation:?})",
                    window_lifecycle::WINDOW_DESTROY_TIMEOUT.as_millis()
                );
            }
            Err(err) => {
                window_lifecycle::cancel_main_window_destroy(destroy_token);
                eprintln!(
                    "Osmat main window destroy failed (expected_gen={expected_generation:?}): {err}"
                );
            }
        }
        if app.get_webview_window("main").is_some() {
            window_lifecycle::restore_alive_after_release_failure();
        }
        false
    } else {
        window_state::set_pending_restore_maximized(false);
        true
    }
}

#[cfg(windows)]
pub(crate) fn force_release_dead_main_webview(app: &AppHandle, expected_generation: u64) -> bool {
    let _guard = window_create_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if window_lifecycle::current_window_generation() != expected_generation {
        return false;
    }
    window_lifecycle::on_release_window();
    webview_recovery::on_window_released();
    reset_emitted_maximized_state();
    taskbar_status::reset();
    clear_caption_hit_rects();
    if let Some(win) = app.get_webview_window("main") {
        window_state::capture_and_persist_window_placement(&win);
        window_state::set_pending_restore_maximized(false);
        let destroy_token = window_lifecycle::begin_main_window_destroy();
        match win.destroy() {
            Ok(()) => {
                if window_lifecycle::wait_for_main_window_destroyed(
                    destroy_token,
                    window_lifecycle::WINDOW_DESTROY_TIMEOUT,
                ) {
                    return true;
                }
                eprintln!(
                    "Osmat dead main window destroy timed out after {}ms (gen={expected_generation})",
                    window_lifecycle::WINDOW_DESTROY_TIMEOUT.as_millis()
                );
            }
            Err(err) => {
                window_lifecycle::cancel_main_window_destroy(destroy_token);
                eprintln!(
                    "Osmat dead main window destroy failed (gen={expected_generation}): {err}"
                );
            }
        }
        if app.get_webview_window("main").is_some() {
            window_lifecycle::restore_alive_after_release_failure();
        }
        false
    } else {
        window_state::set_pending_restore_maximized(false);
        true
    }
}

#[tauri::command]
async fn osmat_first_frame_ready(
    app: AppHandle,
    seq: Option<u64>,
    window_gen: Option<u64>,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = window_create_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let next = seq.unwrap_or_else(|| FIRST_FRAME_SEQ.fetch_add(1, Ordering::SeqCst) + 1);
        FIRST_FRAME_SEQ.store(next, Ordering::SeqCst);
        if !QUIT_REQUESTED.load(Ordering::SeqCst) {
            if let Some(claim) = window_lifecycle::claim_initial_reveal(window_gen) {
                webview_recovery::on_first_frame_ready(claim.generation);
                let _ = uncloak_and_reveal_main(
                    &app,
                    claim.generation,
                    claim.activate_focus,
                    claim.pending_eval_script,
                );
            } else if let Some(gen) =
                window_gen.filter(|&g| window_lifecycle::current_window_generation() == g)
            {
                webview_recovery::on_first_frame_ready(gen);
            }
        }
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
        window_state::consume_deferred_restore_maximized_on_user_interaction();
        let maximized = win.is_maximized().unwrap_or(false);
        let toggle_res = if maximized {
            win.unmaximize()
        } else {
            win.maximize()
        };
        let actual = resolve_toggled_maximized_state(maximized, toggle_res, win.is_maximized());
        notify_maximized_state_if_changed(&win, actual);
        return actual;
    }
    false
}

#[tauri::command]
fn osmat_window_start_dragging(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        window_state::consume_deferred_restore_maximized_on_user_interaction();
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
    let safe_factor = sanitize_zoom_factor(factor);
    if let Some(win) = app.get_webview_window("main") {
        if win.set_zoom(safe_factor).is_ok() {
            set_zoom_factor(safe_factor);
            emit_window_zoom_event(&win, safe_factor);
            return true;
        }
    }
    false
}

pub fn run_desktop_host() {
    window_lifecycle::register_ui_thread();
    let _ = init_per_monitor_dpi_v2();
    let _ = init_theme_preference();
    let opts = parse_launch_options();
    let is_self_test = opts.self_test_out.is_some() || opts.self_test_stdout;

    if opts.quit_running {
        if !single_instance::send_quit_once() {
            eprintln!("Osmat 未确认退出，请检查运行中的会话和 Runner 状态。");
            std::process::exit(2);
        }
        return;
    }

    let instance_server = if is_self_test {
        None
    } else {
        match bind_single_instance_or_handoff(SINGLE_INSTANCE_PORT, || {
            if opts.headless_tray {
                send_single_instance_command_with_ack_retry("PING").is_some()
            } else if let Some(ack) = send_single_instance_command_with_ack_retry("PING") {
                let _ = allow_host_set_foreground(ack.host_pid);
                send_single_instance_command_with_ack_retry("SHOW").is_some()
            } else {
                false
            }
        }) {
            SingleInstanceBindOutcome::Bound(listener) => {
                let token = load_or_create_instance_token();
                let server = Arc::new(SingleInstanceServer::start(listener, token));
                register_active_single_instance_server(Arc::clone(&server));
                Some(server)
            }
            SingleInstanceBindOutcome::HandedOff => return,
            SingleInstanceBindOutcome::Blocked => {
                eprintln!(
                    "Osmat single-instance port 127.0.0.1:{SINGLE_INSTANCE_PORT} is already in use and IPC handoff failed after retries; exiting to prevent duplicate host."
                );
                if should_notify_handoff_failure(false, opts.headless_tray) {
                    notify_single_instance_handoff_failed(SINGLE_INSTANCE_PORT);
                }
                return;
            }
            SingleInstanceBindOutcome::BindError(err) => {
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
                    WindowEvent::Focused(focused) => {
                        if *focused {
                            window_state::consume_deferred_restore_maximized_on_user_interaction();
                        }
                        taskbar_status::on_window_focused(window, *focused);
                    }
                    WindowEvent::Destroyed => {
                        handle_main_window_metric_event(window, event);
                        reset_emitted_maximized_state();
                        taskbar_status::reset();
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
            window_theme::osmat_set_window_theme,
            osmat_release_webview,
            osmat_window_minimize,
            osmat_window_is_maximized,
            osmat_window_toggle_maximize,
            osmat_window_start_dragging,
            osmat_window_close,
            osmat_window_set_zoom,
            host_commands::osmat_host_doctor,
            host_commands::osmat_desktop_windows,
            host_commands::osmat_inspect_uia,
            host_commands::osmat_capture_window,
            host_commands::osmat_verify_floor_job,
            host_commands::osmat_ensure_local_hub,
            host_commands::osmat_get_local_hub_token,
            host_commands::osmat_notify_desktop,
            host_commands::osmat_take_pending_notification_target,
            taskbar_status::osmat_set_taskbar_status,
            desktop_actions::osmat_open_external,
            file_links::osmat_file_link,
            host_commands::osmat_runner_status,
            host_commands::osmat_codex_control,
            host_commands::osmat_runner_start,
            host_commands::osmat_runner_stop,
            host_commands::osmat_runner_set_auto_start,
            host_commands::osmat_runner_migrate_legacy_config,
            host_commands::osmat_runner_takeover_legacy,
            host_commands::osmat_get_launch_at_login,
            host_commands::osmat_set_launch_at_login,
            host_commands::osmat_get_global_hotkey,
            host_commands::osmat_set_global_hotkey,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            setup_tray_icon(&handle)?;
            let resume_handle = handle.clone();
            power_wake::set_system_resume_callback(move || {
                let eval_handle = resume_handle.clone();
                thread::spawn(move || {
                    if let Some(win) = eval_handle.get_webview_window("main") {
                        let _ = win.eval(power_wake::build_power_resumed_bridge_script());
                    }
                });
            });
            if let Err(code) = power_wake::register_system_power_listener() {
                eprintln!("Osmat power resume listener registration failed: win32 error {code}");
            }
            if toast_activation::should_init_toast_activator(is_self_test) {
                toast_activation::init_toast_activator(&handle);
            }
            if let Some(server) = instance_server {
                let show_app = handle.clone();
                let quit_app = handle.clone();
                server.attach_callbacks(
                    move || {
                        // Show/focus window immediately (<10ms) and ensure hub & runner health off-thread to prevent 2.7s wake stalls.
                        tray_and_selftest::open_or_focus_main_window_with_feedback(
                            &show_app, true, None,
                        );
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
                global_hotkey::init_global_hotkey(handle.clone());
                thread::spawn(desktop_actions::reconcile_launch_at_login_on_startup);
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
                    toast_activation::spawn_initial_workbench_open(handle, opts.toast_activated);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to initialize Osmat Tauri v2 host");

    app.run(|_app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            match window_lifecycle::decide_exit_requested(
                &QUIT_REQUESTED,
                &QUIT_CLEANUP_STARTED,
                &QUIT_CLEANUP_DONE,
            ) {
                window_lifecycle::ExitRequestedAction::PreventExit => api.prevent_exit(),
                window_lifecycle::ExitRequestedAction::RunCleanupAndAllowExit => {
                    global_hotkey::shutdown_global_hotkey();
                    toast_activation::shutdown_toast_activator();
                    shutdown_active_single_instance_server();
                    power_wake::unregister_system_power_listener();
                    stop_managed_runner();
                    stop_managed_hub_child();
                    power_wake::notify_all_watchdogs_wake();
                    QUIT_CLEANUP_DONE.store(true, Ordering::SeqCst);
                }
                window_lifecycle::ExitRequestedAction::AllowExit => {
                    toast_activation::shutdown_toast_activator();
                    shutdown_active_single_instance_server();
                }
            }
        }
        RunEvent::Exit => {
            global_hotkey::shutdown_global_hotkey();
            toast_activation::shutdown_toast_activator();
            shutdown_active_single_instance_server();
            power_wake::unregister_system_power_listener();
            if !QUIT_CLEANUP_STARTED.swap(true, Ordering::SeqCst) {
                stop_managed_runner();
                stop_managed_hub_child();
                power_wake::notify_all_watchdogs_wake();
                QUIT_CLEANUP_DONE.store(true, Ordering::SeqCst);
            }
        }
        _ => {}
    });
}
