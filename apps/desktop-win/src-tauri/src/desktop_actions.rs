use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Url, WebviewWindow};
use windows::{
    core::{w, HSTRING, PCWSTR},
    Data::Xml::Dom::XmlDocument,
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
    crate::toast_activation::register_toast_activator_registry(&app.config().identifier)?;
    let _ = REGISTERED.set(());
    Ok(())
}

fn toast_xml(title: &str, body: &str, target: Option<&DesktopNotificationTarget>) -> String {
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
    format!(
        r#"<toast{launch_attr}><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual></toast>"#,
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
fn launch_at_login_exe_matches(entry_exe: &Path, expected_exe: &Path) -> bool {
    if !entry_exe.is_file() {
        return false;
    }
    let lhs = fs::canonicalize(entry_exe).unwrap_or_else(|_| entry_exe.to_path_buf());
    let rhs = fs::canonicalize(expected_exe).unwrap_or_else(|_| expected_exe.to_path_buf());
    normalize_exe_path_for_compare(&lhs) == normalize_exe_path_for_compare(&rhs)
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
pub fn get_launch_at_login() -> bool {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, KEY_READ, REG_VALUE_TYPE,
    };
    let Ok(current_exe) = env::current_exe() else {
        return false;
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
        return false;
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
        return false;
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
        return false;
    }
    buf.truncate(size as usize);
    is_valid_launch_at_login_entry(val_type == REG_SZ, &buf, &current_exe)
}

#[cfg(not(windows))]
pub fn get_launch_at_login() -> bool {
    false
}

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
        let target = DesktopNotificationTarget {
            session_id: Some("ah:r1::s1".into()),
            runner_id: Some("r1".into()),
            hub_session_id: None,
            question_id: Some("q&1".into()),
        };
        let content = toast_xml("A & B", "</text>\0\n<actions/>", Some(&target));
        assert!(content.contains("A &amp; B"));
        assert!(content.contains("&lt;/text&gt;  &lt;actions/&gt;"));
        assert!(content.contains(r#"<toast launch=""#));
        assert!(content.contains("&quot;sessionId&quot;:&quot;ah:r1::s1&quot;"));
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

    fn encode_utf16_le_nul(s: &str) -> Vec<u8> {
        s.encode_utf16()
            .chain(std::iter::once(0))
            .flat_map(u16::to_le_bytes)
            .collect()
    }

    fn is_valid_cmd(is_reg_sz: bool, cmd: &str, expected_exe: &Path) -> bool {
        is_valid_launch_at_login_entry(is_reg_sz, &encode_utf16_le_nul(cmd), expected_exe)
    }

    #[test]
    fn launch_at_login_command_parsing_and_file_existence_check() {
        let dir = env::temp_dir().join(format!("osmat-autostart-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        let existing_exe = dir.join("osmat desktop.exe");
        fs::write(&existing_exe, b"MZ").expect("write dummy exe");
        let missing_exe = dir.join("removed.exe");

        let valid_cmd = format_launch_at_login_command(&existing_exe);
        assert_eq!(
            parse_launch_at_login_exe(&valid_cmd),
            Some(existing_exe.clone())
        );
        assert!(is_valid_cmd(true, &valid_cmd, &existing_exe));
        // Non-REG_SZ type must be rejected even when the binary exists and matches.
        assert!(!is_valid_cmd(false, &valid_cmd, &existing_exe));

        // Relocated or deleted portable binary must report disabled.
        let missing_cmd = format_launch_at_login_command(&missing_exe);
        assert_eq!(
            parse_launch_at_login_exe(&missing_cmd),
            Some(missing_exe.clone())
        );
        assert!(!is_valid_cmd(true, &missing_cmd, &missing_exe));
        assert!(!is_valid_cmd(true, &missing_cmd, &existing_exe));

        // Malformed commands and invalid UTF-16 byte lengths must be rejected.
        for bad in [
            "",
            "\"\" --headless-tray",
            "C:\\Osmat\\osmat-desktop.exe --headless-tray",
            "\"C:\\Osmat\\osmat-desktop.exe\"",
            "\"C:\\Osmat\\osmat-desktop.exe\" --other",
        ] {
            assert_eq!(
                parse_launch_at_login_exe(bad),
                None,
                "should reject {bad:?}"
            );
        }
        assert!(!is_valid_launch_at_login_entry(
            true,
            &[0u8; 3],
            &existing_exe
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn launch_at_login_rejects_stale_binary_and_matches_windows_path_variants() {
        let dir = env::temp_dir().join(format!("osmat-autostart-stale-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let old_dir = dir.join("v1");
        let new_dir = dir.join("v2");
        fs::create_dir_all(&old_dir).expect("create old dir");
        fs::create_dir_all(&new_dir).expect("create new dir");
        let old_exe = old_dir.join("osmat-desktop.exe");
        let new_exe = new_dir.join("osmat-desktop.exe");
        fs::write(&old_exe, b"MZ").expect("write old exe");
        fs::write(&new_exe, b"MZ").expect("write new exe");

        // Stale binary left on disk after a portable upgrade must report disabled.
        let old_cmd = format_launch_at_login_command(&old_exe);
        assert!(!is_valid_cmd(true, &old_cmd, &new_exe));

        // Matching current executable must report enabled.
        let new_cmd = format_launch_at_login_command(&new_exe);
        assert!(is_valid_cmd(true, &new_cmd, &new_exe));

        #[cfg(windows)]
        {
            let canon_new = fs::canonicalize(&new_exe).expect("canonicalize new exe");
            let canon_str = canon_new.to_string_lossy();
            let plain_str = canon_str.strip_prefix(r"\\?\").unwrap_or(&canon_str);
            let plain_new = PathBuf::from(plain_str);

            // Case-variant paths must match on Windows.
            let upper_cmd = format_launch_at_login_command(Path::new(&plain_str.to_uppercase()));
            assert!(is_valid_cmd(true, &upper_cmd, &plain_new));

            // \\?\ extended-length prefix variants must match plain drive paths in both directions.
            let verbatim_cmd = format_launch_at_login_command(&canon_new);
            let plain_cmd = format_launch_at_login_command(&plain_new);
            assert!(is_valid_cmd(true, &verbatim_cmd, &plain_new));
            assert!(is_valid_cmd(true, &plain_cmd, &canon_new));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_exe_path_strips_verbatim_prefixes_and_normalizes_slashes() {
        let plain =
            normalize_exe_path_for_compare(Path::new(r"C:\Program Files\Osmat\osmat-desktop.exe"));
        let verbatim = normalize_exe_path_for_compare(Path::new(
            r"\\?\C:\Program Files\Osmat\osmat-desktop.exe",
        ));
        let forward_slash =
            normalize_exe_path_for_compare(Path::new("C:/Program Files/Osmat/osmat-desktop.exe"));
        assert_eq!(verbatim, plain);
        assert_eq!(forward_slash, plain);

        let unc = normalize_exe_path_for_compare(Path::new(
            r"\\fileserver\share\Osmat\osmat-desktop.exe",
        ));
        let verbatim_unc = normalize_exe_path_for_compare(Path::new(
            r"\\?\UNC\fileserver\share\Osmat\osmat-desktop.exe",
        ));
        let lower_verbatim_unc = normalize_exe_path_for_compare(Path::new(
            r"\\?\unc\fileserver\share\Osmat\osmat-desktop.exe",
        ));
        assert_eq!(verbatim_unc, unc);
        assert_eq!(lower_verbatim_unc, unc);

        #[cfg(windows)]
        {
            let lower_plain = normalize_exe_path_for_compare(Path::new(
                r"c:\program files\osmat\osmat-desktop.exe",
            ));
            assert_eq!(lower_plain, plain);
        }
    }

    #[test]
    fn disable_launch_at_login_maps_success_and_not_found_to_ok_and_propagates_real_errors() {
        assert_eq!(
            map_disable_registry_error(WIN32_ERROR_SUCCESS, "RegDeleteValueW"),
            Ok(false)
        );
        assert_eq!(
            map_disable_registry_error(WIN32_ERROR_FILE_NOT_FOUND, "RegDeleteValueW"),
            Ok(false)
        );
        let access_denied = map_disable_registry_error(5, "RegDeleteValueW");
        assert!(access_denied.is_err());
        assert!(access_denied.unwrap_err().contains("5"));
    }
}
