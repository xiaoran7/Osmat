// Author: Tanner
// Osmat — Windows Toast COM CustomActivator, Launch Payload Codec & Cold-Start Coordination

use crate::desktop_actions::{
    desktop_notification_click_script, store_pending_notification_target, DesktopNotificationTarget,
};
use crate::tray_and_selftest::{
    open_or_focus_main_window_with_feedback, wake_workbench_and_hub_with_script,
};
use serde::Deserialize;
use std::env;
use std::ffi::c_void;
use std::path::Path;
use std::sync::mpsc;
use std::sync::{Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use windows::core::{implement, IUnknown, Interface, Ref, BOOL, GUID, HSTRING, PCWSTR};
use windows::Win32::Foundation::{CLASS_E_NOAGGREGATION, E_POINTER};
use windows::Win32::System::Com::{
    CoInitializeEx, CoRegisterClassObject, CoRevokeClassObject, CoUninitialize, IClassFactory,
    IClassFactory_Impl, CLSCTX_LOCAL_SERVER, COINIT_MULTITHREADED, REGCLS_MULTIPLEUSE,
};
use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
use windows::Win32::UI::Notifications::{
    INotificationActivationCallback, INotificationActivationCallback_Impl,
    NOTIFICATION_USER_INPUT_DATA,
};

/// Stable per-app CLSID registered under `HKCU\Software\Classes\AppUserModelId\dev.tanner.osmat.desktop`.
pub(crate) const TOAST_ACTIVATOR_CLSID_STR: &str = "{8B6E4A7D-3F2C-4C91-9A5E-7D4B8E2A6F19}";
pub(crate) const TOAST_ACTIVATOR_CLSID: GUID =
    GUID::from_u128(0x8b6e4a7d_3f2c_4c91_9a5e_7d4b8e2a6f19);
pub(crate) const TOAST_ACTIVATED_FLAG: &str = "--toast-activated";

pub(crate) const MAX_LAUNCH_PAYLOAD_BYTES: usize = 2048;
pub(crate) const MAX_TARGET_FIELD_CHARS: usize = 256;
pub(crate) const COLD_START_ACTIVATION_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawLaunchTarget {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    approval_id: Option<String>,
    #[serde(default)]
    runner_id: Option<String>,
    #[serde(default)]
    hub_session_id: Option<String>,
    #[serde(default)]
    question_id: Option<String>,
}

fn validate_target_field(raw: Option<&str>) -> Result<Option<String>, ()> {
    let Some(value) = raw else {
        return Ok(None);
    };
    if value.chars().any(char::is_control) {
        return Err(());
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_TARGET_FIELD_CHARS {
        return Err(());
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_notification_target(
    session_id: Option<&str>,
    approval_id: Option<&str>,
    runner_id: Option<&str>,
    hub_session_id: Option<&str>,
    question_id: Option<&str>,
) -> Option<DesktopNotificationTarget> {
    let candidate = DesktopNotificationTarget {
        session_id: validate_target_field(session_id).ok()?,
        approval_id: validate_target_field(approval_id).ok()?,
        runner_id: validate_target_field(runner_id).ok()?,
        hub_session_id: validate_target_field(hub_session_id).ok()?,
        question_id: validate_target_field(question_id).ok()?,
    };
    candidate.normalize()
}

pub(crate) fn encode_launch_payload(target: &DesktopNotificationTarget) -> Option<String> {
    let clean = validate_notification_target(
        target.session_id.as_deref(),
        target.approval_id.as_deref(),
        target.runner_id.as_deref(),
        target.hub_session_id.as_deref(),
        target.question_id.as_deref(),
    )?;
    let encoded = serde_json::to_string(&clean).ok()?;
    if encoded.len() > MAX_LAUNCH_PAYLOAD_BYTES {
        return None;
    }
    Some(encoded)
}

pub(crate) fn decode_launch_payload(raw: &str) -> Option<DesktopNotificationTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_LAUNCH_PAYLOAD_BYTES {
        return None;
    }
    let parsed: RawLaunchTarget = serde_json::from_str(trimmed).ok()?;
    validate_notification_target(
        parsed.session_id.as_deref(),
        parsed.approval_id.as_deref(),
        parsed.runner_id.as_deref(),
        parsed.hub_session_id.as_deref(),
        parsed.question_id.as_deref(),
    )
}

pub(crate) fn escape_xml_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

pub(crate) fn format_local_server_command(exe_path: &Path) -> String {
    format!("\"{}\" {TOAST_ACTIVATED_FLAG}", exe_path.display())
}

fn write_hkcu_reg_sz(
    subkey: &str,
    value_name: Option<&str>,
    value: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let subkey_wide = HSTRING::from(subkey);
    let value_name_wide = value_name.map(HSTRING::from);
    let value_wide = HSTRING::from(value);
    let name_ptr = match value_name_wide.as_ref() {
        Some(name) => PCWSTR(name.as_ptr()),
        None => PCWSTR::null(),
    };
    unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            &subkey_wide,
            name_ptr,
            REG_SZ.0,
            Some(value_wide.as_ptr().cast()),
            ((value_wide.len() + 1) * 2) as u32,
        )
        .ok()?;
    }
    Ok(())
}

/// Registers `CustomActivator` under `HKCU\Software\Classes\AppUserModelId\{aumid}` and
/// `LocalServer32` under `HKCU\Software\Classes\CLSID\{CLSID}\LocalServer32` pointing to
/// the current executable so Windows Action Center clicks wake or cold-start Osmat.
pub(crate) fn register_toast_activator_registry(
    aumid: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let exe_path = env::current_exe()?;
    let aumid_key = format!(r"Software\Classes\AppUserModelId\{aumid}");
    write_hkcu_reg_sz(
        &aumid_key,
        Some("CustomActivator"),
        TOAST_ACTIVATOR_CLSID_STR,
    )?;

    let local_server_key =
        format!(r"Software\Classes\CLSID\{TOAST_ACTIVATOR_CLSID_STR}\LocalServer32");
    let command = format_local_server_command(&exe_path);
    write_hkcu_reg_sz(&local_server_key, None, &command)?;
    Ok(())
}

#[derive(Default)]
struct ColdStartState {
    activated: bool,
    cancelled: bool,
}

struct ColdStartActivationSignal {
    state: Mutex<ColdStartState>,
    cv: Condvar,
}

impl ColdStartActivationSignal {
    fn new() -> Self {
        Self {
            state: Mutex::new(ColdStartState::default()),
            cv: Condvar::new(),
        }
    }

    fn mark_activated(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.activated = true;
        self.cv.notify_all();
    }

    fn cancel(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.cancelled = true;
        self.cv.notify_all();
    }

    /// Waits up to `timeout` for a COM toast activation or shutdown cancellation.
    /// Returns `true` if handled (activated or cancelled), `false` if the timeout elapsed.
    fn wait_until_handled(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.activated && !guard.cancelled {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next_guard, wait_res) = self
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if wait_res.timed_out() {
                break;
            }
        }
        guard.activated || guard.cancelled
    }
}

fn cold_start_signal() -> &'static ColdStartActivationSignal {
    static SIGNAL: OnceLock<ColdStartActivationSignal> = OnceLock::new();
    SIGNAL.get_or_init(ColdStartActivationSignal::new)
}

/// Opens the workbench window on startup, or waits briefly for Windows to invoke
/// `INotificationActivationCallback::Activate` before falling back when cold-started
/// with `--toast-activated`.
pub(crate) fn spawn_initial_workbench_open(app: AppHandle, toast_activated: bool) {
    thread::spawn(move || {
        if !toast_activated
            || !cold_start_signal().wait_until_handled(COLD_START_ACTIVATION_TIMEOUT)
        {
            open_or_focus_main_window_with_feedback(&app, true, None);
        }
    });
}

fn resolve_toast_activation(
    invoked_args: Option<&str>,
) -> Option<(DesktopNotificationTarget, Option<String>)> {
    let target = invoked_args.and_then(decode_launch_payload)?;
    let script = desktop_notification_click_script(&target);
    Some((target, script))
}

fn dispatch_toast_activation(app: &AppHandle, invoked_args: Option<&str>) {
    cold_start_signal().mark_activated();
    let eval_script = if let Some((target, script)) = resolve_toast_activation(invoked_args) {
        store_pending_notification_target(target);
        script
    } else {
        None
    };
    wake_workbench_and_hub_with_script(app.clone(), eval_script);
}

#[implement(INotificationActivationCallback)]
struct ToastNotificationActivator {
    app: AppHandle,
}

impl INotificationActivationCallback_Impl for ToastNotificationActivator_Impl {
    fn Activate(
        &self,
        _appusermodelid: &PCWSTR,
        invokedargs: &PCWSTR,
        _data: *const NOTIFICATION_USER_INPUT_DATA,
        _count: u32,
    ) -> windows::core::Result<()> {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let raw_args = if invokedargs.is_null() {
                None
            } else {
                unsafe { invokedargs.to_string().ok() }
            };
            dispatch_toast_activation(&self.app, raw_args.as_deref());
        }));
        Ok(())
    }
}

#[implement(IClassFactory)]
struct ToastActivatorClassFactory {
    app: AppHandle,
}

impl IClassFactory_Impl for ToastActivatorClassFactory_Impl {
    fn CreateInstance(
        &self,
        punkouter: Ref<'_, IUnknown>,
        riid: *const GUID,
        ppvobject: *mut *mut c_void,
    ) -> windows::core::Result<()> {
        if ppvobject.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe {
            *ppvobject = std::ptr::null_mut();
        }
        if punkouter.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        if riid.is_null() {
            return Err(E_POINTER.into());
        }
        let activator: IUnknown = ToastNotificationActivator {
            app: self.app.clone(),
        }
        .into();
        unsafe { activator.query(riid, ppvobject).ok() }
    }

    fn LockServer(&self, _flock: BOOL) -> windows::core::Result<()> {
        Ok(())
    }
}

struct ToastActivatorServer {
    shutdown_tx: mpsc::Sender<()>,
    thread: JoinHandle<()>,
}

fn activator_server_slot() -> &'static Mutex<Option<ToastActivatorServer>> {
    static SLOT: OnceLock<Mutex<Option<ToastActivatorServer>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

pub(crate) fn should_init_toast_activator(is_self_test: bool) -> bool {
    !is_self_test
}

/// Refreshes HKCU `CustomActivator` / `LocalServer32` registration and starts the COM
/// toast activator thread, logging any non-fatal setup error to stderr.
pub(crate) fn init_toast_activator(app: &AppHandle) {
    if let Err(err) = register_toast_activator_registry(&app.config().identifier) {
        eprintln!("Osmat toast activator registry setup failed: {err}");
    }
    if let Err(err) = start_toast_activator(app.clone()) {
        eprintln!("Osmat toast COM activator registration failed: {err}");
    }
}

/// Registers the COM `IClassFactory` for `TOAST_ACTIVATOR_CLSID` on a dedicated MTA thread
/// so Windows Notification Platform callbacks never block Tauri's WebView2 STA message loop.
fn start_toast_activator(app: AppHandle) -> Result<(), String> {
    let mut slot = activator_server_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if slot.is_some() {
        return Ok(());
    }

    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
    let (shutdown_tx, shutdown_rx) = mpsc::channel::<()>();

    let thread = thread::Builder::new()
        .name("osmat-toast-com".into())
        .spawn(move || {
            let init_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if init_hr.is_err() {
                let _ = ready_tx.send(Err(format!("CoInitializeEx failed: {init_hr:?}")));
                return;
            }
            let factory: IUnknown = ToastActivatorClassFactory { app }.into();
            let reg_res = unsafe {
                CoRegisterClassObject(
                    &TOAST_ACTIVATOR_CLSID,
                    &factory,
                    CLSCTX_LOCAL_SERVER,
                    REGCLS_MULTIPLEUSE,
                )
            };
            let cookie = match reg_res {
                Ok(cookie) => {
                    let _ = ready_tx.send(Ok(()));
                    cookie
                }
                Err(err) => {
                    let _ = ready_tx.send(Err(format!("CoRegisterClassObject failed: {err}")));
                    drop(factory);
                    unsafe {
                        CoUninitialize();
                    }
                    return;
                }
            };

            let _ = shutdown_rx.recv();

            unsafe {
                let _ = CoRevokeClassObject(cookie);
            }
            drop(factory);
            unsafe {
                CoUninitialize();
            }
        })
        .map_err(|err| format!("Failed to spawn osmat-toast-com thread: {err}"))?;

    match ready_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(())) => {
            *slot = Some(ToastActivatorServer {
                shutdown_tx,
                thread,
            });
            Ok(())
        }
        Ok(Err(err)) => {
            drop(slot);
            let _ = thread.join();
            Err(err)
        }
        Err(_) => {
            drop(slot);
            let _ = shutdown_tx.send(());
            Err("Timed out waiting for toast COM activator registration".into())
        }
    }
}

/// Idempotently revokes the registered COM class object and joins the dedicated MTA thread.
pub(crate) fn shutdown_toast_activator() {
    cold_start_signal().cancel();
    let server = {
        let mut slot = activator_server_slot()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        slot.take()
    };
    if let Some(server) = server {
        let _ = server.shutdown_tx.send(());
        let _ = server.thread.join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn launch_payload_round_trips_normalized_target() {
        let target = DesktopNotificationTarget {
            session_id: Some("  ah:r1::s1  ".into()),
            approval_id: Some("  ap-99  ".into()),
            runner_id: Some("runner-1".into()),
            hub_session_id: Some("hub/session?a=1&b=2".into()),
            question_id: Some("q-\"42\"<'ok'>".into()),
        };
        let encoded = encode_launch_payload(&target).expect("encode target");
        assert!(encoded.contains(r#""approvalId":"ap-99""#));
        let decoded = decode_launch_payload(&encoded).expect("decode target");
        assert_eq!(decoded.session_id.as_deref(), Some("ah:r1::s1"));
        assert_eq!(decoded.approval_id.as_deref(), Some("ap-99"));
        assert_eq!(decoded.runner_id.as_deref(), Some("runner-1"));
        assert_eq!(
            decoded.hub_session_id.as_deref(),
            Some("hub/session?a=1&b=2")
        );
        assert_eq!(decoded.question_id.as_deref(), Some("q-\"42\"<'ok'>"));
    }

    #[test]
    fn launch_payload_handles_partial_and_empty_targets() {
        let partial = DesktopNotificationTarget {
            session_id: None,
            approval_id: Some("   ".into()),
            runner_id: Some("r1".into()),
            hub_session_id: Some("   ".into()),
            question_id: None,
        };
        let encoded = encode_launch_payload(&partial).expect("encode partial");
        assert_eq!(encoded, r#"{"runnerId":"r1"}"#);
        let decoded = decode_launch_payload(&encoded).expect("decode partial");
        assert_eq!(
            decoded,
            DesktopNotificationTarget {
                session_id: None,
                approval_id: None,
                runner_id: Some("r1".into()),
                hub_session_id: None,
                question_id: None,
            }
        );

        let empty = DesktopNotificationTarget::default();
        assert!(encode_launch_payload(&empty).is_none());
    }

    #[test]
    fn escape_xml_attr_escapes_quotes_entities_and_control_chars() {
        let raw = r#"{"sessionId":"a&b<c>\"'"} "#;
        let escaped = escape_xml_attr(&format!("{raw}\n\0\t"));
        assert!(!escaped.contains('"'));
        assert!(!escaped.contains('\''));
        assert!(!escaped.contains('<'));
        assert!(!escaped.contains('>'));
        assert!(escaped.contains("&amp;"));
        assert!(escaped.contains("&lt;c&gt;"));
        assert!(escaped.contains("&quot;"));
        assert!(escaped.contains("&apos;"));
        assert!(!escaped.chars().any(char::is_control));
    }

    #[test]
    fn decode_launch_payload_rejects_malformed_and_oversized_inputs() {
        for bad in [
            "",
            "   ",
            "not-json",
            "[]",
            "123",
            "{}",
            r#"{"sessionId":"   "}"#,
            r#"{"sessionId":"ok","unknownField":"boom"}"#,
            "{\"sessionId\":\"bad\\u0000id\"}",
            "{\"approvalId\":\"bad\\nid\"}",
            "{\"questionId\":\"line1\\nline2\"}",
        ] {
            assert_eq!(
                decode_launch_payload(bad),
                None,
                "should reject malformed payload {bad:?}"
            );
        }

        let too_long_field = "x".repeat(MAX_TARGET_FIELD_CHARS + 1);
        let oversized_field_json = format!(r#"{{"sessionId":"{too_long_field}"}}"#);
        assert_eq!(decode_launch_payload(&oversized_field_json), None);
        let oversized_approval_json = format!(r#"{{"approvalId":"{too_long_field}"}}"#);
        assert_eq!(decode_launch_payload(&oversized_approval_json), None);
        assert_eq!(
            encode_launch_payload(&DesktopNotificationTarget {
                approval_id: Some(too_long_field.clone()),
                ..DesktopNotificationTarget::default()
            }),
            None
        );
        assert_eq!(
            encode_launch_payload(&DesktopNotificationTarget {
                session_id: Some(too_long_field),
                ..DesktopNotificationTarget::default()
            }),
            None
        );

        let oversized_total = format!(
            r#"{{"sessionId":"{}"}}"#,
            "a".repeat(MAX_LAUNCH_PAYLOAD_BYTES + 32)
        );
        assert_eq!(decode_launch_payload(&oversized_total), None);
    }

    #[test]
    fn clsid_guid_matches_registry_string() {
        let formatted = format!("{{{TOAST_ACTIVATOR_CLSID:?}}}");
        assert_eq!(formatted, TOAST_ACTIVATOR_CLSID_STR);
    }

    #[test]
    fn local_server_command_quotes_exe_and_appends_flag() {
        let exe = PathBuf::from(r"C:\Program Files\Osmat\osmat-desktop.exe");
        assert_eq!(
            format_local_server_command(&exe),
            r#""C:\Program Files\Osmat\osmat-desktop.exe" --toast-activated"#
        );
    }

    #[test]
    fn cold_start_signal_distinguishes_activation_and_timeout() {
        let timeout_signal = ColdStartActivationSignal::new();
        assert!(!timeout_signal.wait_until_handled(Duration::from_millis(20)));

        let active_signal = ColdStartActivationSignal::new();
        active_signal.mark_activated();
        assert!(active_signal.wait_until_handled(Duration::from_millis(20)));

        let cancelled_signal = ColdStartActivationSignal::new();
        cancelled_signal.cancel();
        assert!(cancelled_signal.wait_until_handled(Duration::from_millis(20)));
    }

    #[test]
    fn resolve_toast_activation_and_lifecycle_gate_preserve_target_across_teardown() {
        use crate::window_lifecycle::WindowRevealMachine;

        assert_eq!(resolve_toast_activation(None), None);
        assert_eq!(resolve_toast_activation(Some("not-json")), None);

        let payload = r#"{"sessionId":"ah:r1::s1","runnerId":"r1","questionId":"q-7"}"#;
        let (target, script) =
            resolve_toast_activation(Some(payload)).expect("valid toast payload");
        assert_eq!(target.session_id.as_deref(), Some("ah:r1::s1"));
        assert_eq!(target.runner_id.as_deref(), Some("r1"));
        assert_eq!(target.question_id.as_deref(), Some("q-7"));
        assert!(script
            .as_deref()
            .is_some_and(|s| s.contains("osmat-desktop-notification-click")));

        // During close-to-tray teardown or newly recreated Cloaked window, live eval is suppressed
        // so the stored target remains available for the replacement window to consume on mount.
        let mut machine = WindowRevealMachine::new();
        let gen1 = machine.begin_window_create(true);
        assert!(machine.claim_initial_reveal(Some(gen1)).is_some());
        assert!(machine.can_eval_live_toast());
        assert_eq!(machine.try_schedule_release(), Some(gen1));
        assert!(!machine.can_eval_live_toast());
        assert!(machine.begin_release_window(Some(gen1)).is_some());
        assert!(!machine.can_eval_live_toast());
        let gen2 = machine.begin_window_create(true);
        assert!(!machine.can_eval_live_toast());
        assert!(machine.claim_initial_reveal(Some(gen2)).is_some());
        assert!(machine.can_eval_live_toast());
    }

    #[test]
    fn should_init_toast_activator_gates_only_self_test() {
        assert!(should_init_toast_activator(false));
        assert!(!should_init_toast_activator(true));
    }
}
