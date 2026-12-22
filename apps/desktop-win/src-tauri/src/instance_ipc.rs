// Author: Tanner
// Osmat — Profile-Scoped Single-Instance IPC & Loopback Port Discovery

use serde::{Deserialize, Serialize};
use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_SINGLE_INSTANCE_PORT: u16 = 4392;
pub const DEFAULT_LOCAL_HUB_PORT: u16 = 4390;
pub const SINGLE_INSTANCE_ACK: &str = "OSMAT_ACK";
pub const INSTANCE_PORTS_FILE: &str = "instance-ports.json";

static ACTIVE_IPC_PORT: AtomicU16 = AtomicU16::new(0);
static ACTIVE_LOCAL_HUB_PORT: AtomicU16 = AtomicU16::new(DEFAULT_LOCAL_HUB_PORT);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstancePortsRecord {
    pub pid: u32,
    pub ipc_port: u16,
    pub hub_port: u16,
}

#[derive(Debug)]
pub enum SingleInstanceOutcome {
    Acquired {
        listener: TcpListener,
        port: u16,
        token: String,
    },
    ForwardedToExisting {
        port: u16,
    },
}

pub fn active_ipc_port() -> u16 {
    ACTIVE_IPC_PORT.load(Ordering::SeqCst)
}

pub fn active_local_hub_port() -> u16 {
    let port = ACTIVE_LOCAL_HUB_PORT.load(Ordering::SeqCst);
    if port == 0 {
        DEFAULT_LOCAL_HUB_PORT
    } else {
        port
    }
}

pub fn set_active_local_hub_port(port: u16) {
    let resolved = if port == 0 { DEFAULT_LOCAL_HUB_PORT } else { port };
    ACTIVE_LOCAL_HUB_PORT.store(resolved, Ordering::SeqCst);
}

pub fn instance_token_path_in(data_dir: &Path) -> PathBuf {
    data_dir.join("instance.token")
}

pub fn instance_ports_path_in(data_dir: &Path) -> PathBuf {
    data_dir.join(INSTANCE_PORTS_FILE)
}

pub fn read_instance_ports(data_dir: &Path) -> Option<InstancePortsRecord> {
    let raw = fs::read_to_string(instance_ports_path_in(data_dir)).ok()?;
    let rec: InstancePortsRecord = serde_json::from_str(&raw).ok()?;
    if rec.ipc_port == 0 && rec.hub_port == 0 {
        return None;
    }
    Some(rec)
}

pub fn write_instance_ports(data_dir: &Path, record: &InstancePortsRecord) -> std::io::Result<()> {
    fs::create_dir_all(data_dir)?;
    let serialized = serde_json::to_string_pretty(record)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    fs::write(instance_ports_path_in(data_dir), format!("{serialized}\n"))
}

pub fn persist_active_ports_in(data_dir: &Path, ipc_port: u16, hub_port: u16) {
    let record = InstancePortsRecord {
        pid: std::process::id(),
        ipc_port,
        hub_port,
    };
    let _ = write_instance_ports(data_dir, &record);
}

pub fn persist_active_hub_port(data_dir: &Path, hub_port: u16) {
    set_active_local_hub_port(hub_port);
    let ipc_port = active_ipc_port();
    if ipc_port != 0 {
        persist_active_ports_in(data_dir, ipc_port, hub_port);
        return;
    }
    let fallback_ipc = read_instance_ports(data_dir)
        .filter(|r| r.pid == std::process::id())
        .map(|r| r.ipc_port)
        .unwrap_or(0);
    persist_active_ports_in(data_dir, fallback_ipc, hub_port);
}

pub fn remove_instance_ports_if_owned(data_dir: &Path, expected_pid: u32) -> bool {
    let Some(existing) = read_instance_ports(data_dir) else {
        return false;
    };
    if existing.pid != expected_pid {
        return false;
    }
    fs::remove_file(instance_ports_path_in(data_dir)).is_ok()
}

pub fn cleanup_instance_ports(data_dir: &Path) {
    let _ = remove_instance_ports_if_owned(data_dir, std::process::id());
}

pub fn is_valid_instance_token(s: &str) -> bool {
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

pub fn generate_csprng_hex_token() -> String {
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

pub fn read_instance_token_in(data_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(instance_token_path_in(data_dir)).ok()?;
    let trimmed = raw.trim();
    if is_valid_instance_token(trimmed) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub fn load_or_create_instance_token_in(data_dir: &Path) -> String {
    if let Some(existing) = read_instance_token_in(data_dir) {
        return existing;
    }
    let token = generate_csprng_hex_token();
    let _ = fs::create_dir_all(data_dir);
    let _ = fs::write(instance_token_path_in(data_dir), format!("{token}\n"));
    token
}

pub fn parse_authenticated_ipc_line<'a>(line: &'a str, expected_token: &str) -> Option<&'a str> {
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

pub fn send_authenticated_command_to_port(port: u16, cmd: &str, token: &str) -> bool {
    if port == 0 {
        return false;
    }
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(500);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));
    let line = format!("{cmd} {token}\n");
    if stream.write_all(line.as_bytes()).is_err() || stream.flush().is_err() {
        return false;
    }
    let mut ack = String::with_capacity(32);
    let mut reader = BufReader::new(&stream).take(64);
    if reader.read_line(&mut ack).is_err() {
        return false;
    }
    ack.trim() == SINGLE_INSTANCE_ACK
}

pub fn send_single_instance_command_in(data_dir: &Path, cmd: &str, preferred_port: u16) -> bool {
    let Some(token) = read_instance_token_in(data_dir) else {
        return false;
    };
    let recorded_port = read_instance_ports(data_dir)
        .map(|r| r.ipc_port)
        .filter(|&p| p != 0);
    if let Some(port) = recorded_port {
        if send_authenticated_command_to_port(port, cmd, &token) {
            return true;
        }
    }
    if recorded_port != Some(preferred_port) {
        return send_authenticated_command_to_port(preferred_port, cmd, &token);
    }
    false
}

pub fn acquire_single_instance_in(
    data_dir: &Path,
    probe_cmd: &str,
    preferred_ipc_port: u16,
    initial_hub_port: u16,
) -> std::io::Result<SingleInstanceOutcome> {
    if preferred_ipc_port != 0 {
        if let Ok(listener) = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], preferred_ipc_port))) {
            let token = load_or_create_instance_token_in(data_dir);
            ACTIVE_IPC_PORT.store(preferred_ipc_port, Ordering::SeqCst);
            persist_active_ports_in(data_dir, preferred_ipc_port, initial_hub_port);
            return Ok(SingleInstanceOutcome::Acquired {
                listener,
                port: preferred_ipc_port,
                token,
            });
        }
    }

    if let Some(token) = read_instance_token_in(data_dir) {
        let recorded_port = read_instance_ports(data_dir)
            .map(|r| r.ipc_port)
            .filter(|&p| p != 0);
        if let Some(port) = recorded_port {
            if send_authenticated_command_to_port(port, probe_cmd, &token) {
                return Ok(SingleInstanceOutcome::ForwardedToExisting { port });
            }
        }
        if preferred_ipc_port != 0 && recorded_port != Some(preferred_ipc_port) {
            if send_authenticated_command_to_port(preferred_ipc_port, probe_cmd, &token) {
                return Ok(SingleInstanceOutcome::ForwardedToExisting {
                    port: preferred_ipc_port,
                });
            }
        }
    }

    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))?;
    let bound_port = listener.local_addr()?.port();
    let token = load_or_create_instance_token_in(data_dir);
    ACTIVE_IPC_PORT.store(bound_port, Ordering::SeqCst);
    persist_active_ports_in(data_dir, bound_port, initial_hub_port);
    Ok(SingleInstanceOutcome::Acquired {
        listener,
        port: bound_port,
        token,
    })
}

pub fn is_loopback_port_free(port: u16) -> bool {
    port != 0 && TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_ok()
}

pub fn allocate_free_loopback_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))?;
    Ok(listener.local_addr()?.port())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HubPortResolution {
    ReuseHealthy(u16),
    SpawnOn(u16),
}

/// Resolves which loopback Hub port this profile should use:
/// - Reuses `preferred_port` (4390 by default) if it already serves a healthy Hub that accepts `hub_token`.
/// - Uses `preferred_port` for spawning if it is free to bind.
/// - Otherwise allocates a free ephemeral loopback port so isolated profiles never collide.
pub fn resolve_hub_port_for_profile<H, A>(
    data_dir: &Path,
    preferred_port: u16,
    mut is_healthy: H,
    mut token_accepted: A,
) -> std::io::Result<HubPortResolution>
where
    H: FnMut(u16) -> bool,
    A: FnMut(u16) -> bool,
{
    if preferred_port != 0 && is_healthy(preferred_port) {
        if token_accepted(preferred_port) {
            persist_active_hub_port(data_dir, preferred_port);
            return Ok(HubPortResolution::ReuseHealthy(preferred_port));
        }
        let ephemeral = allocate_free_loopback_port()?;
        persist_active_hub_port(data_dir, ephemeral);
        return Ok(HubPortResolution::SpawnOn(ephemeral));
    }

    if is_loopback_port_free(preferred_port) {
        persist_active_hub_port(data_dir, preferred_port);
        return Ok(HubPortResolution::SpawnOn(preferred_port));
    }

    let ephemeral = allocate_free_loopback_port()?;
    persist_active_hub_port(data_dir, ephemeral);
    Ok(HubPortResolution::SpawnOn(ephemeral))
}

pub fn spawn_coalesced_instance_listener<S, Q>(
    listener: TcpListener,
    expected_token: String,
    mut on_show: S,
    on_quit: Q,
) where
    S: FnMut() + Send + 'static,
    Q: FnOnce() + Send + 'static,
{
    let (show_tx, show_rx) = mpsc::sync_channel::<()>(1);
    thread::spawn(move || {
        while show_rx.recv().is_ok() {
            on_show();
        }
    });

    thread::spawn(move || {
        let io_timeout = Some(Duration::from_millis(500));
        for incoming in listener.incoming() {
            let Ok(mut stream) = incoming else { continue };
            let _ = stream.set_read_timeout(io_timeout);
            let _ = stream.set_write_timeout(io_timeout);
            let mut line = String::with_capacity(64);
            let mut reader = BufReader::new(&stream).take(128);
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let Some(cmd) = parse_authenticated_ipc_line(&line, &expected_token) else {
                continue;
            };
            let ack = format!("{SINGLE_INSTANCE_ACK}\n");
            let _ = stream.write_all(ack.as_bytes());
            let _ = stream.flush();

            if cmd.eq_ignore_ascii_case("QUIT") {
                on_quit();
                break;
            }
            if cmd.eq_ignore_ascii_case("SHOW") {
                let _ = show_tx.try_send(());
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use std::sync::Arc;

    fn temp_profile_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "osmat-ipc-test-{}-{}-{}",
            tag,
            std::process::id(),
            generate_csprng_hex_token()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp profile dir");
        dir
    }

    #[test]
    fn authenticated_ipc_parser_enforces_token_and_command_allowlist() {
        let tok = generate_csprng_hex_token();
        assert!(is_valid_instance_token(&tok));

        assert_eq!(parse_authenticated_ipc_line(&format!("SHOW {tok}\n"), &tok), Some("SHOW"));
        assert_eq!(parse_authenticated_ipc_line(&format!("quit {tok}\r\n"), &tok), Some("quit"));
        assert_eq!(parse_authenticated_ipc_line(&format!("PING {tok}\n"), &tok), Some("PING"));
        assert_eq!(parse_authenticated_ipc_line("SHOW\n", &tok), None);
        assert_eq!(parse_authenticated_ipc_line("SHOW wrongtoken\n", &tok), None);
        assert_eq!(parse_authenticated_ipc_line(&format!("EXEC {tok}\n"), &tok), None);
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

        let tok = generate_csprng_hex_token();
        assert!(!send_authenticated_command_to_port(port, "SHOW", &tok));
        let _ = server_thread.join();
    }

    #[test]
    fn default_dir_reuses_preferred_ports_when_free_and_isolated_dirs_bind_distinct_ports_when_occupied() {
        let preferred_ipc = allocate_free_loopback_port().expect("free ipc port");
        let preferred_hub = allocate_free_loopback_port().expect("free hub port");

        let default_dir = temp_profile_dir("default");
        let outcome_default = acquire_single_instance_in(&default_dir, "SHOW", preferred_ipc, preferred_hub)
            .expect("default acquire");
        let (default_listener, default_ipc_port) = match outcome_default {
            SingleInstanceOutcome::Acquired { listener, port, .. } => (listener, port),
            SingleInstanceOutcome::ForwardedToExisting { .. } => panic!("expected Acquired"),
        };
        assert_eq!(default_ipc_port, preferred_ipc);

        let hub_res_default = resolve_hub_port_for_profile(&default_dir, preferred_hub, |_| false, |_| false)
            .expect("default hub resolve");
        assert_eq!(hub_res_default, HubPortResolution::SpawnOn(preferred_hub));

        // Occupy the preferred hub port to simulate an active primary instance's Hub.
        let hub_occupant = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], preferred_hub)))
            .expect("occupy preferred hub port");

        let iso_a = temp_profile_dir("iso-a");
        let iso_b = temp_profile_dir("iso-b");

        let (listener_a, ipc_a) = match acquire_single_instance_in(&iso_a, "SHOW", preferred_ipc, preferred_hub)
            .expect("iso_a acquire")
        {
            SingleInstanceOutcome::Acquired { listener, port, .. } => (listener, port),
            SingleInstanceOutcome::ForwardedToExisting { .. } => panic!("expected Acquired for iso_a"),
        };
        let (listener_b, ipc_b) = match acquire_single_instance_in(&iso_b, "SHOW", preferred_ipc, preferred_hub)
            .expect("iso_b acquire")
        {
            SingleInstanceOutcome::Acquired { listener, port, .. } => (listener, port),
            SingleInstanceOutcome::ForwardedToExisting { .. } => panic!("expected Acquired for iso_b"),
        };

        assert_ne!(ipc_a, preferred_ipc);
        assert_ne!(ipc_b, preferred_ipc);
        assert_ne!(ipc_a, ipc_b);

        // Simulate external hub on preferred_hub that rejects isolated tokens.
        let hub_a = match resolve_hub_port_for_profile(&iso_a, preferred_hub, |p| p == preferred_hub, |_| false)
            .expect("iso_a hub")
        {
            HubPortResolution::SpawnOn(p) => p,
            HubPortResolution::ReuseHealthy(_) => panic!("must not reuse foreign hub"),
        };
        let hub_a_guard = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], hub_a))).expect("hold hub_a");

        let hub_b = match resolve_hub_port_for_profile(&iso_b, preferred_hub, |p| p == preferred_hub, |_| false)
            .expect("iso_b hub")
        {
            HubPortResolution::SpawnOn(p) => p,
            HubPortResolution::ReuseHealthy(_) => panic!("must not reuse foreign hub"),
        };

        assert_ne!(hub_a, preferred_hub);
        assert_ne!(hub_b, preferred_hub);
        assert_ne!(hub_a, hub_b);

        assert_eq!(read_instance_ports(&iso_a).expect("iso_a ports").hub_port, hub_a);
        assert_eq!(read_instance_ports(&iso_b).expect("iso_b ports").hub_port, hub_b);

        assert!(remove_instance_ports_if_owned(&iso_a, std::process::id()));
        assert!(read_instance_ports(&iso_a).is_none());
        assert!(!remove_instance_ports_if_owned(&iso_b, std::process::id().wrapping_add(999)));
        assert!(read_instance_ports(&iso_b).is_some());

        drop((default_listener, hub_occupant, listener_a, listener_b, hub_a_guard));
        let _ = fs::remove_dir_all(&default_dir);
        let _ = fs::remove_dir_all(&iso_a);
        let _ = fs::remove_dir_all(&iso_b);
    }

    #[test]
    fn show_and_quit_route_to_matching_profile_port_and_reject_wrong_tokens() {
        let blocker = TcpListener::bind("127.0.0.1:0").expect("blocker");
        let blocked_default_port = blocker.local_addr().expect("addr").port();

        let profile_dir = temp_profile_dir("route");
        let (listener, bound_port, token) = match acquire_single_instance_in(
            &profile_dir,
            "SHOW",
            blocked_default_port,
            DEFAULT_LOCAL_HUB_PORT,
        )
        .expect("acquire")
        {
            SingleInstanceOutcome::Acquired { listener, port, token } => (listener, port, token),
            SingleInstanceOutcome::ForwardedToExisting { .. } => panic!("expected Acquired"),
        };
        assert_ne!(bound_port, blocked_default_port);

        let shows = Arc::new(AtomicUsize::new(0));
        let quits = Arc::new(AtomicUsize::new(0));
        let shows_cb = Arc::clone(&shows);
        let quits_cb = Arc::clone(&quits);

        spawn_coalesced_instance_listener(
            listener,
            token,
            move || {
                shows_cb.fetch_add(1, AtomicOrdering::SeqCst);
            },
            move || {
                quits_cb.fetch_add(1, AtomicOrdering::SeqCst);
            },
        );

        // Wrong token must be rejected
        assert!(!send_authenticated_command_to_port(bound_port, "SHOW", "00000000000000000000000000000000"));
        assert_eq!(shows.load(AtomicOrdering::SeqCst), 0);

        // Second launch in the same profile forwards SHOW to recorded port
        let second = acquire_single_instance_in(
            &profile_dir,
            "SHOW",
            blocked_default_port,
            DEFAULT_LOCAL_HUB_PORT,
        )
        .expect("second launch");
        assert!(matches!(
            second,
            SingleInstanceOutcome::ForwardedToExisting { port } if port == bound_port
        ));

        // Wait briefly for coalesced show worker
        for _ in 0..20 {
            if shows.load(AtomicOrdering::SeqCst) > 0 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(shows.load(AtomicOrdering::SeqCst), 1);

        // QUIT routes to recorded port
        assert!(send_single_instance_command_in(&profile_dir, "QUIT", blocked_default_port));
        for _ in 0..20 {
            if quits.load(AtomicOrdering::SeqCst) > 0 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(quits.load(AtomicOrdering::SeqCst), 1);

        drop(blocker);
        let _ = fs::remove_dir_all(&profile_dir);
    }
}
