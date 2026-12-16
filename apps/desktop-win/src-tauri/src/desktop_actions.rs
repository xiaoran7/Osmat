use std::{fs, sync::OnceLock};
use tauri::{AppHandle, Url, WebviewWindow};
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

pub fn notify(
    app: &AppHandle,
    title: &str,
    body: &str,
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
    let handle = app.clone();
    toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
        move |_, _| {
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
    unsafe {
        if choose {
            let info = OPENASINFO {
                pcszFile: PCWSTR(link.as_ptr()),
                pcszClass: PCWSTR::null(),
                oaifInFlags: OAIF_EXEC | OAIF_FILE_IS_URI | OAIF_HIDE_REGISTRATION,
            };
            SHOpenWithDialog(owner, &info).is_ok()
        } else {
            ShellExecuteW(owner, w!("open"), &link, None, None, SW_SHOWNORMAL).0 as isize > 32
        }
    }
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
}
