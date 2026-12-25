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
        status == 0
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
            for incoming in listener.incoming() {
                if accept_shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = incoming else { continue };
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
                let mut deferred_quit_cb = None;
                let mut should_break = false;
                if cmd.eq_ignore_ascii_case("QUIT") {
                    should_break = true;
                    let mut guard = accept_state.lock().unwrap_or_else(|e| e.into_inner());
                    match &mut *guard {
                        DispatchState::Pending { quit_pending, .. } => {
                            *quit_pending = true;
                        }
                        DispatchState::Attached { on_quit, .. } => {
                            deferred_quit_cb = on_quit.take();
                        }
                    }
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

                if let Some(cb) = deferred_quit_cb {
                    cb();
                }
                if should_break {
                    break;
                }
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
        if self.shutdown.load(Ordering::SeqCst) {
            return;
        }
        let (show_tx, show_rx) = mpsc::sync_channel::<()>(1);
        thread::spawn(move || {
            while show_rx.recv().is_ok() {
                on_show();
            }
        });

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
                *guard = DispatchState::Attached {
                    show_tx,
                    on_quit: None,
                };
                Some(Box::new(on_quit) as Box<dyn FnOnce() + Send + 'static>)
            } else {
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
mod tests {
    use super::*;
    use std::env;
    use std::sync::atomic::{AtomicBool, AtomicUsize};

    #[test]
    fn authenticated_ipc_parser_enforces_token_and_command_allowlist() {
        let tok = generate_instance_token();
        assert!(is_valid_instance_token(&tok));

        assert_eq!(
            parse_authenticated_ipc_line(&format!("SHOW {tok}\n"), &tok),
            Some("SHOW")
        );
        assert_eq!(
            parse_authenticated_ipc_line(&format!("quit {tok}\r\n"), &tok),
            Some("quit")
        );
        assert_eq!(parse_authenticated_ipc_line("SHOW\n", &tok), None);
        assert_eq!(
            parse_authenticated_ipc_line("SHOW wrongtoken\n", &tok),
            None
        );
        assert_eq!(
            parse_authenticated_ipc_line(&format!("EXEC {tok}\n"), &tok),
            None
        );
    }

    #[test]
    fn non_osmat_port_occupant_fails_handshake_instead_of_false_positive() {
        let fake_server = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = fake_server.local_addr().expect("local_addr").port();
        let server_thread = thread::spawn(move || {
            if let Ok((mut conn, _)) = fake_server.accept() {
                let _ = conn.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
            }
        });

        let tok = generate_instance_token();
        assert_eq!(send_authenticated_command_to_port(port, "SHOW", &tok), None);
        let _ = server_thread.join();
    }

    #[test]
    fn eager_listener_buffers_show_before_attach_and_replays_on_attach() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = listener.local_addr().expect("local_addr").port();
        let tok = generate_instance_token();
        let server = SingleInstanceServer::start(listener, tok.clone());

        assert_eq!(
            send_authenticated_command_to_port(port, "PING", "wrongtoken"),
            None
        );
        let ping_ack = send_authenticated_command_to_port(port, "PING", &tok);
        assert_eq!(
            ping_ack,
            Some(SingleInstanceAck {
                host_pid: Some(std::process::id())
            })
        );

        // Send SHOW twice before callbacks are attached; both ACK immediately and coalesce.
        assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());
        assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());

        let (show_tx, show_rx) = mpsc::channel();
        let show_count = Arc::new(AtomicUsize::new(0));
        let show_count_cb = Arc::clone(&show_count);
        let quit_called = Arc::new(AtomicBool::new(false));
        let quit_called_cb = Arc::clone(&quit_called);

        server.attach_callbacks(
            move || {
                show_count_cb.fetch_add(1, Ordering::SeqCst);
                let _ = show_tx.send(());
            },
            move || {
                quit_called_cb.store(true, Ordering::SeqCst);
            },
        );

        show_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("buffered SHOW should replay on attach");
        assert_eq!(show_count.load(Ordering::SeqCst), 1);

        // Post-attach SHOW still delivers normally.
        assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());
        show_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("post-attach SHOW should deliver");
        assert_eq!(show_count.load(Ordering::SeqCst), 2);

        // Post-attach QUIT triggers callback and exits accept loop.
        assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());
        for _ in 0..40 {
            if quit_called.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(quit_called.load(Ordering::SeqCst));
    }

    #[test]
    fn eager_listener_buffers_quit_before_attach_and_takes_precedence_over_show() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = listener.local_addr().expect("local_addr").port();
        let tok = generate_instance_token();
        let server = SingleInstanceServer::start(listener, tok.clone());

        assert!(send_authenticated_command_to_port(port, "SHOW", &tok).is_some());
        assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());

        let show_called = Arc::new(AtomicBool::new(false));
        let show_called_cb = Arc::clone(&show_called);
        let quit_called = Arc::new(AtomicBool::new(false));
        let quit_called_cb = Arc::clone(&quit_called);

        server.attach_callbacks(
            move || {
                show_called_cb.store(true, Ordering::SeqCst);
            },
            move || {
                quit_called_cb.store(true, Ordering::SeqCst);
            },
        );

        assert!(quit_called.load(Ordering::SeqCst));
        thread::sleep(Duration::from_millis(50));
        assert!(!show_called.load(Ordering::SeqCst));
    }

    #[test]
    fn atomic_token_write_produces_valid_token_without_temp_files() {
        let base = env::temp_dir().join(format!("osmat-single-inst-tok-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        let created = load_or_create_instance_token_in(&base);
        assert!(is_valid_instance_token(&created));
        assert_eq!(load_or_create_instance_token_in(&base), created);

        let token_file = instance_token_path_in(&base);
        assert_eq!(
            read_instance_token_from(&token_file).as_deref(),
            Some(created.as_str())
        );

        let leftover_tmp = fs::read_dir(&base)
            .expect("read_dir")
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains(".tmp."));
        assert!(
            !leftover_tmp,
            "atomic write must not leave temporary files behind"
        );

        // Replacing an existing token atomically overwrites cleanly.
        let replacement = generate_instance_token();
        write_instance_token_atomic(&token_file, &replacement).expect("atomic overwrite");
        assert_eq!(
            read_instance_token_from(&token_file).as_deref(),
            Some(replacement.as_str())
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn probe_retry_backoff_succeeds_when_listener_and_token_become_ready() {
        let probe_listener = TcpListener::bind("127.0.0.1:0").expect("reserve ephemeral port");
        let port = probe_listener.local_addr().expect("local_addr").port();
        drop(probe_listener);

        let base = env::temp_dir().join(format!("osmat-single-inst-retry-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let token_path = instance_token_path_in(&base);
        let token_dir_for_srv = base.clone();

        let srv = thread::spawn(move || {
            thread::sleep(Duration::from_millis(80));
            let listener =
                TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).expect("delayed bind");
            let tok = load_or_create_instance_token_in(&token_dir_for_srv);
            let server = SingleInstanceServer::start(listener, tok);
            thread::sleep(Duration::from_millis(300));
            drop(server);
        });

        let ack = send_authenticated_command_with_retry(
            port,
            "PING",
            || read_instance_token_from(&token_path),
            &[50, 80, 120],
        );
        assert_eq!(
            ack,
            Some(SingleInstanceAck {
                host_pid: Some(std::process::id())
            })
        );

        let _ = srv.join();
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn handoff_failure_dialog_gates_on_interactive_failure_and_explains_causes() {
        assert!(should_notify_handoff_failure(false, false));
        assert!(!should_notify_handoff_failure(false, true));
        assert!(!should_notify_handoff_failure(true, false));
        assert!(!should_notify_handoff_failure(true, true));

        let (title, body) = format_handoff_failure_dialog(SINGLE_INSTANCE_PORT);
        assert!(title.contains("Osmat"));
        assert!(body.contains(&SINGLE_INSTANCE_PORT.to_string()));
        assert!(body.contains("instance.token"));
    }

    #[test]
    fn shutdown_immediately_stops_acks_and_releases_listener_port() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = listener.local_addr().expect("local_addr").port();
        let tok = generate_instance_token();
        let server = SingleInstanceServer::start(listener, tok.clone());

        assert!(send_authenticated_command_to_port(port, "PING", &tok).is_some());

        server.shutdown();
        // Second call is idempotent.
        server.shutdown();

        assert_eq!(send_authenticated_command_to_port(port, "PING", &tok), None);
        assert_eq!(send_authenticated_command_to_port(port, "SHOW", &tok), None);

        // Port must be immediately rebindable by a relaunched host instance.
        let rebound = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
            .expect("port should be released immediately after shutdown");
        drop(rebound);
    }

    #[test]
    fn concurrent_quit_callback_and_external_shutdown_do_not_deadlock() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral bind");
        let port = listener.local_addr().expect("local_addr").port();
        let tok = generate_instance_token();
        let server = Arc::new(SingleInstanceServer::start(listener, tok.clone()));
        register_active_single_instance_server(Arc::clone(&server));

        let (quit_entered_tx, quit_entered_rx) = mpsc::channel();
        let (shutdown_started_tx, shutdown_started_rx) = mpsc::channel();
        let (shutdown_done_tx, shutdown_done_rx) = mpsc::channel();
        let quit_completed = Arc::new(AtomicBool::new(false));
        let quit_completed_cb = Arc::clone(&quit_completed);

        server.attach_callbacks(
            || {},
            move || {
                let _ = quit_entered_tx.send(());
                let _ = shutdown_started_rx.recv_timeout(Duration::from_secs(2));
                // Give the external thread time to enter `shutdown_active_single_instance_server()`
                // and block on `handle.join()` before the accept thread calls it too.
                thread::sleep(Duration::from_millis(30));
                shutdown_active_single_instance_server();
                quit_completed_cb.store(true, Ordering::SeqCst);
            },
        );

        let external_shutdown = thread::spawn(move || {
            quit_entered_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("accept thread should enter QUIT callback");
            let _ = shutdown_started_tx.send(());
            shutdown_active_single_instance_server();
            let _ = shutdown_done_tx.send(());
        });

        assert!(send_authenticated_command_to_port(port, "QUIT", &tok).is_some());

        shutdown_done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("external shutdown must not deadlock with accept-thread QUIT callback");
        external_shutdown
            .join()
            .expect("external shutdown thread should exit cleanly");
        assert!(quit_completed.load(Ordering::SeqCst));

        // Port must be released and immediately rebindable after concurrent quit/shutdown.
        let rebound = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
            .expect("port should be released after concurrent quit/shutdown");
        drop(rebound);
    }
}
