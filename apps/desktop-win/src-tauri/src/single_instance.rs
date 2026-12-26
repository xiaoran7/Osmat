// Author: Tanner
// Osmat — Authenticated Single-Instance Loopback IPC (Eager Accept, Command Buffering, Atomic Token & Bounded Backoff)

use crate::host_runtime::osmat_local_data_dir;
use crate::window_lifecycle::{
    format_single_instance_ack, parse_single_instance_ack, SingleInstanceAck,
};
use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const SINGLE_INSTANCE_PORT: u16 = 4392;
pub const DEFAULT_PROBE_BACKOFF_MS: &[u64] = &[150, 200, 250];
const IPC_IO_TIMEOUT: Duration = Duration::from_millis(500);

fn instance_token_path_in(dir: &Path) -> PathBuf {
    dir.join("instance.token")
}

fn instance_token_path() -> PathBuf {
    instance_token_path_in(&osmat_local_data_dir())
}

fn is_valid_instance_token(s: &str) -> bool {
    (32..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(windows)]
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(
        h_algorithm: *mut core::ffi::c_void,
        pb_buffer: *mut u8,
        cb_buffer: u32,
        dw_flags: u32,
    ) -> i32;
}

fn fill_os_csprng_bytes(buf: &mut [u8]) -> bool {
    #[cfg(windows)]
    {
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let status = unsafe {
            BCryptGenRandom(
                core::ptr::null_mut(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        return status == 0;
    }
    #[cfg(not(windows))]
    {
        let _ = buf;
        false
    }
}

pub(crate) fn generate_csprng_hex_token() -> String {
    generate_instance_token()
}

fn generate_instance_token() -> String {
    let mut bytes = [0u8; 16];
    if fill_os_csprng_bytes(&mut bytes) {
        let mut out = String::with_capacity(32);
        for b in bytes {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{b:02x}");
        }
        return out;
    }
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u32(std::process::id());
    h1.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    let mut h2 = RandomState::new().build_hasher();
    h2.write_usize(&h1 as *const _ as usize);
    format!("{:016x}{:016x}", h1.finish(), h2.finish())
}

fn read_instance_token_from(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if is_valid_instance_token(trimmed) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn read_instance_token() -> Option<String> {
    read_instance_token_from(&instance_token_path())
}

fn write_instance_token_atomic(path: &Path, token: &str) -> std::io::Result<()> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("instance.token");
    let tmp = path.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    let payload = format!("{token}\n");
    if let Err(err) = fs::write(&tmp, payload.as_bytes()) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

pub fn load_or_create_instance_token_in(dir: &Path) -> String {
    let path = instance_token_path_in(dir);
    if let Some(existing) = read_instance_token_from(&path) {
        return existing;
    }
    let token = generate_instance_token();
    let _ = write_instance_token_atomic(&path, &token);
    token
}

pub fn load_or_create_instance_token() -> String {
    load_or_create_instance_token_in(&osmat_local_data_dir())
}

fn parse_authenticated_ipc_line<'a>(line: &'a str, expected_token: &str) -> Option<&'a str> {
    if expected_token.is_empty() {
        return None;
    }
    let (cmd, rest) = line.trim().split_once(char::is_whitespace)?;
    let provided = rest.trim();
    if !constant_time_eq(provided.as_bytes(), expected_token.as_bytes()) {
        return None;
    }
    if cmd.eq_ignore_ascii_case("SHOW")
        || cmd.eq_ignore_ascii_case("QUIT")
        || cmd.eq_ignore_ascii_case("PING")
    {
        Some(cmd)
    } else {
        None
    }
}

fn send_authenticated_command_to_port(
    port: u16,
    cmd: &str,
    token: &str,
) -> Option<SingleInstanceAck> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, IPC_IO_TIMEOUT).ok()?;
    let _ = stream.set_write_timeout(Some(IPC_IO_TIMEOUT));
    let _ = stream.set_read_timeout(Some(IPC_IO_TIMEOUT));
    let line = format!("{cmd} {token}\n");
    if stream.write_all(line.as_bytes()).is_err() || stream.flush().is_err() {
        return None;
    }
    let mut ack = String::with_capacity(32);
    let mut reader = BufReader::new(&stream).take(64);
    if reader.read_line(&mut ack).is_err() {
        return None;
    }
    parse_single_instance_ack(&ack)
}

pub fn send_authenticated_command_with_retry<F>(
    port: u16,
    cmd: &str,
    mut read_token: F,
    retry_delays_ms: &[u64],
) -> Option<SingleInstanceAck>
where
    F: FnMut() -> Option<String>,
{
    for attempt in 0..=retry_delays_ms.len() {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(retry_delays_ms[attempt - 1]));
        }
        if let Some(token) = read_token() {
            if let Some(ack) = send_authenticated_command_to_port(port, cmd, &token) {
                return Some(ack);
            }
        }
    }
    None
}

pub fn send_single_instance_command_with_ack_retry(cmd: &str) -> Option<SingleInstanceAck> {
    send_authenticated_command_with_retry(
        SINGLE_INSTANCE_PORT,
        cmd,
        read_instance_token,
        DEFAULT_PROBE_BACKOFF_MS,
    )
}

pub fn should_notify_handoff_failure(handed_off: bool, headless_tray: bool) -> bool {
    !handed_off && !headless_tray
}

#[derive(Debug)]
pub enum SingleInstanceBindOutcome {
    Bound(TcpListener),
    HandedOff,
    Blocked,
    BindError(std::io::Error),
}

/// Attempts to bind the single-instance loopback port; on `AddrInUse`, runs `try_handoff`
/// and retries `TcpListener::bind` once if handoff fails (recovering from an exiting host
/// that released the port during probing).
pub fn bind_single_instance_or_handoff<F>(
    port: u16,
    mut try_handoff: F,
) -> SingleInstanceBindOutcome
where
    F: FnMut() -> bool,
{
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    match TcpListener::bind(addr) {
        Ok(listener) => SingleInstanceBindOutcome::Bound(listener),
        Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
            if try_handoff() {
                return SingleInstanceBindOutcome::HandedOff;
            }
            match TcpListener::bind(addr) {
                Ok(listener) => SingleInstanceBindOutcome::Bound(listener),
                Err(retry_err) if retry_err.kind() == std::io::ErrorKind::AddrInUse => {
                    SingleInstanceBindOutcome::Blocked
                }
                Err(retry_err) => SingleInstanceBindOutcome::BindError(retry_err),
            }
        }
        Err(err) => SingleInstanceBindOutcome::BindError(err),
    }
}

pub fn format_handoff_failure_dialog(port: u16) -> (&'static str, String) {
    let body = format!(
        "本地单实例端口 127.0.0.1:{port} 已被占用，且无法与已运行的 Osmat 实例通信。\n\n\
         可能原因：\n\
         1. 端口 {port} 被其他程序占用；\n\
         2. 旧的 Osmat 进程无响应，或单实例令牌（instance.token）已损坏。\n\n\
         请检查系统托盘与任务管理器中的 Osmat 进程，或排查占用端口 {port} 的程序后重试。"
    );
    ("Osmat 启动受阻", body)
}

#[cfg(windows)]
pub fn notify_single_instance_handoff_failed(port: u16) {
    use windows::core::PCWSTR;
    use windows::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND,
    };
    let (title, body) = format_handoff_failure_dialog(port);
    let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    let body_wide: Vec<u16> = body.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let _ = MessageBoxW(
            None,
            PCWSTR(body_wide.as_ptr()),
            PCWSTR(title_wide.as_ptr()),
            MB_OK | MB_ICONWARNING | MB_SETFOREGROUND,
        );
    }
}

#[cfg(not(windows))]
pub fn notify_single_instance_handoff_failed(_port: u16) {}

enum DispatchState {
    Pending {
        show_pending: bool,
        quit_pending: bool,
    },
    Attached {
        show_tx: mpsc::SyncSender<()>,
        on_quit: Option<Box<dyn FnOnce() + Send + 'static>>,
    },
}

/// Eagerly accepts authenticated single-instance IPC commands as soon as `:4392` is bound,
/// buffering early `SHOW`/`QUIT` requests until Tauri `.setup()` attaches live callbacks.
pub struct SingleInstanceServer {
    state: Arc<Mutex<DispatchState>>,
    shutdown: Arc<AtomicBool>,
    local_addr: Option<SocketAddr>,
    accept_thread: Mutex<Option<thread::JoinHandle<()>>>,
}

impl SingleInstanceServer {
    pub fn start(listener: TcpListener, expected_token: String) -> Self {
        let state = Arc::new(Mutex::new(DispatchState::Pending {
            show_pending: false,
            quit_pending: false,
        }));
        let shutdown = Arc::new(AtomicBool::new(false));
        let local_addr = listener.local_addr().ok();
        let accept_state = Arc::clone(&state);
        let accept_shutdown = Arc::clone(&shutdown);

        let handle = thread::spawn(move || {
            loop {
                if accept_shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Ok((mut stream, _)) = listener.accept() else {
                    if accept_shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    continue;
                };
                if accept_shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let _ = stream.set_read_timeout(Some(IPC_IO_TIMEOUT));
                let _ = stream.set_write_timeout(Some(IPC_IO_TIMEOUT));
                let mut line = String::with_capacity(64);
                let mut reader = BufReader::new(&stream).take(128);
                if reader.read_line(&mut line).is_err() {
                    continue;
                }
                if accept_shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Some(cmd) = parse_authenticated_ipc_line(&line, &expected_token) else {
                    continue;
                };
                if accept_shutdown.load(Ordering::SeqCst) {
                    break;
                }
                if cmd.eq_ignore_ascii_case("QUIT") {
                    let deferred_quit_cb = {
                        let mut guard = accept_state.lock().unwrap_or_else(|e| e.into_inner());
                        match &mut *guard {
                            DispatchState::Pending { quit_pending, .. } => {
                                *quit_pending = true;
                                None
                            }
                            DispatchState::Attached { on_quit, .. } => on_quit.take(),
                        }
                    };
                    // Mark shutdown and release the listening socket BEFORE sending OSMAT_ACK so
                    // an immediate relaunch can bind :4392 without racing against quit teardown,
                    // and concurrent `shutdown()` will not probe a newly rebound port.
                    accept_shutdown.store(true, Ordering::SeqCst);
                    drop(listener);

                    let ack = format_single_instance_ack(std::process::id());
                    let _ = stream.write_all(ack.as_bytes());
                    let _ = stream.flush();

                    if let Some(cb) = deferred_quit_cb {
                        cb();
                    }
                    break;
                } else if cmd.eq_ignore_ascii_case("SHOW") {
                    let mut guard = accept_state.lock().unwrap_or_else(|e| e.into_inner());
                    match &mut *guard {
                        DispatchState::Pending { show_pending, .. } => {
                            *show_pending = true;
                        }
                        DispatchState::Attached { show_tx, .. } => {
                            let _ = show_tx.try_send(());
                        }
                    }
                }

                let ack = format_single_instance_ack(std::process::id());
                let _ = stream.write_all(ack.as_bytes());
                let _ = stream.flush();
            }
        });

        Self {
            state,
            shutdown,
            local_addr,
            accept_thread: Mutex::new(Some(handle)),
        }
    }

    /// Stops accepting single-instance IPC immediately so an exiting host never sends `OSMAT_ACK`
    /// to `PING`/`SHOW` probes and releases the bound loopback port before off-thread teardown.
    pub fn shutdown(&self) {
        let already_shutdown = self.shutdown.swap(true, Ordering::SeqCst);
        let handle = self
            .accept_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(handle) = handle {
            if handle.thread().id() != thread::current().id() {
                if !already_shutdown {
                    if let Some(addr) = self.local_addr {
                        let _ = TcpStream::connect_timeout(&addr, IPC_IO_TIMEOUT);
                    }
                }
                let _ = handle.join();
            }
        }
    }

    pub fn attach_callbacks<S, Q>(&self, mut on_show: S, on_quit: Q)
    where
        S: FnMut() + Send + 'static,
        Q: FnOnce() + Send + 'static,
    {
        let deferred_quit = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let (pending_show, pending_quit) = match &*guard {
                DispatchState::Pending {
                    show_pending,
                    quit_pending,
                } => (*show_pending, *quit_pending),
                DispatchState::Attached { .. } => return,
            };

            if pending_quit {
                let (show_tx, _show_rx) = mpsc::sync_channel::<()>(1);
                *guard = DispatchState::Attached {
                    show_tx,
                    on_quit: None,
                };
                Some(Box::new(on_quit) as Box<dyn FnOnce() + Send + 'static>)
            } else if self.shutdown.load(Ordering::SeqCst) {
                return;
            } else {
                let (show_tx, show_rx) = mpsc::sync_channel::<()>(1);
                thread::spawn(move || {
                    while show_rx.recv().is_ok() {
                        on_show();
                    }
                });
                if pending_show {
                    let _ = show_tx.try_send(());
                }
                *guard = DispatchState::Attached {
                    show_tx,
                    on_quit: Some(Box::new(on_quit)),
                };
                None
            }
        };

        if let Some(cb) = deferred_quit {
            cb();
        }
    }
}

fn active_single_instance_server() -> &'static Mutex<Option<Arc<SingleInstanceServer>>> {
    static SERVER: OnceLock<Mutex<Option<Arc<SingleInstanceServer>>>> = OnceLock::new();
    SERVER.get_or_init(|| Mutex::new(None))
}

pub fn register_active_single_instance_server(server: Arc<SingleInstanceServer>) {
    *active_single_instance_server()
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(server);
}

pub fn shutdown_active_single_instance_server() {
    let server = {
        active_single_instance_server()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    };
    if let Some(server) = server {
        server.shutdown();
    }
}

#[cfg(test)]
#[path = "single_instance_tests.rs"]
mod tests;
