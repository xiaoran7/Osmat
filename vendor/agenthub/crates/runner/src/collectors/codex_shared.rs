use std::{
    fs,
    io::{self, Read, Write},
    net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, OnceLock, RwLock, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tungstenite::{Message, protocol::WebSocketConfig};

use super::{
    ChildJob, CollectorError, MAX_PROTOCOL_LINE_BYTES, ProtocolRead, configure_process_group,
    home_dir, read_bounded_json_de, read_protocol,
};

const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const MANAGED_HUB_BOOT_TIMEOUT: Duration = Duration::from_secs(6);
const SHARED_STATE_MAX_BYTES: u64 = 4096;

#[derive(Debug, Clone, Default)]
struct SharedCliOverrides {
    remote: Option<String>,
    shared: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SharedCodexTarget {
    WebSocket(String),
    UnixSocket(PathBuf),
    ManagedHub,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SharedHubState {
    listen_url: String,
    pid: u32,
    updated_at_ms: i64,
}

fn shared_overrides() -> &'static RwLock<SharedCliOverrides> {
    static OVERRIDES: OnceLock<RwLock<SharedCliOverrides>> = OnceLock::new();
    OVERRIDES.get_or_init(|| RwLock::new(SharedCliOverrides::default()))
}

/// Configures process-wide shared Codex `app-server` options parsed from CLI flags.
pub fn set_codex_shared_options(remote: Option<String>, shared: bool) {
    if let Ok(mut guard) = shared_overrides().write() {
        guard.remote = remote
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        guard.shared = shared;
    }
}

pub(crate) fn resolve_shared_target(
    interactive: bool,
    use_gateway: bool,
) -> Option<SharedCodexTarget> {
    if !interactive && !use_gateway {
        return None;
    }
    let (cli_remote, cli_shared) = shared_overrides()
        .read()
        .map(|g| (g.remote.clone(), g.shared))
        .unwrap_or((None, false));

    let remote = cli_remote.or_else(|| {
        std::env::var("AGENTHUB_CODEX_REMOTE")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    });

    if let Some(raw) = remote {
        if raw.eq_ignore_ascii_case("managed") {
            return Some(SharedCodexTarget::ManagedHub);
        }
        if let Some(sock) = raw.strip_prefix("unix://") {
            let trimmed = sock.trim();
            if !trimmed.is_empty() {
                return Some(SharedCodexTarget::UnixSocket(PathBuf::from(trimmed)));
            }
        }
        return Some(SharedCodexTarget::WebSocket(raw));
    }

    let env_shared = std::env::var("AGENTHUB_CODEX_SHARED")
        .ok()
        .is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        });
    if cli_shared || env_shared {
        return Some(SharedCodexTarget::ManagedHub);
    }
    None
}

pub(crate) fn shared_state_file_path() -> PathBuf {
    if let Some(custom) = std::env::var_os("AGENTHUB_CODEX_SHARED_STATE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    {
        return custom;
    }
    home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(".agenthub")
        .join("codex-shared.json")
}

pub(crate) fn validate_loopback_ws_url(
    raw: &str,
    program: &str,
) -> Result<(String, Vec<SocketAddr>), CollectorError> {
    let trimmed = raw.trim();
    let normalized = if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_owned()
    };
    let parsed = url::Url::parse(&normalized).map_err(|err| CollectorError::Io {
        program: program.to_owned(),
        source: io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid_codex_ws_url: {err}"),
        ),
    })?;
    if parsed.scheme() != "ws"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(CollectorError::Io {
            program: program.to_owned(),
            source: io::Error::new(
                io::ErrorKind::PermissionDenied,
                "codex_ws_requires_plain_loopback_url",
            ),
        });
    }
    let host = parsed.host_str().unwrap_or("");
    let unwrapped = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let host_allowed = if let Ok(ip) = unwrapped.parse::<IpAddr>() {
        ip.is_loopback()
    } else {
        unwrapped.eq_ignore_ascii_case("localhost")
    };
    if !host_allowed {
        return Err(CollectorError::Io {
            program: program.to_owned(),
            source: io::Error::new(
                io::ErrorKind::PermissionDenied,
                "non_loopback_codex_ws_rejected",
            ),
        });
    }
    let Some(port) = parsed.port() else {
        return Err(CollectorError::Io {
            program: program.to_owned(),
            source: io::Error::new(io::ErrorKind::InvalidInput, "codex_ws_missing_port"),
        });
    };
    let addrs: Vec<SocketAddr> = (unwrapped, port)
        .to_socket_addrs()
        .map_err(|source| CollectorError::Io {
            program: program.to_owned(),
            source,
        })?
        .filter(|addr| addr.ip().is_loopback())
        .collect();
    if addrs.is_empty() {
        return Err(CollectorError::Io {
            program: program.to_owned(),
            source: io::Error::new(
                io::ErrorKind::PermissionDenied,
                "codex_ws_resolved_non_loopback",
            ),
        });
    }
    Ok((parsed.to_string(), addrs))
}

struct AtomicFrameStream {
    read_half: TcpStream,
    write_half: Arc<Mutex<TcpStream>>,
    out_buf: Vec<u8>,
}

impl Read for AtomicFrameStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.read_half.read(buf)
    }
}

impl Write for AtomicFrameStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.out_buf.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.out_buf.is_empty() {
            return Ok(());
        }
        let mut guard = self
            .write_half
            .lock()
            .map_err(|_| io::Error::other("ws_write_mutex_poisoned"))?;
        guard.write_all(&self.out_buf)?;
        guard.flush()?;
        self.out_buf.clear();
        Ok(())
    }
}

pub(crate) struct WsFrameWriter {
    write_half: Arc<Mutex<TcpStream>>,
}

impl WsFrameWriter {
    pub(crate) fn send_json(
        &mut self,
        message: &Value,
        program: &str,
    ) -> Result<(), CollectorError> {
        let payload =
            serde_json::to_vec(message).map_err(|source| CollectorError::InvalidJson {
                program: program.to_owned(),
                source,
            })?;
        let frame = encode_masked_frame(0x81, &payload);
        let mut guard = self.write_half.lock().map_err(|_| CollectorError::Io {
            program: program.to_owned(),
            source: io::Error::other("ws_write_mutex_poisoned"),
        })?;
        guard
            .write_all(&frame)
            .and_then(|_| guard.flush())
            .map_err(|source| CollectorError::Io {
                program: program.to_owned(),
                source,
            })
    }

    pub(crate) fn shutdown(&self) {
        if let Ok(mut guard) = self.write_half.lock() {
            let close_frame = encode_masked_frame(0x88, &[]);
            let _ = guard.write_all(&close_frame);
            let _ = guard.flush();
            let _ = guard.shutdown(Shutdown::Both);
        }
    }
}

fn encode_masked_frame(fin_opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut mask = [0_u8; 4];
    OsRng.fill_bytes(&mut mask);
    let len = payload.len();
    let mut frame = Vec::with_capacity(14 + len);
    frame.push(fin_opcode);
    if len < 126 {
        frame.push(0x80 | (len as u8));
    } else if len <= u16::MAX as usize {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(len as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    for (idx, byte) in payload.iter().enumerate() {
        frame.push(byte ^ mask[idx & 3]);
    }
    frame
}

pub(crate) struct ManagedHubGuard {
    child: Child,
    job: Option<ChildJob>,
    state_path: PathBuf,
    listen_url: String,
}

impl Drop for ManagedHubGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.job.take();
        if let Ok(Some(existing)) = read_bounded_json_de::<SharedHubState>(
            &self.state_path,
            SHARED_STATE_MAX_BYTES,
            "codex-shared",
        ) && existing.listen_url == self.listen_url
        {
            let _ = fs::remove_file(&self.state_path);
        }
    }
}

pub(crate) fn connect_loopback_ws_channel(
    raw_url: &str,
    program: &str,
    sender: mpsc::Sender<ProtocolRead>,
) -> Result<WsFrameWriter, CollectorError> {
    let (ws_url, addrs) = validate_loopback_ws_url(raw_url, program)?;
    let mut last_err = None;
    let mut connected = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, WS_CONNECT_TIMEOUT) {
            Ok(stream) => {
                connected = Some(stream);
                break;
            }
            Err(err) => last_err = Some(err),
        }
    }
    let tcp = connected.ok_or_else(|| CollectorError::Io {
        program: program.to_owned(),
        source: last_err
            .unwrap_or_else(|| io::Error::new(io::ErrorKind::NotConnected, "ws_connect_failed")),
    })?;
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_read_timeout(Some(WS_CONNECT_TIMEOUT));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(15)));
    let write_clone = tcp.try_clone().map_err(|source| CollectorError::Io {
        program: program.to_owned(),
        source,
    })?;
    let write_half = Arc::new(Mutex::new(write_clone));
    let stream = AtomicFrameStream {
        read_half: tcp,
        write_half: Arc::clone(&write_half),
        out_buf: Vec::with_capacity(512),
    };
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_PROTOCOL_LINE_BYTES))
        .max_frame_size(Some(MAX_PROTOCOL_LINE_BYTES));
    let (mut ws, _) = tungstenite::client::client_with_config(&ws_url, stream, Some(ws_config))
        .map_err(|err| CollectorError::Io {
            program: program.to_owned(),
            source: io::Error::other(format!("codex_ws_handshake_failed: {err}")),
        })?;
    let _ = ws.get_mut().read_half.set_read_timeout(None);
    thread::Builder::new()
        .name("codex-ws-reader".into())
        .spawn(move || read_ws_protocol(ws, sender))
        .map_err(|source| CollectorError::Io {
            program: program.to_owned(),
            source,
        })?;
    Ok(WsFrameWriter { write_half })
}

fn read_ws_protocol(
    mut ws: tungstenite::WebSocket<AtomicFrameStream>,
    sender: mpsc::Sender<ProtocolRead>,
) {
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => {
                let raw = text.as_str();
                if raw.len() > MAX_PROTOCOL_LINE_BYTES {
                    let _ = sender.send(ProtocolRead::LineTooLarge);
                    return;
                }
                match serde_json::from_str::<Value>(raw) {
                    Ok(msg) => {
                        if sender.send(ProtocolRead::Message(msg)).is_err() {
                            return;
                        }
                        crate::remote_host::wake::notify();
                    }
                    Err(err) => {
                        let _ = sender.send(ProtocolRead::InvalidJson(err));
                        return;
                    }
                }
            }
            Ok(Message::Binary(bytes)) => {
                if bytes.len() > MAX_PROTOCOL_LINE_BYTES {
                    let _ = sender.send(ProtocolRead::LineTooLarge);
                    return;
                }
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(msg) => {
                        if sender.send(ProtocolRead::Message(msg)).is_err() {
                            return;
                        }
                        crate::remote_host::wake::notify();
                    }
                    Err(err) => {
                        let _ = sender.send(ProtocolRead::InvalidJson(err));
                        return;
                    }
                }
            }
            Ok(Message::Ping(_)) => {
                let _ = ws.flush();
            }
            Ok(Message::Pong(_) | Message::Frame(_)) => {}
            Ok(Message::Close(_))
            | Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                let _ = sender.send(ProtocolRead::Eof);
                return;
            }
            Err(tungstenite::Error::Capacity(_)) => {
                let _ = sender.send(ProtocolRead::LineTooLarge);
                return;
            }
            Err(tungstenite::Error::Io(err)) => {
                let _ = sender.send(ProtocolRead::Io(err));
                return;
            }
            Err(_) => {
                let _ = sender.send(ProtocolRead::Eof);
                return;
            }
        }
    }
}

pub(crate) fn build_unix_proxy_command(
    binary: &Path,
    socket_path: &Path,
    gateway: Option<&crate::claude_gateway::CodexGatewayProfile>,
) -> Command {
    let mut command = super::command_for_binary(binary);
    command
        .args(["app-server", "proxy", "--sock"])
        .arg(socket_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_process_group(&mut command);
    if let Some(profile) = gateway {
        let mut ignored_model = None;
        profile.inject_into_command(&mut command, &mut ignored_model);
    }
    command
}

pub(crate) fn connect_or_spawn_managed_hub(
    binary: &Path,
    program: &str,
    gateway: Option<&crate::claude_gateway::CodexGatewayProfile>,
    spawn_if_missing: bool,
    sender: mpsc::Sender<ProtocolRead>,
) -> Result<Option<(WsFrameWriter, Option<ManagedHubGuard>)>, CollectorError> {
    let state_path = shared_state_file_path();
    if let Ok(Some(existing)) =
        read_bounded_json_de::<SharedHubState>(&state_path, SHARED_STATE_MAX_BYTES, program)
        && let Ok(writer) =
            connect_loopback_ws_channel(&existing.listen_url, program, sender.clone())
    {
        return Ok(Some((writer, None)));
    }
    if !spawn_if_missing {
        return Ok(None);
    }

    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|source| CollectorError::Io {
        program: program.to_owned(),
        source,
    })?;
    let port = listener
        .local_addr()
        .map_err(|source| CollectorError::Io {
            program: program.to_owned(),
            source,
        })?
        .port();
    drop(listener);

    let listen_url = format!("ws://127.0.0.1:{port}");
    let mut command = super::command_for_binary(binary);
    command
        .args(["app-server", "--listen", &listen_url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_process_group(&mut command);
    if let Some(profile) = gateway {
        let mut ignored_model = None;
        profile.inject_into_command(&mut command, &mut ignored_model);
    }

    let mut child = command.spawn().map_err(|source| CollectorError::Start {
        program: program.to_owned(),
        source,
    })?;
    let pid = child.id();
    let job = ChildJob::attach(&child).map_err(|source| {
        let _ = child.kill();
        let _ = child.wait();
        CollectorError::Io {
            program: program.to_owned(),
            source,
        }
    })?;

    let deadline = Instant::now() + MANAGED_HUB_BOOT_TIMEOUT;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(CollectorError::Exit {
                program: program.to_owned(),
                status: status.to_string(),
            });
        }
        match connect_loopback_ws_channel(&listen_url, program, sender.clone()) {
            Ok(writer) => {
                let updated_at_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .ok()
                    .and_then(|d| i64::try_from(d.as_millis()).ok())
                    .unwrap_or(0);
                let state = SharedHubState {
                    listen_url: listen_url.clone(),
                    pid,
                    updated_at_ms,
                };
                if let Ok(bytes) = serde_json::to_vec_pretty(&state) {
                    let _ = crate::device::write_private_file(
                        &state_path,
                        &bytes,
                        ".codex-shared-",
                        true,
                    );
                }
                let guard = ManagedHubGuard {
                    child,
                    job: Some(job),
                    state_path,
                    listen_url,
                };
                return Ok(Some((writer, Some(guard))));
            }
            Err(_) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(60));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
        }
    }
}

pub(crate) fn spawn_stdio_reader(
    stdout: impl Read + Send + 'static,
) -> (mpsc::Receiver<ProtocolRead>, JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel();
    let handle = thread::spawn(move || read_protocol(stdout, sender));
    (receiver, handle)
}
