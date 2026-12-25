//! Pushed desktop video over a dedicated media WebSocket.
//!
//! `desktop_stream_open` hands the Runner a one-time ticket; a session thread
//! then dials `/v3/remote/media`, captures, encodes H.264 and pushes records
//! until either side hangs up. Input arrives on the same socket, so it never
//! waits behind a capture or a session-event burst.

#[cfg(any(windows, test))]
mod annexb;
#[cfg(any(windows, test))]
mod background;
#[cfg(windows)]
mod capture_win;
#[cfg(any(windows, test))]
mod convert;
#[cfg(windows)]
mod encode_win;
#[cfg(windows)]
mod gdi_win;
#[cfg(any(windows, test))]
mod rate;
#[cfg(any(windows, test))]
mod session;

#[cfg(windows)]
use session::{EncodeSpec, Pipeline, StreamConfig, media_url};

use super::*;

/// Opens the media channel for one viewer. Returns once the session thread is
/// running; connection failures surface to the viewer as a gateway timeout.
#[cfg(windows)]
pub(crate) fn open(params: &Value) -> Result<Value, String> {
    let ticket = params["ticket"]
        .as_str()
        .filter(|ticket| ticket.len() == 64 && ticket.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("invalid_desktop_stream")?
        .to_owned();
    let endpoint = latest_remote_diagnostics()
        .active_endpoint
        .ok_or("runner_offline")?;
    let url = media_url(&endpoint).ok_or("invalid_remote_url")?;
    let config = StreamConfig::from_params(params);
    // Probe the encoder on the request thread so a missing codec is reported
    // instead of looking like a network timeout.
    encode_win::ensure_available()?;
    thread::Builder::new()
        .name("runner-desktop-stream".into())
        .spawn(move || {
            let result = encode_win::WindowsPipeline::new(config.hwnd)
                .and_then(|pipeline| session::run(&url, &ticket, config, pipeline, dispatch_input));
            if let Err(error) = result {
                eprintln!("{{\"code\":\"desktop_stream_ended\",\"reason\":\"{error}\"}}");
            }
        })
        .map_err(|_| "desktop_stream_spawn_failed".to_owned())?;
    Ok(json!({ "codec": "h264" }))
}

#[cfg(windows)]
fn dispatch_input(input: &Value) -> Result<(), String> {
    if input["kind"] == "release" {
        return host_desktop_win::release_button(input);
    }
    host_desktop_win::dispatch_desktop_action("input", input).map(|_| ())
}

#[cfg(not(windows))]
pub(crate) fn open(_params: &Value) -> Result<Value, String> {
    Err("unsupported_platform".to_owned())
}
