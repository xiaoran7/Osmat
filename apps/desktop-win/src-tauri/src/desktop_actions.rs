use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Url, WebviewWindow};
use windows::{
    core::{w, IInspectable, HSTRING, PCWSTR},
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    Win32::{
        System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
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
    let _ = REGISTERED.set(());
    Ok(())
}

fn toast_xml(title: &str, body: &str) -> String {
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
    format!(
        r#"<toast><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual></toast>"#,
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
            runner_id: clean(self.runner_id),
            hub_session_id: clean(self.hub_session_id),
            question_id: clean(self.question_id),
        };
        if normalized.session_id.is_none()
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

fn desktop_notification_click_script(target: &DesktopNotificationTarget) -> Option<String> {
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
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(toast_xml(title, body)))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    let normalized_target = target.and_then(DesktopNotificationTarget::normalize);
    let handle = app.clone();
    toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
        move |_, _| {
            if let Some(ref deep_link) = normalized_target {
                store_pending_notification_target(deep_link.clone());
                if let Some(win) = handle.get_webview_window("main") {
                    if let Some(script) = desktop_notification_click_script(deep_link) {
                        let _ = win.eval(&script);
                    }
                }
            }
            crate::tray_and_selftest::wake_workbench_and_hub(handle.clone());
            Ok(())
        },
    ))?;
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

#[tauri::command]
pub fn osmat_open_external(window: WebviewWindow, url: String, choose: bool) -> bool {
    let Some(parsed) = external_url(&url) else {
        return false;
    };
    let link = HSTRING::from(parsed.as_str());
    let owner = window
        .hwnd()
        .ok()
        .map(|handle| windows::Win32::Foundation::HWND(handle.0));
    shell_open(owner, &link, choose, true).is_ok()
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

pub(crate) fn prune_recent_bmp_captures(captures_dir: &Path, keep_path: Option<&Path>, max_files: usize) {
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

pub fn format_launch_at_login_command(exe_path: &Path) -> String {
    format!("\"{}\" --headless-tray", exe_path.display())
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
pub fn get_launch_at_login() -> bool {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, KEY_READ, REG_VALUE_TYPE,
    };
    let subkey = to_wide_null(RUN_REG_SUBKEY);
    let value_name = to_wide_null(RUN_REG_VALUE_NAME);
    let mut hkey = HKEY::default();
    let open_res = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), Some(0), KEY_READ, &mut hkey)
    };
    if open_res.is_err() {
        return false;
    }
    let mut val_type = REG_VALUE_TYPE(0);
    let mut size: u32 = 0;
    let query_res = unsafe {
        RegQueryValueExW(hkey, PCWSTR(value_name.as_ptr()), None, Some(&mut val_type), None, Some(&mut size))
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    query_res.is_ok() && size >= 4
}

#[cfg(not(windows))]
pub fn get_launch_at_login() -> bool {
    false
}

#[cfg(windows)]
pub fn set_launch_at_login(enabled: bool) -> Result<bool, String> {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, KEY_SET_VALUE,
    };
    let subkey = to_wide_null(RUN_REG_SUBKEY);
    let value_name = to_wide_null(RUN_REG_VALUE_NAME);
    let mut hkey = HKEY::default();
    let open_res = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), Some(0), KEY_SET_VALUE, &mut hkey)
    };
    if open_res.is_err() {
        return Err(format!("Failed to open HKCU Run key: {open_res:?}"));
    }
    let result = if enabled {
        let exe = env::current_exe().map_err(|e| format!("Failed to resolve current_exe: {e}"))?;
        let cmd_str = format_launch_at_login_command(&exe);
        let wide = to_wide_null(&cmd_str);
        let bytes = unsafe {
            std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * std::mem::size_of::<u16>())
        };
        let res = unsafe { RegSetValueExW(hkey, PCWSTR(value_name.as_ptr()), Some(0), REG_SZ, Some(bytes)) };
        if res.is_ok() { Ok(true) } else { Err(format!("RegSetValueExW failed: {res:?}")) }
    } else {
        let _ = unsafe { RegDeleteValueW(hkey, PCWSTR(value_name.as_ptr())) };
        Ok(false)
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    result
}

#[cfg(not(windows))]
pub fn set_launch_at_login(_enabled: bool) -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_only_allow_web_and_mail() {
        for value in [
            "file:///C:/test",
            "javascript:alert(1)",
            "ms-settings:",
            "https://a\nb",
        ] {
            assert!(external_url(value).is_none());
        }
        assert!(external_url("mailto:example@example.org").is_some());
        assert!(external_url("https://example.org/a?x=1&y=2").is_some());
    }

    #[test]
    fn toast_treats_message_as_text() {
        let content = toast_xml("A & B", "</text>\0\n<actions/>");
        assert!(content.contains("A &amp; B"));
        assert!(content.contains("&lt;/text&gt;  &lt;actions/&gt;"));
        let xml = XmlDocument::new().unwrap();
        xml.LoadXml(&HSTRING::from(content)).unwrap();
        ToastNotification::CreateToastNotification(&xml).unwrap();
    }

    #[test]
    fn prune_recent_bmp_captures_retains_at_most_16_bmp_files_and_preserves_pinned() {
        let dir = env::temp_dir().join(format!("osmat-captures-prune-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp captures dir");

        for idx in 0..22 {
            let file_path = dir.join(format!("window-{idx}.bmp"));
            fs::write(&file_path, b"BM").expect("write dummy bmp");
        }
        let non_bmp = dir.join("note.txt");
        fs::write(&non_bmp, b"keep").expect("write non-bmp");

        let pinned = dir.join("window-0.bmp");
        prune_recent_bmp_captures(&dir, Some(&pinned), MAX_RECENT_BMP_CAPTURES);

        let remaining_bmps: Vec<PathBuf> = fs::read_dir(&dir)
            .expect("read_dir")
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("bmp"))
            .collect();
        assert_eq!(remaining_bmps.len(), MAX_RECENT_BMP_CAPTURES);
        assert!(pinned.is_file(), "Pinned newest capture must be preserved");
        assert!(non_bmp.is_file(), "Non-bmp file must not be deleted");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn notification_target_normalizes_and_roundtrips_pending_slot() {
        let _ = take_pending_notification_target();
        assert!(DesktopNotificationTarget {
            session_id: Some("   ".into()),
            runner_id: None,
            hub_session_id: Some("".into()),
            question_id: None,
        }
        .normalize()
        .is_none());

        store_pending_notification_target(DesktopNotificationTarget {
            session_id: Some(" ah:r1::s1 ".into()),
            runner_id: Some(" r1 ".into()),
            hub_session_id: Some(" s1 ".into()),
            question_id: Some(" q-42 ".into()),
        });
        let taken = take_pending_notification_target().expect("pending target");
        assert_eq!(taken.session_id.as_deref(), Some("ah:r1::s1"));
        assert_eq!(taken.runner_id.as_deref(), Some("r1"));
        assert_eq!(taken.hub_session_id.as_deref(), Some("s1"));
        assert_eq!(taken.question_id.as_deref(), Some("q-42"));
        assert!(take_pending_notification_target().is_none());
    }

    #[test]
    fn desktop_notification_click_script_serializes_camel_case_payload() {
        let target = DesktopNotificationTarget {
            session_id: None,
            runner_id: Some("r1".into()),
            hub_session_id: Some("s1".into()),
            question_id: Some("q1".into()),
        };
        let script = desktop_notification_click_script(&target).expect("script");
        assert!(script.contains("osmat-desktop-notification-click"));
        assert!(script.contains("\"runnerId\":\"r1\""));
        assert!(script.contains("\"hubSessionId\":\"s1\""));
        assert!(script.contains("\"questionId\":\"q1\""));
        assert!(!script.contains("sessionId"));
    }
}
