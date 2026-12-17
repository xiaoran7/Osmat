use super::*;

pub(crate) fn is_loopback_or_private_v4(v4: std::net::Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
}

pub(crate) fn is_loopback_or_private_host(host: Option<&str>) -> bool {
    let Some(host_str) = host else {
        return false;
    };
    let trimmed = host_str.trim();
    let unwrapped = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    if unwrapped.is_empty() {
        return false;
    }
    if let Ok(ip) = unwrapped.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => is_loopback_or_private_v4(v4),
            std::net::IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                let is_ula = (seg0 & 0xfe00) == 0xfc00;
                let is_link_local = (seg0 & 0xffc0) == 0xfe80;
                v6.is_loopback()
                    || is_ula
                    || is_link_local
                    || v6.to_ipv4_mapped().is_some_and(is_loopback_or_private_v4)
            }
        };
    }
    let lower = unwrapped.to_ascii_lowercase();
    lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".ts.net")
        || lower.ends_with(".local")
        || (!lower.contains('.') && !lower.contains(':'))
}

pub(crate) fn validate_server(server: &str) -> Result<String> {
    let mut normalized = server.trim().to_string();
    if let Some(stripped) = normalized.strip_prefix("http://") {
        normalized = format!("ws://{stripped}");
    } else if let Some(stripped) = normalized.strip_prefix("https://") {
        normalized = format!("wss://{stripped}");
    }
    let mut url = url::Url::parse(&normalized)?;
    if !matches!(url.scheme(), "ws" | "wss")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        bail!("invalid_remote_url");
    }
    if url.path() == "/" || url.path().is_empty() {
        url.set_path("/v3/remote/ws");
    }
    if url.scheme() == "ws" && !is_loopback_or_private_host(url.host_str()) {
        bail!("remote_tls_required");
    }
    if url.path() != "/v3/remote/ws" {
        bail!("remote_url_path_required");
    }
    Ok(url.to_string())
}

pub(crate) type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

pub(crate) fn connect_with_timeout(
    url_str: &str,
    timeout: Duration,
    stopped: &AtomicBool,
) -> Result<Socket> {
    use std::net::ToSocketAddrs;
    if stopped.load(Ordering::Acquire) {
        bail!("remote_stopped");
    }
    let deadline = Instant::now() + timeout;
    let parsed = url::Url::parse(url_str)?;
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("missing_remote_host"))?;
    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs: Vec<_> = (host, port).to_socket_addrs()?.collect();
    if addrs.is_empty() {
        bail!("remote_dns_empty");
    }
    let mut last_err = None;
    let mut tcp = None;
    for addr in addrs {
        if stopped.load(Ordering::Acquire) {
            bail!("remote_stopped");
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            bail!("remote_connect_timeout");
        };
        let step_timeout = remaining.min(Duration::from_secs(4));
        match TcpStream::connect_timeout(&addr, step_timeout) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let stream = match tcp {
        Some(s) => s,
        None => {
            return Err(last_err
                .map(Into::into)
                .unwrap_or_else(|| anyhow::anyhow!("remote_connect_failed")));
        }
    };
    if stopped.load(Ordering::Acquire) {
        bail!("remote_stopped");
    }
    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
        bail!("remote_connect_timeout");
    };
    let _ = stream.set_nodelay(true);
    configure_tcp_keepalive(&stream);
    stream.set_read_timeout(Some(remaining))?;
    stream.set_write_timeout(Some(
        Duration::from_secs(15).min(remaining.max(Duration::from_millis(1))),
    ))?;
    let ws_config = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(16 * 1024 * 1024))
        .max_frame_size(Some(4 * 1024 * 1024));
    let (socket, _) = tungstenite::client_tls_with_config(url_str, stream, Some(ws_config), None)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(socket)
}

pub(crate) fn probe_endpoint_reachable(url_str: &str, timeout: Duration) -> bool {
    use std::net::ToSocketAddrs;
    let Ok(parsed) = url::Url::parse(url_str) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let port = parsed.port_or_known_default().unwrap_or(443);
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    let deadline = Instant::now() + timeout;
    for addr in addrs {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        if TcpStream::connect_timeout(&addr, remaining.min(Duration::from_secs(2))).is_ok() {
            return true;
        }
    }
    false
}

pub(crate) fn set_timeouts(socket: &mut Socket, read: Duration) -> Result<()> {
    let stream = match socket.get_mut() {
        MaybeTlsStream::Plain(stream) => stream,
        MaybeTlsStream::Rustls(stream) => &mut stream.sock,
        _ => bail!("unsupported_remote_tls"),
    };
    stream.set_read_timeout(Some(read))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;
    Ok(())
}

pub(crate) fn underlying_tcp(socket: &Socket) -> Option<&TcpStream> {
    match socket.get_ref() {
        MaybeTlsStream::Plain(stream) => Some(stream),
        MaybeTlsStream::Rustls(stream) => Some(&stream.sock),
        _ => None,
    }
}

pub(crate) fn set_nonblocking(socket: &mut Socket, nonblocking: bool) -> Result<()> {
    let stream = match socket.get_mut() {
        MaybeTlsStream::Plain(stream) => stream,
        MaybeTlsStream::Rustls(stream) => &mut stream.sock,
        _ => bail!("unsupported_remote_tls"),
    };
    stream.set_nonblocking(nonblocking)?;
    Ok(())
}

pub(crate) fn send(socket: &mut Socket, value: Value) -> Result<usize> {
    let text = value.to_string();
    let len = text.len();
    socket.send(Message::Text(text.into()))?;
    Ok(len)
}

pub(crate) fn queue_write(socket: &mut Socket, value: Value) -> Result<usize> {
    let text = value.to_string();
    let len = text.len();
    socket.write(Message::Text(text.into()))?;
    Ok(len)
}

pub(crate) fn flush_socket(socket: &mut Socket) -> Result<()> {
    socket.flush()?;
    Ok(())
}

/// Enables OS-level TCP keepalive probes (20s idle, 5s interval) so half-open
/// NAT / TUN / proxy blackholes surface quickly instead of stalling silently.
#[cfg(unix)]
fn configure_tcp_keepalive(stream: &TcpStream) {
    use std::os::fd::AsRawFd;
    let fd = stream.as_raw_fd();
    let one: libc::c_int = 1;
    unsafe {
        let _ = libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_KEEPALIVE,
            (&raw const one).cast::<libc::c_void>(),
            std::mem::size_of_val(&one) as libc::socklen_t,
        );
        #[cfg(target_os = "linux")]
        {
            let idle: libc::c_int = 20;
            let interval: libc::c_int = 5;
            let count: libc::c_int = 3;
            let _ = libc::setsockopt(
                fd,
                libc::IPPROTO_TCP,
                libc::TCP_KEEPIDLE,
                (&raw const idle).cast::<libc::c_void>(),
                std::mem::size_of_val(&idle) as libc::socklen_t,
            );
            let _ = libc::setsockopt(
                fd,
                libc::IPPROTO_TCP,
                libc::TCP_KEEPINTVL,
                (&raw const interval).cast::<libc::c_void>(),
                std::mem::size_of_val(&interval) as libc::socklen_t,
            );
            let _ = libc::setsockopt(
                fd,
                libc::IPPROTO_TCP,
                libc::TCP_KEEPCNT,
                (&raw const count).cast::<libc::c_void>(),
                std::mem::size_of_val(&count) as libc::socklen_t,
            );
        }
    }
}

#[cfg(windows)]
fn configure_tcp_keepalive(stream: &TcpStream) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        SIO_KEEPALIVE_VALS, SOCKET, WSAIoctl, tcp_keepalive,
    };
    let sock = stream.as_raw_socket() as SOCKET;
    let keepalive = tcp_keepalive {
        onoff: 1,
        keepalivetime: 20_000,
        keepaliveinterval: 5_000,
    };
    let mut returned: u32 = 0;
    unsafe {
        let _ = WSAIoctl(
            sock,
            SIO_KEEPALIVE_VALS,
            (&raw const keepalive).cast::<std::ffi::c_void>(),
            std::mem::size_of_val(&keepalive) as u32,
            std::ptr::null_mut(),
            0,
            &raw mut returned,
            std::ptr::null_mut(),
            None,
        );
    }
}

#[cfg(not(any(unix, windows)))]
fn configure_tcp_keepalive(_stream: &TcpStream) {}

pub(crate) fn receive_with_deadline(
    socket: &mut Socket,
    deadline: Instant,
    stopped: &AtomicBool,
) -> Result<Value> {
    loop {
        if stopped.load(Ordering::Acquire) {
            bail!("remote_stopped");
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            bail!("remote_handshake_timeout");
        };
        set_timeouts(socket, remaining.min(Duration::from_millis(250)))?;
        match socket.read() {
            Ok(Message::Text(text)) => return Ok(serde_json::from_str(text.as_str())?),
            Ok(Message::Close(_)) => bail!("remote_closed"),
            Ok(_) => {}
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(error) => return Err(error.into()),
        }
    }
}
