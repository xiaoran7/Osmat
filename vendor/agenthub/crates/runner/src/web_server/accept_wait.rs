use std::{
    net::TcpListener,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

/// Blocks until `listener` has a pending connection or `timeout` elapses,
/// waking immediately on incoming TCP handshakes instead of sleeping fixed
/// 50ms intervals on `WouldBlock`.
#[cfg(unix)]
pub(crate) fn wait_for_listener_readable(listener: &TcpListener, timeout: Duration) {
    use std::os::fd::AsRawFd;

    let mut pfd = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as libc::c_int;
    // SAFETY: `pfd` points to a valid single-element stack struct for the duration of `poll`.
    unsafe {
        let _ = libc::poll(&mut pfd, 1, timeout_ms);
    }
}

#[cfg(windows)]
pub(crate) fn wait_for_listener_readable(listener: &TcpListener, timeout: Duration) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{POLLRDNORM, WSAPOLLFD, WSAPoll};

    let mut pfd = WSAPOLLFD {
        fd: listener.as_raw_socket() as usize,
        events: POLLRDNORM,
        revents: 0,
    };
    let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as i32;
    // SAFETY: `pfd` points to a valid single-element stack struct for the duration of `WSAPoll`.
    unsafe {
        let _ = WSAPoll(&mut pfd, 1, timeout_ms);
    }
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn wait_for_listener_readable(_listener: &TcpListener, timeout: Duration) {
    thread::sleep(timeout.min(Duration::from_millis(1)));
}

type WebJob = Box<dyn FnOnce() + Send + 'static>;

/// Bounded worker pool for short-lived local console HTTP requests.
///
/// Reuses warm OS threads whenever an idle worker is available (avoiding
/// per-request thread spawn/teardown overhead), and falls back to spawning a
/// dedicated thread if all pooled workers are occupied (e.g. by SSE streams).
pub(crate) struct HttpWorkerPool {
    tx: Option<mpsc::SyncSender<WebJob>>,
    idle_workers: Arc<AtomicUsize>,
    workers: Vec<thread::JoinHandle<()>>,
}

impl HttpWorkerPool {
    pub(crate) fn new(size: usize) -> Self {
        let capacity = size.max(1);
        let (tx, rx) = mpsc::sync_channel::<WebJob>(capacity);
        let rx = Arc::new(Mutex::new(rx));
        let idle_workers = Arc::new(AtomicUsize::new(0));
        let mut workers = Vec::with_capacity(capacity);
        for idx in 0..capacity {
            let worker_rx = Arc::clone(&rx);
            let idle = Arc::clone(&idle_workers);
            if let Ok(handle) = thread::Builder::new()
                .name(format!("agenthub-web-worker-{idx}"))
                .spawn(move || {
                    loop {
                        idle.fetch_add(1, Ordering::AcqRel);
                        let job = {
                            let Ok(guard) = worker_rx.lock() else {
                                idle.fetch_sub(1, Ordering::AcqRel);
                                break;
                            };
                            guard.recv()
                        };
                        idle.fetch_sub(1, Ordering::AcqRel);
                        match job {
                            Ok(task) => task(),
                            Err(_) => break,
                        }
                    }
                })
            {
                workers.push(handle);
            }
        }
        Self {
            tx: Some(tx),
            idle_workers,
            workers,
        }
    }

    pub(crate) fn dispatch(&self, job: impl FnOnce() + Send + 'static) {
        let boxed: WebJob = Box::new(job);
        if self.idle_workers.load(Ordering::Acquire) > 0
            && let Some(ref tx) = self.tx
        {
            match tx.try_send(boxed) {
                Ok(()) => return,
                Err(mpsc::TrySendError::Full(task))
                | Err(mpsc::TrySendError::Disconnected(task)) => {
                    let _ = thread::Builder::new()
                        .name("agenthub-web-burst".into())
                        .spawn(task);
                    return;
                }
            }
        }
        let _ = thread::Builder::new()
            .name("agenthub-web-burst".into())
            .spawn(boxed);
    }
}

impl Drop for HttpWorkerPool {
    fn drop(&mut self) {
        self.tx.take();
        for handle in self.workers.drain(..) {
            let _ = handle.join();
        }
    }
}
