//! Event-driven socket/channel multiplexer for the Runner WebSocket loop.
//!
//! Replaces fixed `4ms`/`20ms` blocking `socket.read()` timeouts with an OS
//! `poll` / `WSAPoll` wait on `[ws_tcp_socket, wake_pipe]`, so outbound frames
//! (`command_ack`, `receipt`, `event`, `insights_result`, `fs_result`) and
//! inbound Gateway commands both wake `network_loop` in ~15–50 microseconds.

use std::{
    net::TcpStream,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

/// Cloneable wakeup handle held by `remote_runner` (and workers) to wake
/// `network_loop` immediately whenever an outbound frame is enqueued.
#[derive(Clone, Default)]
pub(crate) struct NetWaker {
    inner: Option<Arc<WakeWriteEnd>>,
}

impl NetWaker {
    pub(crate) fn wake(&self) {
        if let Some(ref inner) = self.inner {
            inner.wake();
        }
    }
}

/// Receiver side owned exclusively by `network_loop`.
pub(crate) struct NetWakeReceiver {
    inner: Option<WakeReadEnd>,
}

impl NetWakeReceiver {
    pub(crate) fn disabled() -> Self {
        Self { inner: None }
    }

    /// Returns `true` if a wakeup was armed since the last drain, clearing the
    /// armed flag and draining the underlying pipe/socket.
    pub(crate) fn consume_armed(&self) -> bool {
        match self.inner {
            Some(ref inner) => inner.consume_armed(),
            None => false,
        }
    }

    /// Blocks until `socket` is readable, a wakeup arrives, or `timeout` elapses.
    pub(crate) fn wait_readable_or_wake(&self, socket: &TcpStream, timeout: Duration) {
        if let Some(ref inner) = self.inner {
            inner.wait_readable_or_wake(socket, timeout);
        } else {
            wait_socket_only(socket, timeout.min(Duration::from_millis(4)));
        }
    }
}

pub(crate) fn net_wake_pair() -> (NetWaker, NetWakeReceiver) {
    match create_platform_pair() {
        Some((w, r)) => (
            NetWaker {
                inner: Some(Arc::new(w)),
            },
            NetWakeReceiver { inner: Some(r) },
        ),
        None => (NetWaker::default(), NetWakeReceiver::disabled()),
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    pub(super) struct WakeWriteEnd {
        fd: OwnedFd,
        armed: Arc<AtomicBool>,
    }

    pub(super) struct WakeReadEnd {
        fd: OwnedFd,
        armed: Arc<AtomicBool>,
    }

    fn set_nonblock_cloexec(fd: libc::c_int) -> bool {
        unsafe {
            let fl = libc::fcntl(fd, libc::F_GETFL);
            if fl < 0 || libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK) < 0 {
                return false;
            }
            let fd_flags = libc::fcntl(fd, libc::F_GETFD);
            if fd_flags < 0 || libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC) < 0 {
                return false;
            }
        }
        true
    }

    pub(super) fn create_platform_pair() -> Option<(WakeWriteEnd, WakeReadEnd)> {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: `fds` is a valid 2-element array for `pipe(2)`.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return None;
        }
        // SAFETY: `pipe(2)` succeeded and returned two freshly owned file descriptors.
        let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
        if !set_nonblock_cloexec(read_fd.as_raw_fd()) || !set_nonblock_cloexec(write_fd.as_raw_fd())
        {
            return None;
        }
        let armed = Arc::new(AtomicBool::new(false));
        Some((
            WakeWriteEnd {
                fd: write_fd,
                armed: Arc::clone(&armed),
            },
            WakeReadEnd { fd: read_fd, armed },
        ))
    }

    impl WakeWriteEnd {
        pub(super) fn wake(&self) {
            if !self.armed.swap(true, Ordering::SeqCst) {
                let byte: u8 = 1;
                // SAFETY: non-blocking 1-byte write to owned pipe fd.
                unsafe {
                    let _ = libc::write(self.fd.as_raw_fd(), (&raw const byte).cast(), 1);
                }
            }
        }
    }

    impl WakeReadEnd {
        fn drain_pipe(&self) {
            let mut buf = [0u8; 64];
            loop {
                // SAFETY: non-blocking drain of owned pipe fd.
                let n =
                    unsafe { libc::read(self.fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
                if n <= 0 {
                    break;
                }
            }
        }

        pub(super) fn consume_armed(&self) -> bool {
            if self.armed.swap(false, Ordering::SeqCst) {
                self.drain_pipe();
                true
            } else {
                false
            }
        }

        pub(super) fn wait_readable_or_wake(&self, socket: &TcpStream, timeout: Duration) {
            let mut pfds = [
                libc::pollfd {
                    fd: socket.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: self.fd.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as libc::c_int;
            // SAFETY: `pfds` points to 2 valid `pollfd` entries for the duration of `poll`.
            let rc = unsafe { libc::poll(pfds.as_mut_ptr(), 2, timeout_ms) };
            if rc > 0 && (pfds[1].revents & libc::POLLIN) != 0 {
                self.armed.store(false, Ordering::SeqCst);
                self.drain_pipe();
            }
        }
    }

    pub(super) fn wait_socket_only(socket: &TcpStream, timeout: Duration) {
        let mut pfd = libc::pollfd {
            fd: socket.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as libc::c_int;
        // SAFETY: `pfd` points to a valid `pollfd` struct.
        unsafe {
            let _ = libc::poll(&mut pfd, 1, timeout_ms);
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        os::windows::io::AsRawSocket,
        sync::Mutex,
    };
    use windows_sys::Win32::Networking::WinSock::{POLLRDNORM, WSAPOLLFD, WSAPoll};

    pub(super) struct WakeWriteEnd {
        stream: Mutex<TcpStream>,
        armed: Arc<AtomicBool>,
    }

    pub(super) struct WakeReadEnd {
        stream: Mutex<TcpStream>,
        armed: Arc<AtomicBool>,
    }

    pub(super) fn create_platform_pair() -> Option<(WakeWriteEnd, WakeReadEnd)> {
        let listener = TcpListener::bind("127.0.0.1:0").ok()?;
        let addr = listener.local_addr().ok()?;
        let writer = TcpStream::connect_timeout(&addr, Duration::from_secs(1)).ok()?;
        let (reader, _) = listener.accept().ok()?;
        let _ = writer.set_nodelay(true);
        let _ = reader.set_nodelay(true);
        writer.set_nonblocking(true).ok()?;
        reader.set_nonblocking(true).ok()?;
        let armed = Arc::new(AtomicBool::new(false));
        Some((
            WakeWriteEnd {
                stream: Mutex::new(writer),
                armed: Arc::clone(&armed),
            },
            WakeReadEnd {
                stream: Mutex::new(reader),
                armed,
            },
        ))
    }

    impl WakeWriteEnd {
        pub(super) fn wake(&self) {
            if !self.armed.swap(true, Ordering::SeqCst)
                && let Ok(mut guard) = self.stream.lock()
            {
                let _ = guard.write(&[1u8]);
            }
        }
    }

    impl WakeReadEnd {
        fn drain_socket(&self) {
            if let Ok(mut guard) = self.stream.lock() {
                let mut buf = [0u8; 64];
                loop {
                    match guard.read(&mut buf) {
                        Ok(n) if n > 0 => continue,
                        _ => break,
                    }
                }
            }
        }

        pub(super) fn consume_armed(&self) -> bool {
            if self.armed.swap(false, Ordering::SeqCst) {
                self.drain_socket();
                true
            } else {
                false
            }
        }

        pub(super) fn wait_readable_or_wake(&self, socket: &TcpStream, timeout: Duration) {
            let wake_raw = match self.stream.lock() {
                Ok(guard) => guard.as_raw_socket() as usize,
                Err(_) => return,
            };
            let mut pfds = [
                WSAPOLLFD {
                    fd: socket.as_raw_socket() as usize,
                    events: POLLRDNORM,
                    revents: 0,
                },
                WSAPOLLFD {
                    fd: wake_raw,
                    events: POLLRDNORM,
                    revents: 0,
                },
            ];
            let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as i32;
            // SAFETY: `pfds` holds 2 valid `WSAPOLLFD` entries for the duration of `WSAPoll`.
            let rc = unsafe { WSAPoll(pfds.as_mut_ptr(), 2, timeout_ms) };
            if rc > 0 && (pfds[1].revents & POLLRDNORM) != 0 {
                self.armed.store(false, Ordering::SeqCst);
                self.drain_socket();
            }
        }
    }

    pub(super) fn wait_socket_only(socket: &TcpStream, timeout: Duration) {
        let mut pfd = WSAPOLLFD {
            fd: socket.as_raw_socket() as usize,
            events: POLLRDNORM,
            revents: 0,
        };
        let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as i32;
        // SAFETY: `pfd` holds 1 valid `WSAPOLLFD` entry.
        unsafe {
            let _ = WSAPoll(&mut pfd, 1, timeout_ms);
        }
    }
}

#[cfg(not(any(unix, windows)))]
mod platform {
    use super::*;

    pub(super) struct WakeWriteEnd;
    pub(super) struct WakeReadEnd;

    pub(super) fn create_platform_pair() -> Option<(WakeWriteEnd, WakeReadEnd)> {
        None
    }

    impl WakeWriteEnd {
        pub(super) fn wake(&self) {}
    }

    impl WakeReadEnd {
        pub(super) fn consume_armed(&self) -> bool {
            false
        }

        pub(super) fn wait_readable_or_wake(&self, _socket: &TcpStream, timeout: Duration) {
            std::thread::sleep(timeout.min(Duration::from_millis(2)));
        }
    }

    pub(super) fn wait_socket_only(_socket: &TcpStream, timeout: Duration) {
        std::thread::sleep(timeout.min(Duration::from_millis(2)));
    }
}

use platform::{WakeReadEnd, WakeWriteEnd, create_platform_pair, wait_socket_only};

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::time::Instant;

    #[test]
    fn net_waker_interrupts_long_poll_immediately() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let client = TcpStream::connect(addr).expect("connect");
        let (_server, _) = listener.accept().expect("accept");
        client.set_nonblocking(true).expect("nonblocking");

        let (waker, receiver) = net_wake_pair();
        let wake_clone = waker.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            wake_clone.wake();
        });

        let start = Instant::now();
        receiver.wait_readable_or_wake(&client, Duration::from_secs(5));
        let elapsed = start.elapsed();
        handle.join().expect("join");
        assert!(
            elapsed < Duration::from_millis(500),
            "expected immediate wake, took {elapsed:?}"
        );
    }
}
