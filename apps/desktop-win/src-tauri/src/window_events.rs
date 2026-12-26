use std::sync::atomic::{AtomicU8, Ordering};
use tauri::{Manager, WebviewWindow, Window, WindowEvent};

use crate::win32_shell::{scale_factor_to_dpi, sync_window_dpi};

const MAXIMIZED_STATE_UNKNOWN: u8 = 0;
const MAXIMIZED_STATE_FALSE: u8 = 1;
const MAXIMIZED_STATE_TRUE: u8 = 2;

static LAST_EMITTED_MAXIMIZED: AtomicU8 = AtomicU8::new(MAXIMIZED_STATE_UNKNOWN);

pub(crate) fn reset_emitted_maximized_state() {
    LAST_EMITTED_MAXIMIZED.store(MAXIMIZED_STATE_UNKNOWN, Ordering::SeqCst);
}

pub(crate) fn resolve_toggled_maximized_state<E>(
    was_maximized: bool,
    toggle_result: Result<(), E>,
    queried_maximized: Result<bool, E>,
) -> bool {
    if toggle_result.is_ok() {
        queried_maximized.unwrap_or(!was_maximized)
    } else {
        queried_maximized.unwrap_or(was_maximized)
    }
}

pub(crate) fn update_emitted_maximized_state(slot: &AtomicU8, maximized: bool) -> bool {
    let next = if maximized {
        MAXIMIZED_STATE_TRUE
    } else {
        MAXIMIZED_STATE_FALSE
    };
    slot.swap(next, Ordering::SeqCst) != next
}

pub(crate) fn emit_window_maximized_event(webview: &WebviewWindow, maximized: bool) {
    let flag = if maximized { "true" } else { "false" };
    let _ = webview.eval(format!(
        "window.dispatchEvent(new CustomEvent('osmat-window-maximized',{{detail:{{maximized:{flag}}}}}))"
    ));
}

pub(crate) fn notify_maximized_state_if_changed(webview: &WebviewWindow, maximized: bool) {
    if update_emitted_maximized_state(&LAST_EMITTED_MAXIMIZED, maximized) {
        emit_window_maximized_event(webview, maximized);
    }
}

pub(crate) fn emit_window_dpi_event(webview: &WebviewWindow, dpi: u32, scale_factor: f64) {
    let safe_scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        (dpi as f64) / 96.0
    };
    let _ = webview.eval(format!(
        "window.dispatchEvent(new CustomEvent('osmat-window-dpi-changed',{{detail:{{dpi:{dpi},scaleFactor:{safe_scale}}}}}))"
    ));
}

pub(crate) fn emit_window_zoom_event(webview: &WebviewWindow, zoom: f64) {
    let _ = webview.eval(format!(
        "window.dispatchEvent(new CustomEvent('osmat-window-zoom-changed',{{detail:{{zoom:{zoom}}}}}))"
    ));
}

pub(crate) fn handle_main_window_metric_event(window: &Window, event: &WindowEvent) {
    match event {
        WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
            let dpi = sync_window_dpi(scale_factor_to_dpi(*scale_factor));
            if let Some(webview) = window.app_handle().get_webview_window("main") {
                emit_window_dpi_event(&webview, dpi, *scale_factor);
                if let Ok(is_max) = webview.is_maximized() {
                    notify_maximized_state_if_changed(&webview, is_max);
                }
            }
        }
        WindowEvent::Resized(_) => {
            if let Ok(is_max) = window.is_maximized() {
                if let Some(webview) = window.app_handle().get_webview_window("main") {
                    notify_maximized_state_if_changed(&webview, is_max);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_toggled_maximized_state_verifies_os_state_without_inverting_on_error() {
        assert!(resolve_toggled_maximized_state::<&str>(
            false,
            Ok(()),
            Ok(true)
        ));
        assert!(!resolve_toggled_maximized_state::<&str>(
            false,
            Ok(()),
            Ok(false)
        ));
        assert!(!resolve_toggled_maximized_state::<&str>(
            false,
            Err("denied"),
            Ok(false)
        ));
        assert!(!resolve_toggled_maximized_state::<&str>(
            false,
            Err("denied"),
            Err("query")
        ));
        assert!(!resolve_toggled_maximized_state::<&str>(
            true,
            Ok(()),
            Ok(false)
        ));
        assert!(resolve_toggled_maximized_state::<&str>(
            true,
            Err("denied"),
            Err("query")
        ));
    }

    #[test]
    fn update_emitted_maximized_state_deduplicates_unchanged_resize_events() {
        let slot = AtomicU8::new(MAXIMIZED_STATE_UNKNOWN);
        assert!(update_emitted_maximized_state(&slot, false));
        assert!(!update_emitted_maximized_state(&slot, false));
        assert!(update_emitted_maximized_state(&slot, true));
        assert!(!update_emitted_maximized_state(&slot, true));
        assert!(update_emitted_maximized_state(&slot, false));
    }
}
