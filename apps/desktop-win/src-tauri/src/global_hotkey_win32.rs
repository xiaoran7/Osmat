// Author: Tanner
// Osmat — Win32 Message-Only Window (HWND_MESSAGE) & RegisterHotKey Worker for Global Summon Hotkey

use super::{
    decide_hotkey_toggle_action, load_config_from, parse_accelerator, save_config_to,
    GlobalHotkeyConfig, GlobalHotkeyStatus, GlobalHotkeyUpdateResult, HotkeyToggleAction,
    MainWindowSnapshot, ParsedAccelerator, MOD_NOREPEAT_BIT,
};
use crate::host_runtime::osmat_local_data_dir;
use std::ffi::c_void;
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    ERROR_HOTKEY_ALREADY_REGISTERED, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW,
    PostQuitMessage, RegisterClassExW, TranslateMessage, UnregisterClassW, HWND_MESSAGE, MSG,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_HOTKEY, WNDCLASSEXW,
};

const HOTKEY_ID: i32 = 0x4F53;
const WM_APP_HOTKEY_CMD: u32 = WM_APP + 0x21;
const WORKER_REPLY_TIMEOUT: Duration = Duration::from_secs(3);

enum WorkerCommand {
    GetStatus(mpsc::SyncSender<GlobalHotkeyStatus>),
    SetConfig {
        enabled: bool,
        accelerator: String,
        reply: mpsc::SyncSender<GlobalHotkeyUpdateResult>,
    },
    Shutdown,
}

struct WorkerHandle {
    hwnd_raw: isize,
    cmd_tx: mpsc::Sender<WorkerCommand>,
    join_handle: Option<thread::JoinHandle<()>>,
}

fn manager_slot() -> &'static Mutex<Option<WorkerHandle>> {
    static SLOT: OnceLock<Mutex<Option<WorkerHandle>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

unsafe extern "system" fn hotkey_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

fn register_hotkey_win32(
    hwnd: HWND,
    id: i32,
    parsed: &ParsedAccelerator,
) -> Result<(), (String, String)> {
    let mods = HOT_KEY_MODIFIERS(parsed.modifiers | MOD_NOREPEAT_BIT);
    match unsafe { RegisterHotKey(Some(hwnd), id, mods, parsed.vk) } {
        Ok(()) => Ok(()),
        Err(err) => {
            if err.code() == ERROR_HOTKEY_ALREADY_REGISTERED.to_hresult() {
                Err((
                    "hotkey_conflict".to_string(),
                    format!(
                        "Global hotkey '{}' is already in use by another application",
                        parsed.canonical
                    ),
                ))
            } else {
                Err((
                    "registration_failed".to_string(),
                    format!(
                        "Failed to register global hotkey '{}': {err}",
                        parsed.canonical
                    ),
                ))
            }
        }
    }
}

fn dispatch_hotkey_toggle(app: &AppHandle) {
    if crate::is_quit_requested() {
        return;
    }
    let snapshot = match app.get_webview_window("main") {
        Some(win) => MainWindowSnapshot {
            exists: true,
            visible: win.is_visible().unwrap_or(false),
            minimized: win.is_minimized().unwrap_or(false),
            focused: win.is_focused().unwrap_or(false),
        },
        None => MainWindowSnapshot {
            exists: false,
            visible: false,
            minimized: false,
            focused: false,
        },
    };
    match decide_hotkey_toggle_action(snapshot, crate::is_close_to_tray_enabled()) {
        HotkeyToggleAction::WakeAndFocus => {
            crate::tray_and_selftest::wake_workbench_and_hub(app.clone());
        }
        HotkeyToggleAction::ReleaseToTray => {
            crate::spawn_release_main_webview(app.clone());
        }
        HotkeyToggleAction::MinimizeWindow => {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.minimize();
            }
        }
    }
}

struct ActiveState {
    config: GlobalHotkeyConfig,
    registered_id: Option<i32>,
    error_code: Option<String>,
    error: Option<String>,
}

impl ActiveState {
    fn to_status(&self) -> GlobalHotkeyStatus {
        GlobalHotkeyStatus {
            enabled: self.config.enabled,
            accelerator: self.config.accelerator.clone(),
            registered: self.registered_id.is_some(),
            error_code: self.error_code.clone(),
            error: self.error.clone(),
        }
    }

    fn to_update_result(
        &self,
        ok: bool,
        error_code: Option<String>,
        error: Option<String>,
    ) -> GlobalHotkeyUpdateResult {
        GlobalHotkeyUpdateResult {
            ok,
            enabled: self.config.enabled,
            accelerator: self.config.accelerator.clone(),
            registered: self.registered_id.is_some(),
            error_code,
            error,
        }
    }
}

fn apply_config_change(
    state: &mut ActiveState,
    enabled: bool,
    accelerator: String,
    register: impl FnOnce(i32, &ParsedAccelerator) -> Result<(), (String, String)>,
    unregister: impl FnOnce(i32),
    persist: impl FnOnce(&GlobalHotkeyConfig) -> Result<(), String>,
) -> GlobalHotkeyUpdateResult {
    let candidate_acc = if accelerator.trim().is_empty() && !enabled {
        state.config.accelerator.clone()
    } else {
        accelerator
    };

    let parsed = match parse_accelerator(&candidate_acc) {
        Ok(p) => p,
        Err(err) => {
            return state.to_update_result(false, Some(err.code.to_string()), Some(err.message));
        }
    };

    let next_config = GlobalHotkeyConfig {
        enabled,
        accelerator: parsed.canonical.clone(),
    };

    let previous = state.registered_id;
    let next = if !enabled {
        None
    } else if previous.is_some() && state.config.accelerator == parsed.canonical {
        previous
    } else {
        let id = if previous == Some(HOTKEY_ID) {
            HOTKEY_ID + 1
        } else {
            HOTKEY_ID
        };
        if let Err((code, msg)) = register(id, &parsed) {
            return state.to_update_result(false, Some(code), Some(msg));
        }
        Some(id)
    };

    if let Err(err) = persist(&next_config) {
        if let Some(id) = next.filter(|_| next != previous) {
            unregister(id);
        }
        return state.to_update_result(false, Some("persistence_failed".to_string()), Some(err));
    }

    if let Some(id) = previous.filter(|_| previous != next) {
        unregister(id);
    }
    state.registered_id = next;
    state.config = next_config;
    state.error_code = None;
    state.error = None;
    state.to_update_result(true, None, None)
}

fn post_command(handle: &WorkerHandle, cmd: WorkerCommand) -> bool {
    if handle.cmd_tx.send(cmd).is_err() {
        return false;
    }
    let hwnd = HWND(handle.hwnd_raw as *mut c_void);
    unsafe { PostMessageW(Some(hwnd), WM_APP_HOTKEY_CMD, WPARAM(0), LPARAM(0)) }.is_ok()
}

pub(super) fn init_global_hotkey(app: AppHandle) {
    let mut slot = manager_slot().lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_some() {
        return;
    }
    let (cmd_tx, cmd_rx) = mpsc::channel::<WorkerCommand>();
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Option<isize>>(1);

    let join_handle = thread::Builder::new()
        .name("osmat-global-hotkey".to_string())
        .spawn(move || {
            let class_wide: Vec<u16> = "OsmatGlobalHotkeyMsgClass\0".encode_utf16().collect();
            let hinstance = unsafe { GetModuleHandleW(PCWSTR::null()) }
                .map(|m| HINSTANCE(m.0))
                .unwrap_or_default();
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(hotkey_wnd_proc),
                hInstance: hinstance,
                lpszClassName: PCWSTR(class_wide.as_ptr()),
                ..Default::default()
            };
            unsafe {
                let _ = RegisterClassExW(&wc);
            }

            let Ok(hwnd) = (unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(class_wide.as_ptr()),
                    PCWSTR::null(),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    Some(HWND_MESSAGE),
                    None,
                    Some(hinstance),
                    None,
                )
            }) else {
                let _ = ready_tx.send(None);
                return;
            };

            let _ = ready_tx.send(Some(hwnd.0 as isize));

            let initial_config = load_config_from(&osmat_local_data_dir());
            let mut state = ActiveState {
                config: initial_config.clone(),
                registered_id: None,
                error_code: None,
                error: None,
            };

            if initial_config.enabled {
                match parse_accelerator(&initial_config.accelerator) {
                    Ok(parsed) => match register_hotkey_win32(hwnd, HOTKEY_ID, &parsed) {
                        Ok(()) => {
                            state.registered_id = Some(HOTKEY_ID);
                        }
                        Err((code, msg)) => {
                            eprintln!("Osmat global hotkey startup warning: {msg}");
                            state.error_code = Some(code);
                            state.error = Some(msg);
                        }
                    },
                    Err(err) => {
                        state.error_code = Some(err.code.to_string());
                        state.error = Some(err.message);
                    }
                }
            }

            let mut msg = MSG::default();
            'msg_loop: while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
                if msg.message == WM_HOTKEY && Some(msg.wParam.0 as i32) == state.registered_id {
                    dispatch_hotkey_toggle(&app);
                    continue;
                }
                if msg.message == WM_APP_HOTKEY_CMD {
                    while let Ok(cmd) = cmd_rx.try_recv() {
                        match cmd {
                            WorkerCommand::GetStatus(reply) => {
                                let _ = reply.send(state.to_status());
                            }
                            WorkerCommand::SetConfig {
                                enabled,
                                accelerator,
                                reply,
                            } => {
                                let res = apply_config_change(
                                    &mut state,
                                    enabled,
                                    accelerator,
                                    |id, parsed| register_hotkey_win32(hwnd, id, parsed),
                                    |id| {
                                        let _ = unsafe { UnregisterHotKey(Some(hwnd), id) };
                                    },
                                    |config| save_config_to(&osmat_local_data_dir(), config),
                                );
                                let _ = reply.send(res);
                            }
                            WorkerCommand::Shutdown => {
                                break 'msg_loop;
                            }
                        }
                    }
                    continue;
                }
                unsafe {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }

            if let Some(id) = state.registered_id {
                let _ = unsafe { UnregisterHotKey(Some(hwnd), id) };
            }
            let _ = unsafe { DestroyWindow(hwnd) };
            let _ = unsafe { UnregisterClassW(PCWSTR(class_wide.as_ptr()), Some(hinstance)) };
            unsafe { PostQuitMessage(0) };
        });

    let Ok(join_handle) = join_handle else {
        return;
    };
    if let Ok(Some(hwnd_raw)) = ready_rx.recv_timeout(Duration::from_secs(2)) {
        *slot = Some(WorkerHandle {
            hwnd_raw,
            cmd_tx,
            join_handle: Some(join_handle),
        });
    }
}

pub(super) fn shutdown_global_hotkey() {
    let maybe_handle = {
        let mut slot = manager_slot().lock().unwrap_or_else(|e| e.into_inner());
        slot.take()
    };
    let Some(mut handle) = maybe_handle else {
        return;
    };
    let _ = post_command(&handle, WorkerCommand::Shutdown);
    if let Some(join_handle) = handle.join_handle.take() {
        let _ = join_handle.join();
    }
}

pub(super) fn get_global_hotkey_status() -> GlobalHotkeyStatus {
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    let sent = {
        let slot = manager_slot().lock().unwrap_or_else(|e| e.into_inner());
        slot.as_ref()
            .map(|handle| post_command(handle, WorkerCommand::GetStatus(reply_tx)))
            .unwrap_or(false)
    };
    if sent {
        if let Ok(status) = reply_rx.recv_timeout(WORKER_REPLY_TIMEOUT) {
            return status;
        }
    }
    let cfg = load_config_from(&osmat_local_data_dir());
    GlobalHotkeyStatus {
        enabled: cfg.enabled,
        accelerator: cfg.accelerator,
        registered: false,
        error_code: None,
        error: None,
    }
}

pub(super) fn set_global_hotkey(enabled: bool, accelerator: String) -> GlobalHotkeyUpdateResult {
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    let sent = {
        let slot = manager_slot().lock().unwrap_or_else(|e| e.into_inner());
        slot.as_ref()
            .map(|handle| {
                post_command(
                    handle,
                    WorkerCommand::SetConfig {
                        enabled,
                        accelerator: accelerator.clone(),
                        reply: reply_tx,
                    },
                )
            })
            .unwrap_or(false)
    };
    if sent {
        if let Ok(result) = reply_rx.recv_timeout(WORKER_REPLY_TIMEOUT) {
            return result;
        }
    }
    let cfg = load_config_from(&osmat_local_data_dir());
    GlobalHotkeyUpdateResult {
        ok: false,
        enabled: cfg.enabled,
        accelerator: cfg.accelerator,
        registered: false,
        error_code: Some("worker_unavailable".to_string()),
        error: Some("Global hotkey service is not active".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active() -> ActiveState {
        ActiveState {
            config: GlobalHotkeyConfig::default(),
            registered_id: Some(HOTKEY_ID),
            error_code: None,
            error: None,
        }
    }

    #[test]
    fn failed_save_keeps_previous_registration_on_replace_and_disable() {
        for enabled in [true, false] {
            let mut state = active();
            let mut released = None;
            let result = apply_config_change(
                &mut state,
                enabled,
                "Ctrl+K".into(),
                |id, _| {
                    assert!(enabled);
                    assert_ne!(id, HOTKEY_ID);
                    Ok(())
                },
                |id| released = Some(id),
                |_| Err("read only".into()),
            );
            assert_eq!(result.error_code.as_deref(), Some("persistence_failed"));
            assert_eq!(released, enabled.then_some(HOTKEY_ID + 1));
            assert_eq!(state.registered_id, Some(HOTKEY_ID));
            assert_eq!(state.config, GlobalHotkeyConfig::default());
        }
    }

    #[test]
    fn conflict_keeps_old_shortcut_and_success_releases_it_after_save() {
        let mut state = active();
        let conflict = apply_config_change(
            &mut state,
            true,
            "Ctrl+K".into(),
            |_, _| Err(("hotkey_conflict".into(), "in use".into())),
            |_| panic!("released the old binding"),
            |_| panic!("saved an unavailable binding"),
        );
        assert!(!conflict.ok && conflict.registered);
        let saved = std::cell::Cell::new(false);
        let result = apply_config_change(
            &mut state,
            true,
            "Ctrl+K".into(),
            |_, _| Ok(()),
            |id| {
                assert!(saved.get());
                assert_eq!(id, HOTKEY_ID);
            },
            |_| {
                saved.set(true);
                Ok(())
            },
        );
        assert!(result.ok && result.registered);
        assert_eq!(state.registered_id, Some(HOTKEY_ID + 1));
        assert_eq!(result.accelerator, "Ctrl+K");
    }
}
