use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Url, WebviewWindow};
use windows::{
    core::{w, HRESULT, HSTRING, PCWSTR},
    Data::Xml::Dom::XmlDocument,
    Win32::{
        Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK},
        System::{
            Com::{
                CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            },
            Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
        },
        UI::{
            Shell::{
                SHOpenWithDialog, ShellExecuteW, OAIF_EXEC, OAIF_FILE_IS_URI,
                OAIF_HIDE_REGISTRATION, OPENASINFO,
            },
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    },
    UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
};

fn register_notifications(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    if REGISTERED.get().is_some() {
        return Ok(());
    }
    let folder = crate::host_runtime::osmat_local_data_dir();
    fs::create_dir_all(&folder)?;
    let icon = folder.join("notification.png");
    fs::write(&icon, include_bytes!("../icons/128x128.png"))?;
    let name = app.package_info().name.as_str();
    let key = HSTRING::from(format!(
        r"Software\Classes\AppUserModelId\{}",
        app.config().identifier
    ));
    for (field, value) in [
        (
            w!("DisplayName"),
            app.config().product_name.as_deref().unwrap_or(name),
        ),
        (
            w!("IconUri"),
            icon.to_str().ok_or("invalid notification icon path")?,
        ),
    ] {
        let encoded = HSTRING::from(value);
        unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                &key,
                field,
                REG_SZ.0,
                Some(encoded.as_ptr().cast()),
                ((encoded.len() + 1) * 2) as u32,
            )
            .ok()?;
        }
    }
    crate::toast_activation::register_toast_activator_registry(&app.config().identifier)?;
    let _ = REGISTERED.set(());
    Ok(())
}

fn toast_xml(
    title: &str,
    body: &str,
    target: Option<&DesktopNotificationTarget>,
    silent: bool,
) -> String {
    let escape = |value: &str, limit| {
        value
            .trim()
            .chars()
            .take(limit)
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect::<String>()
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let launch_attr = target
        .and_then(crate::toast_activation::encode_launch_payload)
        .map(|payload| {
            format!(
                r#" launch="{}""#,
                crate::toast_activation::escape_xml_attr(&payload)
            )
        })
        .unwrap_or_default();
    let audio_tag = if silent {
        r#"<audio silent="true"/>"#
    } else {
        ""
    };
    format!(
        r#"<toast{launch_attr}><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual>{audio_tag}</toast>"#,
        escape(title, 80),
        escape(body, 220)
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotificationTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question_id: Option<String>,
}

impl DesktopNotificationTarget {
    pub fn normalize(self) -> Option<Self> {
        let clean = |value: Option<String>| {
            value.and_then(|raw| {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            })
        };
        let normalized = Self {
            session_id: clean(self.session_id),
            approval_id: clean(self.approval_id),
            runner_id: clean(self.runner_id),
            hub_session_id: clean(self.hub_session_id),
            question_id: clean(self.question_id),
        };
        if normalized.session_id.is_none()
            && normalized.approval_id.is_none()
            && normalized.runner_id.is_none()
            && normalized.hub_session_id.is_none()
            && normalized.question_id.is_none()
        {
            None
        } else {
            Some(normalized)
        }
    }
}

fn pending_notification_target_slot() -> &'static Mutex<Option<DesktopNotificationTarget>> {
    static SLOT: OnceLock<Mutex<Option<DesktopNotificationTarget>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

pub(crate) fn store_pending_notification_target(target: DesktopNotificationTarget) {
    if let Some(clean) = target.normalize() {
        let mut slot = pending_notification_target_slot()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *slot = Some(clean);
    }
}

pub fn take_pending_notification_target() -> Option<DesktopNotificationTarget> {
    let mut slot = pending_notification_target_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    slot.take()
}

pub(crate) fn desktop_notification_click_script(
    target: &DesktopNotificationTarget,
) -> Option<String> {
    let detail = serde_json::to_string(target).ok()?;
    Some(format!(
        "window.dispatchEvent(new CustomEvent('osmat-desktop-notification-click',{{detail:{detail}}}))"
    ))
}

pub fn notify(
    app: &AppHandle,
    title: &str,
    body: &str,
    target: Option<DesktopNotificationTarget>,
    silent: bool,
) -> Result<bool, Box<dyn std::error::Error>> {
    if title.trim().is_empty() && body.trim().is_empty() {
        return Ok(false);
    }
    register_notifications(app)?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
        &app.config().identifier,
    ))?;
    if notifier.Setting()? != NotificationSetting::Enabled {
        return Ok(false);
    }
    let normalized_target = target.and_then(DesktopNotificationTarget::normalize);
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(toast_xml(
        title,
        body,
        normalized_target.as_ref(),
        silent,
    )))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    notifier.Show(&toast)?;
    Ok(true)
}

fn external_url(raw: &str) -> Option<Url> {
    if raw.chars().any(char::is_control) {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    match parsed.scheme() {
        "http" | "https" if parsed.host_str().is_some() => Some(parsed),
        "mailto" if !parsed.path().is_empty() => Some(parsed),
        _ => None,
    }
}

fn sta_com_should_uninit(hr: HRESULT) -> Option<bool> {
    if hr == S_OK || hr == S_FALSE {
        Some(true)
    } else if hr == RPC_E_CHANGED_MODE {
        Some(false)
    } else {
        None
    }
}

pub(crate) struct StaComGuard {
    should_uninit: bool,
}

impl StaComGuard {
    pub(crate) fn enter() -> Option<Self> {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        sta_com_should_uninit(hr).map(|should_uninit| Self { should_uninit })
    }
}

impl Drop for StaComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe { CoUninitialize() };
        }
    }
}

async fn run_external_blocking<F>(task: F) -> bool
where
    F: FnOnce() -> bool + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .unwrap_or(false)
}

async fn run_external_on_channel<E, F>(dispatch: F) -> bool
where
    F: FnOnce(tauri::async_runtime::Sender<bool>) -> Result<(), E>,
{
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    if dispatch(tx).is_err() {
        return false;
    }
    rx.recv().await.unwrap_or(false)
}

async fn dispatch_external_open<E, B, M>(
    url: &str,
    choose: bool,
    run_blocking: B,
    run_choose: M,
) -> bool
where
    B: FnOnce(String) -> bool + Send + 'static,
    M: FnOnce(String, tauri::async_runtime::Sender<bool>) -> Result<(), E>,
{
    let Some(parsed) = external_url(url) else {
        return false;
    };
    let target = parsed.as_str().to_string();
    if choose {
        run_external_on_channel(|tx| run_choose(target, tx)).await
    } else {
        run_external_blocking(move || run_blocking(target)).await
    }
}

#[tauri::command]
pub async fn osmat_open_external(window: WebviewWindow, url: String, choose: bool) -> bool {
    dispatch_external_open(
        &url,
        choose,
        |target| {
            let Some(_com_guard) = StaComGuard::enter() else {
                return false;
            };
            let link = HSTRING::from(&target);
            shell_open(None, &link, false, true).is_ok()
        },
        |target, tx| {
            let win = window.clone();
            window.run_on_main_thread(move || {
                let link = HSTRING::from(&target);
                let owner = win
                    .hwnd()
                    .ok()
                    .map(|handle| windows::Win32::Foundation::HWND(handle.0));
                let _ = tx.try_send(shell_open(owner, &link, true, true).is_ok());
            })
        },
    )
    .await
}

pub(crate) fn shell_open(
    owner: Option<windows::Win32::Foundation::HWND>,
    target: &HSTRING,
    choose: bool,
    is_uri: bool,
) -> windows::core::Result<()> {
    if choose {
        let mut flags = OAIF_EXEC | OAIF_HIDE_REGISTRATION;
        if is_uri {
            flags |= OAIF_FILE_IS_URI;
        }
        let info = OPENASINFO {
            pcszFile: PCWSTR(target.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: flags,
        };
        return unsafe { SHOpenWithDialog(owner, &info) };
    }
    let result = unsafe { ShellExecuteW(owner, w!("open"), target, None, None, SW_SHOWNORMAL) };
    if result.0 as isize <= 32 {
        return Err(windows::Win32::Foundation::E_FAIL.into());
    }
    Ok(())
}

pub(crate) const MAX_RECENT_BMP_CAPTURES: usize = 16;
const RUN_REG_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_REG_VALUE_NAME: &str = "OsmatDesktop";

pub(crate) fn prune_recent_bmp_captures(
    captures_dir: &Path,
    keep_path: Option<&Path>,
    max_files: usize,
) {
    let Ok(entries) = fs::read_dir(captures_dir) else {
        return;
    };
    let mut bmp_files: Vec<(PathBuf, SystemTime, bool)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_bmp = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("bmp"))
            .unwrap_or(false);
        if !is_bmp {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
        let pinned = keep_path.map(|kp| kp == path.as_path()).unwrap_or(false);
        bmp_files.push((path, mtime, pinned));
    }
    if bmp_files.len() <= max_files {
        return;
    }
    bmp_files.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.1.cmp(&a.1)));
    for (stale_path, _, _) in bmp_files.into_iter().skip(max_files) {
        let _ = fs::remove_file(stale_path);
    }
}

#[cfg(any(windows, test))]
const WIN32_ERROR_SUCCESS: u32 = 0;
#[cfg(any(windows, test))]
const WIN32_ERROR_FILE_NOT_FOUND: u32 = 2;

pub fn format_launch_at_login_command(exe_path: &Path) -> String {
    format!("\"{}\" --headless-tray", exe_path.display())
}

#[cfg(any(windows, test))]
fn decode_reg_sz_utf16(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 2 || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|chunk| u16::from_le_bytes(*chunk))
        .collect();
    if let Some(nul_pos) = units.iter().position(|&unit| unit == 0) {
        units.truncate(nul_pos);
    }
    String::from_utf16(&units).ok()
}

#[cfg(any(windows, test))]
fn parse_launch_at_login_exe(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    let rest = trimmed.strip_prefix('"')?;
    let end_quote = rest.find('"')?;
    let exe_str = &rest[..end_quote];
    if exe_str.is_empty() {
        return None;
    }
    if rest[end_quote + 1..].trim() != "--headless-tray" {
        return None;
    }
    Some(PathBuf::from(exe_str))
}

#[cfg(any(windows, test))]
fn normalize_exe_path_for_compare(path: &Path) -> String {
    let replaced = path.to_string_lossy().replace('/', "\\");
    let stripped = if let Some(rest) = replaced.strip_prefix(r"\\?\") {
        if rest
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"))
        {
            format!(r"\\{}", &rest[4..])
        } else {
            rest.to_string()
        }
    } else {
        replaced
    };
    #[cfg(windows)]
    {
        stripped.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped
    }
}

#[cfg(any(windows, test))]
const LAUNCH_AT_LOGIN_EXE_NAME: &str = "osmat-desktop.exe";

#[cfg(any(windows, test))]
fn launch_at_login_exe_paths_equal(entry_exe: &Path, expected_exe: &Path) -> bool {
    let lhs = fs::canonicalize(entry_exe).unwrap_or_else(|_| entry_exe.to_path_buf());
    let rhs = fs::canonicalize(expected_exe).unwrap_or_else(|_| expected_exe.to_path_buf());
    normalize_exe_path_for_compare(&lhs) == normalize_exe_path_for_compare(&rhs)
}

#[cfg(any(windows, test))]
fn launch_at_login_exe_matches(entry_exe: &Path, expected_exe: &Path) -> bool {
    entry_exe.is_file() && launch_at_login_exe_paths_equal(entry_exe, expected_exe)
}

#[cfg(any(windows, test))]
fn exe_file_name_is_osmat_desktop(path: &Path) -> bool {
    path.to_string_lossy()
        .rsplit(['\\', '/'])
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case(LAUNCH_AT_LOGIN_EXE_NAME))
}

#[cfg(any(windows, test))]
fn is_rust_target_build_exe(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let segments: Vec<&str> = raw.split(['\\', '/']).filter(|s| !s.is_empty()).collect();
    if segments.len() < 3 {
        return false;
    }
    let dir_segments = &segments[..segments.len() - 1];
    dir_segments.windows(2).any(|pair| {
        pair[0].eq_ignore_ascii_case("target")
            && (pair[1].eq_ignore_ascii_case("debug") || pair[1].eq_ignore_ascii_case("release"))
    }) || dir_segments.windows(3).any(|triple| {
        triple[0].eq_ignore_ascii_case("target")
            && (triple[2].eq_ignore_ascii_case("debug")
                || triple[2].eq_ignore_ascii_case("release"))
    })
}

#[cfg(any(windows, test))]
fn is_valid_launch_at_login_entry(is_reg_sz: bool, raw_utf16: &[u8], expected_exe: &Path) -> bool {
    if !is_reg_sz {
        return false;
    }
    let Some(command) = decode_reg_sz_utf16(raw_utf16) else {
        return false;
    };
    let Some(exe_path) = parse_launch_at_login_exe(&command) else {
        return false;
    };
    launch_at_login_exe_matches(&exe_path, expected_exe)
}

#[cfg(any(windows, test))]
fn should_reconcile_launch_at_login_entry(
    is_reg_sz: bool,
    raw_utf16: &[u8],
    current_exe: &Path,
) -> bool {
    if !is_reg_sz || is_rust_target_build_exe(current_exe) {
        return false;
    }
    let Some(command) = decode_reg_sz_utf16(raw_utf16) else {
        return false;
    };
    let Some(exe_path) = parse_launch_at_login_exe(&command) else {
        return false;
    };
    if !exe_file_name_is_osmat_desktop(&exe_path) {
        return false;
    }
    !launch_at_login_exe_paths_equal(&exe_path, current_exe)
}

#[cfg(any(windows, test))]
fn map_disable_registry_error(code: u32, op: &str) -> Result<bool, String> {
    if code == WIN32_ERROR_SUCCESS || code == WIN32_ERROR_FILE_NOT_FOUND {
        Ok(false)
    } else {
        Err(format!("{op} failed with Win32 error {code}"))
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn read_launch_at_login_raw_entry() -> Option<(bool, Vec<u8>)> {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, KEY_READ, REG_VALUE_TYPE,
    };
    let subkey = to_wide_null(RUN_REG_SUBKEY);
    let value_name = to_wide_null(RUN_REG_VALUE_NAME);
    let mut hkey = HKEY::default();
    let open_res = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
    };
    if open_res.is_err() {
        return None;
    }
    let mut val_type = REG_VALUE_TYPE(0);
    let mut size: u32 = 0;
    let size_res = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR(value_name.as_ptr()),
            None,
            Some(&mut val_type),
            None,
            Some(&mut size),
        )
    };
    if size_res.is_err() || val_type != REG_SZ || size < 2 {
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        return None;
    }
    let mut buf = vec![0u8; size as usize];
    let query_res = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR(value_name.as_ptr()),
            None,
            Some(&mut val_type),
            Some(buf.as_mut_ptr()),
            Some(&mut size),
        )
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    if query_res.is_err() {
        return None;
    }
    buf.truncate(size as usize);
    Some((val_type == REG_SZ, buf))
}

#[cfg(windows)]
pub fn get_launch_at_login() -> bool {
    let Ok(current_exe) = env::current_exe() else {
        return false;
    };
    let Some((is_reg_sz, raw_utf16)) = read_launch_at_login_raw_entry() else {
        return false;
    };
    is_valid_launch_at_login_entry(is_reg_sz, &raw_utf16, &current_exe)
}

#[cfg(not(windows))]
pub fn get_launch_at_login() -> bool {
    false
}

#[cfg(windows)]
pub fn reconcile_launch_at_login_on_startup() {
    let Ok(current_exe) = env::current_exe() else {
        return;
    };
    let Some((is_reg_sz, raw_utf16)) = read_launch_at_login_raw_entry() else {
        return;
    };
    if !should_reconcile_launch_at_login_entry(is_reg_sz, &raw_utf16, &current_exe) {
        return;
    }
    if let Err(err) = set_launch_at_login(true) {
        eprintln!("Osmat launch-at-login reconciliation failed: {err}");
    }
}

#[cfg(not(windows))]
pub fn reconcile_launch_at_login_on_startup() {}

#[cfg(windows)]
pub fn set_launch_at_login(enabled: bool) -> Result<bool, String> {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
        KEY_SET_VALUE, REG_OPTION_NON_VOLATILE,
    };
    let subkey = to_wide_null(RUN_REG_SUBKEY);
    let value_name = to_wide_null(RUN_REG_VALUE_NAME);
    let mut hkey = HKEY::default();
    if enabled {
        let exe = env::current_exe().map_err(|e| format!("Failed to resolve current_exe: {e}"))?;
        let open_res = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                Some(0),
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut hkey,
                None,
            )
        };
        if open_res.is_err() {
            return Err(format!(
                "Failed to open or create HKCU Run key: {open_res:?}"
            ));
        }
        let cmd_str = format_launch_at_login_command(&exe);
        let wide = to_wide_null(&cmd_str);
        let bytes = unsafe {
            std::slice::from_raw_parts(
                wide.as_ptr() as *const u8,
                wide.len() * std::mem::size_of::<u16>(),
            )
        };
        let res = unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(value_name.as_ptr()),
                Some(0),
                REG_SZ,
                Some(bytes),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if res.is_ok() {
            Ok(true)
        } else {
            Err(format!("RegSetValueExW failed: {res:?}"))
        }
    } else {
        let open_res = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                Some(0),
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if open_res.is_err() {
            return map_disable_registry_error(open_res.0, "RegOpenKeyExW");
        }
        let del_res = unsafe { RegDeleteValueW(hkey, PCWSTR(value_name.as_ptr())) };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        map_disable_registry_error(del_res.0, "RegDeleteValueW")
    }
}

#[cfg(not(windows))]
pub fn set_launch_at_login(_enabled: bool) -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
#[path = "desktop_actions_tests.rs"]
mod tests;
