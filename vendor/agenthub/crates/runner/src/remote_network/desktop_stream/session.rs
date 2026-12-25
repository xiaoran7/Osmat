use super::{
    super::*,
    annexb::ParameterSets,
    rate::{REFINE_FRAMES, RateController},
};

const RECORD_META: u8 = 0;
const RECORD_KEY: u8 = 1;
const RECORD_DELTA: u8 = 2;

const OFFLINE_GRACE: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const CONTROL_POLL: Duration = Duration::from_millis(4);

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct StreamConfig {
    pub(crate) hwnd: usize,
    pub(crate) max_width: u32,
    pub(crate) fps: u32,
}

impl StreamConfig {
    pub(crate) fn from_params(params: &Value) -> Self {
        let mut config = Self {
            hwnd: 0,
            max_width: 1920,
            fps: 60,
        };
        config.update(params);
        config
    }

    fn update(&mut self, params: &Value) {
        let number = |name: &str| params.get(name).and_then(Value::as_u64);
        if let Some(hwnd) = number("hwnd") {
            self.hwnd = hwnd as usize;
        }
        if let Some(width) = number("max_width") {
            self.max_width = width.clamp(320, 3840) as u32;
        }
        if let Some(fps) = number("fps") {
            self.fps = fps.clamp(5, 60) as u32;
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct EncodeSpec {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) fps: u32,
    pub(crate) bitrate: u32,
    pub(crate) keyframe: bool,
}

impl EncodeSpec {
    /// Size and frame rate are fixed once an encoder is built; the rest is not.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn same_format(&self, other: &Self) -> bool {
        (self.width, self.height, self.fps) == (other.width, other.height, other.fps)
    }
}

/// Platform capture plus encoder.
pub(crate) trait Pipeline {
    fn set_window(&mut self, hwnd: usize) -> Result<()>;
    /// Current source size, `(0, 0)` until the first picture.
    fn size(&self) -> (u32, u32);
    /// Waits up to `timeout` for the desktop to change, and returns how long
    /// capturing the change took without that wait.
    fn poll(&mut self, timeout: Duration) -> Result<Option<Duration>>;
    /// Encodes the latest picture into zero or more Annex B access units.
    fn encode(&mut self, spec: &EncodeSpec) -> Result<Vec<Vec<u8>>>;
}

pub(crate) fn media_url(remote_ws: &str) -> Option<String> {
    let mut url = url::Url::parse(remote_ws).ok()?;
    url.set_path(
        &url.path()
            .strip_suffix("/ws")
            .map(|p| format!("{p}/media"))?,
    );
    Some(url.into())
}

fn record(kind: u8, seq: u32, capture_us: u64, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(13 + data.len());
    out.push(kind);
    out.extend_from_slice(&seq.to_be_bytes());
    out.extend_from_slice(&capture_us.to_be_bytes());
    out.extend_from_slice(data);
    out
}

/// Fits the source into `max_width`; H.264 4:2:0 needs even dimensions.
fn fit(source: (u32, u32), max_width: u32) -> (u32, u32) {
    let width = source.0.min(max_width);
    let height = (u64::from(source.1) * u64::from(width) / u64::from(source.0.max(1))) as u32;
    ((width & !1).max(2), (height & !1).max(2))
}

const BUDGET_WINDOW: Duration = Duration::from_secs(1);
/// Share of the available time spent encoding above which pictures are being missed.
const ENCODE_OVERLOAD: f32 = 0.9;
/// Share a larger picture may be expected to take, leaving room below that.
const ENCODE_COMFORT: f32 = 0.7;

/// Lowers the picture size when this machine cannot encode at the target rate.
struct EncodeBudget {
    max_width: u32,
    /// What the time below was spent on.
    width: u32,
    busy: Duration,
    /// Capture runs between pictures, so its time is not free for encoding.
    capture: Duration,
    /// What the target rate allows for the pictures encoded.
    allowed: Duration,
    since: Instant,
    /// Share of the available time in the last full window spent encoding.
    share: f32,
}

impl EncodeBudget {
    fn new(now: Instant) -> Self {
        Self {
            max_width: u32::MAX,
            width: 0,
            busy: Duration::ZERO,
            capture: Duration::ZERO,
            allowed: Duration::ZERO,
            since: now,
            share: 1.0,
        }
    }

    /// Whether to send a quiet picture again. Few bytes alone do not mean spare
    /// encoding time, so the limit is raised only as far as that time allows.
    fn sharpen(&mut self, rate: &mut RateController, requested: u32, now: Instant) -> bool {
        self.measure(now);
        // Encoding time grows no faster than the number of pixels.
        let affordable = (self.width as f32 * (ENCODE_COMFORT / self.share).sqrt()) as u32;
        let max_width = if affordable / 4 * 3 >= self.max_width {
            affordable
        } else {
            self.max_width
        };
        let sharpen = rate.sharpen_when_quiet(requested.min(max_width), now);
        if sharpen {
            self.max_width = max_width;
        }
        sharpen
    }

    fn record(&mut self, took: Duration, fps: u32, width: u32, now: Instant) {
        if width != self.width {
            (self.width, self.share) = (width, 1.0);
            self.restart(now - took);
        }
        self.busy += took;
        self.allowed += Duration::from_secs(1) / fps;
        self.measure(now);
    }

    fn measure(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.since);
        if elapsed < BUDGET_WINDOW {
            return;
        }
        let available = elapsed.saturating_sub(self.capture).max(self.allowed);
        self.share = self.busy.as_secs_f32() / available.as_secs_f32();
        self.restart(now);
        if self.share > ENCODE_OVERLOAD && self.width > 960 {
            self.max_width = (self.width * 3 / 4).max(960);
        }
    }

    fn restart(&mut self, now: Instant) {
        (self.busy, self.capture, self.allowed) = Default::default();
        self.since = now;
    }
}

/// Buttons the viewer pressed, released even when the pointer may no longer act
/// on the window it left.
#[derive(Default)]
struct HeldButtons(std::collections::HashSet<String>);

impl HeldButtons {
    fn apply(
        &mut self,
        input: &Value,
        dispatch: &mut impl FnMut(&Value) -> Result<(), String>,
    ) -> Result<(), String> {
        let kind = input["kind"].as_str().unwrap_or_default();
        // Keys arrive only as whole presses, so a lost connection cannot leave
        // one down. `release` is internal and skips the usual window checks.
        if kind == "release"
            || (kind == "key" && matches!(input["state"].as_str(), Some("down" | "up")))
        {
            return Err("unsupported_input_kind".into());
        }
        let result = dispatch(input);
        let button = input["button"].as_str().unwrap_or("left");
        match kind {
            "mousedown" if result.is_ok() => {
                self.0.insert(button.to_owned());
            }
            "mouseup" if self.0.remove(button) && result.is_err() => {
                let _ = dispatch(&release(button));
            }
            _ => {}
        }
        result
    }

    fn release_all(self, dispatch: &mut impl FnMut(&Value) -> Result<(), String>) {
        for button in self.0 {
            let _ = dispatch(&release(&button));
        }
    }
}

fn release(button: &str) -> Value {
    json!({ "kind": "release", "button": button })
}

struct MediaSocket {
    socket: Socket,
    unflushed: bool,
}

fn would_block(error: &tungstenite::Error) -> bool {
    matches!(error, tungstenite::Error::Io(e) if e.kind() == std::io::ErrorKind::WouldBlock)
}

impl MediaSocket {
    fn connect(url: &str, ticket: &str, stopped: &AtomicBool) -> Result<Self> {
        let mut socket = connect_with_timeout(url, CONNECT_TIMEOUT, stopped)?;
        socket.send(Message::Text(ticket.to_owned().into()))?;
        let start = receive_with_deadline(&mut socket, Instant::now() + CONNECT_TIMEOUT, stopped)?;
        if start["start"] != true {
            bail!("media_start_expected");
        }
        set_nonblocking(&mut socket, true)?;
        Ok(Self {
            socket,
            unflushed: false,
        })
    }

    fn queue(&mut self, payload: Vec<u8>) -> Result<()> {
        self.unflushed = true;
        match self.socket.write(Message::Binary(payload.into())) {
            Err(error) if !would_block(&error) => Err(error.into()),
            _ => self.flush(),
        }
    }

    fn queue_meta(&mut self, meta: &Value) -> Result<()> {
        self.queue(record(RECORD_META, 0, 0, meta.to_string().as_bytes()))
    }

    fn flush(&mut self) -> Result<()> {
        match self.socket.flush() {
            Ok(()) => self.unflushed = false,
            Err(error) if would_block(&error) => {}
            Err(error) => return Err(error.into()),
        }
        Ok(())
    }

    /// `Ok(None)` when nothing is waiting.
    fn receive(&mut self) -> Result<Option<Value>> {
        loop {
            match self.socket.read() {
                Ok(Message::Text(text)) => return Ok(serde_json::from_str(text.as_str()).ok()),
                Ok(Message::Close(_)) => bail!("media_closed"),
                // Pong replies are queued by tungstenite and need a flush.
                Ok(_) => self.unflushed = true,
                Err(error) if would_block(&error) => return Ok(None),
                Err(error) => return Err(error.into()),
            }
        }
    }

    fn wait(&self, timeout: Duration) {
        if let Some(tcp) = underlying_tcp(&self.socket) {
            NetWakeReceiver::disabled().wait_readable_or_wake(tcp, timeout);
        }
    }
}

pub(crate) fn run(
    url: &str,
    ticket: &str,
    config: StreamConfig,
    pipeline: impl Pipeline,
    mut dispatch: impl FnMut(&Value) -> Result<(), String>,
) -> Result<()> {
    let stopped = AtomicBool::new(false);
    let mut socket = MediaSocket::connect(url, ticket, &stopped)?;
    let mut held = HeldButtons::default();
    let result = stream(&mut socket, config, pipeline, &mut |input| {
        held.apply(input, &mut dispatch)
    });
    if let Err(error) = &result {
        // Tells the viewer why, e.g. `window_not_found`, before the socket closes.
        let _ = socket.queue_meta(&json!({ "type": "error", "code": error.to_string() }));
    }
    held.release_all(&mut dispatch);
    result
}

fn stream(
    socket: &mut MediaSocket,
    mut config: StreamConfig,
    mut pipeline: impl Pipeline,
    dispatch: &mut impl FnMut(&Value) -> Result<(), String>,
) -> Result<()> {
    let started = Instant::now();
    let mut rate = RateController::new(started);
    let mut budget = EncodeBudget::new(started);
    let mut parameter_sets = ParameterSets::default();
    let mut announced = None;
    let (mut seq, mut refine, mut keyframe) = (0u32, 0u32, true);
    let mut dirty = false;
    let mut due = started;
    let mut last_online = started;
    loop {
        while let Some(control) = socket.receive()? {
            let now = Instant::now();
            if let (Some(ack), Some(travel_ms)) =
                (control["ack"].as_u64(), control["travel_ms"].as_i64())
            {
                rate.on_ack(ack as u32, travel_ms, now);
            }
            if control["congested"] == true {
                rate.on_congested(now);
            }
            keyframe |= control["keyframe"] == true;
            if let Some(changes) = control.get("config") {
                let previous = config;
                config.update(changes);
                if config.hwnd != previous.hwnd {
                    pipeline.set_window(config.hwnd)?;
                    keyframe = true;
                }
            }
            for input in control["inputs"].as_array().into_iter().flatten() {
                let code = dispatch(input).err();
                if let Some(id) = input["id"].as_u64() {
                    socket
                        .queue_meta(&json!({ "type": "input_result", "id": id, "code": code }))?;
                } else if let Some(code) = code {
                    socket.queue_meta(&json!({ "type": "input_error", "code": code }))?;
                }
            }
        }
        let now = Instant::now();
        // The control channel is what proves this device is still authorised.
        if latest_remote_diagnostics().active_endpoint.is_some() {
            last_online = now;
        } else if now.duration_since(last_online) > OFFLINE_GRACE {
            bail!("runner_offline");
        }
        if socket.unflushed {
            socket.flush()?;
        }
        if socket.unflushed || now < due || !rate.may_send(now) {
            let until_due = due.saturating_duration_since(now);
            socket.wait(until_due.clamp(Duration::from_millis(1), CONTROL_POLL));
            continue;
        }

        if let Some(capture) = pipeline.poll(CONTROL_POLL)? {
            dirty = true;
            budget.capture += capture;
        }
        let source = pipeline.size();
        if source.0 == 0 {
            continue;
        }
        if budget.sharpen(&mut rate, config.max_width, now) {
            refine = REFINE_FRAMES;
        } else if !(dirty || keyframe || refine > 0) {
            continue;
        }
        refine = if dirty {
            REFINE_FRAMES
        } else {
            refine.saturating_sub(1)
        };
        dirty = false;

        let begun = Instant::now();
        let max_width = config.max_width.min(budget.max_width);
        let fitted = rate.width(max_width, begun);
        let fps = rate.fps(config.fps, max_width);
        let (width, height) = fit(source, fitted);
        let units = pipeline.encode(&EncodeSpec {
            width,
            height,
            fps,
            bitrate: rate.bitrate(),
            keyframe,
        })?;
        budget.record(begun.elapsed(), fps, width, Instant::now());
        let capture_us = begun.duration_since(started).as_micros() as u64;
        for mut unit in units {
            let is_key = parameter_sets.absorb(&mut unit);
            if is_key {
                keyframe = false;
                let codec = parameter_sets.codec();
                let format = (codec, width, height, source, config.hwnd);
                if announced.as_ref() != Some(&format) {
                    let meta = json!({
                        "type": "config",
                        "codec": format.0,
                        "width": width,
                        "height": height,
                        "source_width": source.0,
                        "source_height": source.1,
                        // Tells the viewer which window its input now lands on.
                        "hwnd": config.hwnd,
                    });
                    socket.queue_meta(&meta)?;
                    announced = Some(format);
                }
            }
            seq += 1;
            let kind = if is_key { RECORD_KEY } else { RECORD_DELTA };
            let payload = record(kind, seq, capture_us, &unit);
            rate.on_sent(seq, payload.len(), Instant::now());
            socket.queue(payload)?;
        }
        // Display refresh already paces capture; the slack avoids skipping
        // every other vblank when a frame lands slightly early.
        due = begun + Duration::from_secs_f64(1.0 / f64::from(fps)).mul_f32(0.85);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[derive(Clone, Default)]
    struct Script(Arc<Mutex<Vec<EncodeSpec>>>);

    /// Changes on every poll and emits one tiny access unit per picture.
    struct FakePipeline {
        seen: Script,
        size: (u32, u32),
    }

    impl Pipeline for FakePipeline {
        fn set_window(&mut self, hwnd: usize) -> Result<()> {
            self.size = (hwnd as u32, 600);
            Ok(())
        }
        fn size(&self) -> (u32, u32) {
            self.size
        }
        fn poll(&mut self, _timeout: Duration) -> Result<Option<Duration>> {
            Ok(Some(Duration::ZERO))
        }
        fn encode(&mut self, spec: &EncodeSpec) -> Result<Vec<Vec<u8>>> {
            self.seen.0.lock().unwrap().push(*spec);
            Ok(vec![if spec.keyframe {
                [
                    &[0, 0, 1, 0x67, 0x4d, 0x40, 0x2a][..],
                    &[0, 0, 1, 0x68, 1],
                    &[0, 0, 1, 0x65, 1],
                ]
                .concat()
            } else {
                vec![0, 0, 1, 0x41, 1]
            }])
        }
    }

    fn next_binary(socket: &mut WebSocket<TcpStream>) -> Vec<u8> {
        loop {
            if let Message::Binary(data) = socket.read().unwrap() {
                return data.to_vec();
            }
        }
    }

    fn seq(record: &[u8]) -> u32 {
        u32::from_be_bytes(record[1..5].try_into().unwrap())
    }

    #[test]
    fn media_url_only_replaces_the_socket_path() {
        assert_eq!(
            media_url("wss://hub.example.com/v3/remote/ws").as_deref(),
            Some("wss://hub.example.com/v3/remote/media")
        );
        assert_eq!(media_url("wss://hub.example.com/other"), None);
    }

    #[test]
    fn fitted_sizes_are_even_and_never_upscaled() {
        assert_eq!(fit((2560, 1440), 1920), (1920, 1080));
        assert_eq!(fit((1366, 768), 1920), (1366, 768));
        assert_eq!(fit((1367, 767), 961), (960, 538));
    }

    #[test]
    fn an_encoder_is_replaced_when_only_the_frame_rate_changes() {
        let sixty = EncodeSpec {
            width: 480,
            height: 270,
            fps: 60,
            bitrate: 400_000,
            keyframe: false,
        };
        let thirty = EncodeSpec { fps: 30, ..sixty };
        assert!(!sixty.same_format(&thirty) && !thirty.same_format(&sixty));
        let slower = EncodeSpec {
            bitrate: 300_000,
            keyframe: true,
            ..sixty
        };
        assert!(sixty.same_format(&slower));
    }

    #[test]
    fn a_width_the_cpu_cannot_encode_returns_only_with_time_to_spare() {
        let mut now = Instant::now();
        let mut rate = RateController::new(now);
        let mut budget = EncodeBudget::new(now);
        // Encodes like `stream` for some seconds; `active` picks the ticks.
        let mut play = |seconds: u32, active: fn(u32) -> bool| {
            let mut widths = Vec::new();
            for tick in 0..seconds * 50 {
                now += Duration::from_millis(20);
                if !budget.sharpen(&mut rate, 1920, now) && !active(tick) {
                    continue;
                }
                let width = rate.width(budget.max_width.min(1920), now);
                // Few bytes, but larger pictures take too long to encode.
                budget.record(Duration::from_millis(u64::from(width) / 67), 50, width, now);
                rate.on_sent(tick, 200, now);
                rate.on_ack(tick, 20, now);
                if widths.last() != Some(&width) {
                    widths.push(width);
                }
            }
            widths
        };
        let blinking = |tick| tick % 25 < 13;
        assert_eq!(play(30, |_| true), [1280, 960]);
        assert_eq!(play(30, blinking), [960, 1280]);
        assert_eq!(play(30, |_| true), [1280, 960]);
        assert_eq!(play(10, |_| false), [1280]);
        assert_eq!(play(30, blinking), [1280]);
    }

    #[test]
    fn slow_capture_does_not_hide_slow_encoding() {
        let max_width_after = |encode_ms, capture_ms, wait_ms| {
            let mut now = Instant::now();
            let mut budget = EncodeBudget::new(now);
            for _ in 0..100 {
                let capture = Duration::from_millis(capture_ms);
                let encode = Duration::from_millis(encode_ms);
                budget.capture += capture;
                now += capture + Duration::from_millis(wait_ms) + encode;
                budget.record(encode, 60, 1280, now);
            }
            budget.max_width
        };
        assert_eq!(max_width_after(20, 15, 0), 960);
        assert_eq!(max_width_after(20, 0, 0), 960);
        // Smaller pictures would not help when capture alone is slow, nor when
        // the target rate is met.
        assert_eq!(max_width_after(8, 25, 0), u32::MAX);
        assert_eq!(max_width_after(13, 0, 4), u32::MAX);
        // A 50 Hz display that is waited for.
        assert_eq!(max_width_after(17, 0, 3), u32::MAX);
    }

    #[test]
    fn a_session_streams_reacts_to_control_and_releases_held_buttons() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/v3/remote/media", listener.local_addr().unwrap());
        let seen = Script::default();
        let inputs = Arc::new(Mutex::new(Vec::<Value>::new()));
        let session = {
            let (seen, inputs) = (seen.clone(), inputs.clone());
            thread::spawn(move || {
                let pipeline = FakePipeline {
                    seen,
                    size: (1920, 1080),
                };
                run(
                    &url,
                    "ticket",
                    StreamConfig::from_params(&json!({})),
                    pipeline,
                    |input| {
                        inputs.lock().unwrap().push(input.clone());
                        // The window lost focus before the left button came up.
                        if input["kind"] == "mouseup" {
                            return Err("window_not_focused".into());
                        }
                        if input["text"] == "refused" {
                            return Err("window_not_focused".into());
                        }
                        Ok(())
                    },
                )
            })
        };
        let mut gateway = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        assert_eq!(gateway.read().unwrap(), Message::Text("ticket".into()));
        let tell = |gateway: &mut WebSocket<TcpStream>, value: Value| {
            gateway
                .send(Message::Text(value.to_string().into()))
                .unwrap();
        };
        tell(&mut gateway, json!({ "start": true }));

        let config = next_binary(&mut gateway);
        assert_eq!(config[0], RECORD_META);
        let meta: Value = serde_json::from_slice(&config[13..]).unwrap();
        assert_eq!(meta["codec"], "avc1.4d402a");
        assert_eq!((&meta["width"], &meta["hwnd"]), (&json!(1280), &json!(0)));
        let first = next_binary(&mut gateway);
        assert_eq!((first[0], seq(&first)), (RECORD_KEY, 1));
        let second = next_binary(&mut gateway);
        assert_eq!((second[0], seq(&second)), (RECORD_DELTA, 2));

        // Without acks the sender pauses instead of building a backlog.
        gateway
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(600)))
            .unwrap();
        let mut last = 2;
        let paused = Instant::now();
        while let Ok(message) = gateway.read() {
            last = seq(&message.into_data());
            assert!(paused.elapsed() < Duration::from_secs(3), "never paused");
        }

        tell(
            &mut gateway,
            json!({
                "ack": last,
                "travel_ms": 0,
                "config": { "hwnd": 800 },
                "inputs": [
                    { "kind": "mousedown", "x": 0.1, "y": 0.1 },
                    { "kind": "mouseup", "button": "left", "x": 0.7, "y": 0.8 },
                    { "kind": "key", "key": "a", "state": "down", "ctrl": true },
                    { "kind": "mousedown", "button": "right", "x": 0.7, "y": 0.8 },
                    { "kind": "text", "text": "ok", "id": 4 },
                    { "kind": "text", "text": "refused", "id": 5 },
                ],
            }),
        );
        // Releasing the button does not mean the drop reached its target.
        for code in ["window_not_focused", "unsupported_input_kind"] {
            let rejected = next_binary(&mut gateway);
            let meta: Value = serde_json::from_slice(&rejected[13..]).unwrap();
            assert_eq!(meta, json!({ "type": "input_error", "code": code }));
        }
        for (id, code) in [(4, Value::Null), (5, json!("window_not_focused"))] {
            let result = next_binary(&mut gateway);
            let meta: Value = serde_json::from_slice(&result[13..]).unwrap();
            assert_eq!(
                meta,
                json!({ "type": "input_result", "id": id, "code": code })
            );
        }
        let resized = next_binary(&mut gateway);
        let meta: Value = serde_json::from_slice(&resized[13..]).unwrap();
        assert_eq!(
            (&meta["width"], &meta["height"]),
            (&json!(800), &json!(600))
        );
        assert_eq!(meta["hwnd"], 800);
        assert_eq!(next_binary(&mut gateway)[0], RECORD_KEY);

        gateway.close(None).unwrap();
        while gateway.read().is_ok() {}
        assert!(session.join().unwrap().is_err());
        let inputs = inputs.lock().unwrap();
        assert_eq!(inputs.len(), 7);
        assert_eq!(inputs[2], release("left"));
        assert_eq!(inputs[6], release("right"));
        assert!(seen.0.lock().unwrap()[0].keyframe);
    }

    struct StuckCapture(super::super::background::Background<()>);

    impl Pipeline for StuckCapture {
        fn set_window(&mut self, _hwnd: usize) -> Result<()> {
            Ok(())
        }
        fn size(&self) -> (u32, u32) {
            (0, 0)
        }
        fn poll(&mut self, timeout: Duration) -> Result<Option<Duration>> {
            Ok(self.0.poll(timeout)?.map(|()| Duration::ZERO))
        }
        fn encode(&mut self, _spec: &EncodeSpec) -> Result<Vec<Vec<u8>>> {
            unreachable!("nothing was captured")
        }
    }

    #[test]
    fn a_capture_that_never_returns_does_not_hold_up_input_or_cleanup() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/v3/remote/media", listener.local_addr().unwrap());
        let (captures, capturing) = std::sync::mpsc::channel();
        let (_hang, hung) = std::sync::mpsc::channel::<()>();
        let (inputs, input) = std::sync::mpsc::channel();
        let (ended, end) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let capture = super::super::background::Background::spawn(move || {
                move || {
                    captures.send(()).unwrap();
                    let _ = hung.recv();
                }
            });
            let config = StreamConfig::from_params(&json!({}));
            let result = run(&url, "ticket", config, StuckCapture(capture), |input| {
                inputs.send(input["kind"].clone()).unwrap();
                Ok(())
            });
            ended.send(result.is_err()).unwrap();
        });
        let mut gateway = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        gateway.read().unwrap();
        let limit = Duration::from_secs(5);
        let mut tell = |value: Value| gateway.send(Message::Text(value.to_string().into()));
        tell(json!({ "start": true })).unwrap();
        capturing.recv_timeout(limit).unwrap();

        tell(json!({ "inputs": [{ "kind": "mousedown", "button": "left" }] })).unwrap();
        assert_eq!(input.recv_timeout(limit).unwrap(), "mousedown");
        drop(gateway);
        assert_eq!(input.recv_timeout(limit).unwrap(), "release");
        assert!(end.recv_timeout(limit).unwrap());
    }
}
