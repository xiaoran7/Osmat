// Author: Tanner
// Osmat v2.6.5 — Per-Launch Hub Auth Token, Graceful WAL Shutdown, Watchdog, Driver Lookup & Desktop Notifications

use crate::host_runtime::{
    ensure_local_hub_online_for_watchdog, generate_csprng_hex_token, is_local_hub_healthy,
};
use crate::power_wake::{global_wake, notify_watchdog_wake, PowerWakeSignal};
use osmat_runner::watchdog::{COOLDOWN_RETRY_SECS, FAST_BACKOFFS_MS, HEALTHY_RESET_SECS};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant};

static HUB_WATCHDOG_STARTED: AtomicBool = AtomicBool::new(false);
static HUB_WATCHDOG_RESET_EPOCH: AtomicU64 = AtomicU64::new(0);

pub(crate) fn reset_hub_watchdog_backoff() {
    HUB_WATCHDOG_RESET_EPOCH.fetch_add(1, Ordering::SeqCst);
    notify_watchdog_wake();
}

pub fn local_hub_api_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(generate_csprng_hex_token).as_str()
}

pub fn local_hub_shutdown_token() -> &'static str {
    static SHUTDOWN_TOKEN: OnceLock<String> = OnceLock::new();
    SHUTDOWN_TOKEN
        .get_or_init(generate_csprng_hex_token)
        .as_str()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HubTokenProbeOutcome {
    Accepted,
    Rejected,
    TransientError,
}

fn parse_http_status_code(raw: &[u8]) -> Option<u16> {
    let text = String::from_utf8_lossy(raw);
    let status_line = text.lines().next()?;
    if !status_line.starts_with("HTTP/1.") {
        return None;
    }
    status_line.split_whitespace().nth(1)?.parse::<u16>().ok()
}

fn http_status_is_200(raw: &[u8]) -> bool {
    parse_http_status_code(raw) == Some(200)
}

/// Probes whether a local hub on `port` accepts `api_token` on a lightweight auth-gated endpoint,
/// distinguishing explicit auth rejection (401/403) from transient I/O, timeout, or 5xx errors.
pub fn probe_local_hub_token(port: u16, api_token: &str, timeout_ms: u64) -> HubTokenProbeOutcome {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return HubTokenProbeOutcome::TransientError;
    };
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));
    let req = format!(
        "GET /v1/sessions?summary=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Osmat-Token: {api_token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return HubTokenProbeOutcome::TransientError;
    }
    let mut buf = Vec::with_capacity(256);
    let _ = (&mut stream).take(512).read_to_end(&mut buf);
    match parse_http_status_code(&buf) {
        Some(200) => HubTokenProbeOutcome::Accepted,
        Some(401 | 403) => HubTokenProbeOutcome::Rejected,
        _ => HubTokenProbeOutcome::TransientError,
    }
}

/// Verifies an existing local hub on `port` accepts `api_token` on a lightweight auth-gated endpoint.
pub fn verify_local_hub_token_accepted(port: u16, api_token: &str, timeout_ms: u64) -> bool {
    probe_local_hub_token(port, api_token, timeout_ms) == HubTokenProbeOutcome::Accepted
}

pub fn resolve_control_mcp(dir: &Path) -> Option<PathBuf> {
    let bundled = [r"hub\osmat-control.mjs", r"resources\hub\osmat-control.mjs"]
        .iter()
        .map(|rel| dir.join(rel))
        .find(|path| path.is_file());
    if cfg!(debug_assertions) && bundled.is_none() {
        return crate::host_runtime::discover_dev_hub_entry(dir)
            .map(|(entry, _)| entry.with_file_name("control-mcp.js"))
            .filter(|path| path.is_file());
    }
    bundled
}

pub fn resolve_win_driver_binary(exe_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(env_bin) = std::env::var_os("OSMAT_WIN_DRIVER_BIN") {
        let p = PathBuf::from(env_bin);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(dir) = exe_dir {
        for rel in [
            "hub\\osmat-win-driver.exe",
            "resources\\hub\\osmat-win-driver.exe",
            "osmat-win-driver.exe",
            "resources\\osmat-win-driver.exe",
        ] {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        let mut cursor = dir.to_path_buf();
        for _ in 0..6 {
            for rel in [
                "target\\release\\osmat-win-driver.exe",
                "target\\debug\\osmat-win-driver.exe",
                "apps\\desktop-win\\target\\release\\osmat-win-driver.exe",
            ] {
                let candidate = cursor.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            if !cursor.pop() {
                break;
            }
        }
    }
    None
}

/// Sends an authenticated loopback shutdown request and confirms HTTP 200 so Node flushes SQLite WAL before FloorJobCage reap.
pub fn request_graceful_hub_shutdown(port: u16, api_token: &str, shutdown_token: &str) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2200)));
    let req = format!(
        "POST /v1/internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Osmat-Token: {api_token}\r\nX-Osmat-Shutdown-Token: {shutdown_token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity(256);
    let _ = (&mut stream).take(512).read_to_end(&mut buf);
    http_status_is_200(&buf)
}

#[derive(Debug, Clone)]
struct HubWatchdogState {
    consecutive_failures: usize,
    healthy_streak: u32,
    healthy_since: Option<Instant>,
    last_seen_epoch: u64,
    in_cooldown: bool,
}

impl HubWatchdogState {
    fn new(initial_epoch: u64) -> Self {
        Self {
            consecutive_failures: 0,
            healthy_streak: 0,
            healthy_since: None,
            last_seen_epoch: initial_epoch,
            in_cooldown: false,
        }
    }

    fn last_seen_epoch(&self) -> u64 {
        self.last_seen_epoch
    }

    fn poll_interval(&self) -> Duration {
        let secs = if self.healthy_streak >= 3 {
            30
        } else if self.healthy_streak >= 1 {
            15
        } else {
            5
        };
        Duration::from_secs(secs)
    }

    fn sync_reset_epoch(&mut self, epoch: u64) -> bool {
        if epoch != self.last_seen_epoch {
            self.last_seen_epoch = epoch;
            self.consecutive_failures = 0;
            self.in_cooldown = false;
            self.healthy_since = None;
            return true;
        }
        false
    }

    fn record_healthy(&mut self, now: Instant) {
        self.healthy_streak = self.healthy_streak.saturating_add(1);
        self.in_cooldown = false;
        let since = *self.healthy_since.get_or_insert(now);
        if now.saturating_duration_since(since) >= Duration::from_secs(HEALTHY_RESET_SECS) {
            self.consecutive_failures = 0;
        }
    }

    fn next_failure_delay(&mut self, epoch: u64) -> Duration {
        self.sync_reset_epoch(epoch);
        self.healthy_streak = 0;
        self.healthy_since = None;
        if self.consecutive_failures < FAST_BACKOFFS_MS.len() {
            let delay = Duration::from_millis(FAST_BACKOFFS_MS[self.consecutive_failures]);
            self.consecutive_failures += 1;
            self.in_cooldown = false;
            return delay;
        }
        self.in_cooldown = true;
        Duration::from_secs(COOLDOWN_RETRY_SECS)
    }
}

fn run_hub_watchdog_loop<P, R>(
    stop_flag: &AtomicBool,
    wake: &PowerWakeSignal,
    reset_epoch: &AtomicU64,
    mut probe_healthy: P,
    mut recover_hub: R,
) where
    P: FnMut() -> bool,
    R: FnMut(),
{
    let mut state = HubWatchdogState::new(reset_epoch.load(Ordering::SeqCst));
    loop {
        if !stop_flag.load(Ordering::SeqCst)
            && reset_epoch.load(Ordering::SeqCst) == state.last_seen_epoch()
        {
            let _ = wake.wait_or_wake(state.poll_interval());
        }
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        state.sync_reset_epoch(reset_epoch.load(Ordering::SeqCst));
        if probe_healthy() {
            state.record_healthy(Instant::now());
            continue;
        }
        let delay = state.next_failure_delay(reset_epoch.load(Ordering::SeqCst));
        if !stop_flag.load(Ordering::SeqCst)
            && reset_epoch.load(Ordering::SeqCst) == state.last_seen_epoch()
        {
            let _ = wake.wait_or_wake(delay);
        }
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        if state.sync_reset_epoch(reset_epoch.load(Ordering::SeqCst)) {
            continue;
        }
        recover_hub();
    }
}

pub fn spawn_hub_watchdog_once(stop_flag: &'static AtomicBool) {
    if HUB_WATCHDOG_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let _ = thread::Builder::new()
        .name("osmat-hub-watchdog".to_string())
        .spawn(move || {
            run_hub_watchdog_loop(
                stop_flag,
                global_wake(),
                &HUB_WATCHDOG_RESET_EPOCH,
                || {
                    is_local_hub_healthy(600)
                        && verify_local_hub_token_accepted(4390, local_hub_api_token(), 600)
                },
                || {
                    let _ = ensure_local_hub_online_for_watchdog();
                },
            );
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn local_hub_tokens_are_distinct_stable_and_hex() {
        let t1 = local_hub_api_token();
        let t2 = local_hub_api_token();
        let s1 = local_hub_shutdown_token();
        let s2 = local_hub_shutdown_token();
        assert_eq!(t1, t2);
        assert_eq!(s1, s2);
        assert_ne!(t1, s1);
        assert_eq!(t1.len(), 32);
        assert_eq!(s1.len(), 32);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(s1.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn graceful_shutdown_sends_both_tokens_and_checks_http_200() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = thread::spawn(move || {
            let (mut conn, _) = listener.accept().expect("accept");
            let mut req_buf = [0u8; 1024];
            let n = conn.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]).to_string();
            let resp = if req.contains("X-Osmat-Token: api123")
                && req.contains("X-Osmat-Shutdown-Token: shut456")
            {
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"
            } else {
                "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
            };
            let _ = conn.write_all(resp.as_bytes());
        });
        assert!(request_graceful_hub_shutdown(port, "api123", "shut456"));
        let _ = handle.join();

        let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind2");
        let port2 = listener2.local_addr().expect("addr2").port();
        let handle2 = thread::spawn(move || {
            let (mut conn, _) = listener2.accept().expect("accept2");
            let mut req_buf = [0u8; 512];
            let _ = conn.read(&mut req_buf);
            let _ = conn.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        });
        assert!(!verify_local_hub_token_accepted(port2, "wrong", 500));
        let _ = handle2.join();
    }

    #[test]
    fn token_probe_distinguishes_accepted_rejected_and_transient_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = thread::spawn(move || {
            for idx in 0..6 {
                let Ok((mut conn, _)) = listener.accept() else {
                    break;
                };
                let mut req_buf = [0u8; 1024];
                let n = conn.read(&mut req_buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&req_buf[..n]);
                assert!(
                    req.starts_with("GET /v1/sessions?summary=1 HTTP/1.1\r\n"),
                    "expected lightweight summary probe, got: {req}"
                );
                match idx {
                    0 => {
                        let _ = conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
                    }
                    1 => {
                        let _ = conn
                            .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
                    }
                    2 => {
                        let _ =
                            conn.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
                    }
                    3 => {
                        let _ = conn.write_all(
                            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
                        );
                    }
                    4 => {
                        thread::sleep(Duration::from_millis(180));
                    }
                    _ => {
                        // Immediate EOF without response
                    }
                }
            }
        });

        assert_eq!(
            probe_local_hub_token(port, "tok", 500),
            HubTokenProbeOutcome::Accepted
        );
        assert_eq!(
            probe_local_hub_token(port, "tok", 500),
            HubTokenProbeOutcome::Rejected
        );
        assert_eq!(
            probe_local_hub_token(port, "tok", 500),
            HubTokenProbeOutcome::Rejected
        );
        assert_eq!(
            probe_local_hub_token(port, "tok", 500),
            HubTokenProbeOutcome::TransientError
        );
        assert_eq!(
            probe_local_hub_token(port, "tok", 80),
            HubTokenProbeOutcome::TransientError
        );
        assert_eq!(
            probe_local_hub_token(port, "tok", 500),
            HubTokenProbeOutcome::TransientError
        );
        let _ = handle.join();
    }

    #[test]
    fn watchdog_wakes_under_100ms_on_power_resume_instead_of_sleeping_30s() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        use std::time::Instant;

        let stop = Arc::new(AtomicBool::new(false));
        let wake = Arc::new(PowerWakeSignal::new(Duration::from_millis(5)));
        let reset_epoch = Arc::new(AtomicU64::new(0));
        let probes = Arc::new(AtomicUsize::new(0));

        let stop_t = Arc::clone(&stop);
        let wake_t = Arc::clone(&wake);
        let reset_epoch_t = Arc::clone(&reset_epoch);
        let probes_t = Arc::clone(&probes);

        let handle = thread::spawn(move || {
            run_hub_watchdog_loop(
                &stop_t,
                &wake_t,
                &reset_epoch_t,
                || {
                    probes_t.fetch_add(1, Ordering::SeqCst);
                    true
                },
                || {},
            );
        });

        for expected in 1..=4 {
            thread::sleep(Duration::from_millis(12));
            let triggered = Instant::now();
            assert!(wake.notify_resume());
            while probes.load(Ordering::SeqCst) < expected {
                assert!(
                    triggered.elapsed() < Duration::from_millis(100),
                    "watchdog did not wake within 100ms on resume #{expected}"
                );
                thread::sleep(Duration::from_millis(2));
            }
        }

        stop.store(true, Ordering::SeqCst);
        let stop_at = Instant::now();
        wake.notify_immediate();
        handle.join().expect("watchdog should exit cleanly");
        assert!(
            stop_at.elapsed() < Duration::from_millis(100),
            "watchdog did not exit within 100ms on stop signal"
        );
    }

    #[test]
    fn watchdog_state_fast_backoff_and_300s_cooldown_progression() {
        let mut state = HubWatchdogState::new(0);
        assert_eq!(state.poll_interval(), Duration::from_secs(5));

        let t0 = Instant::now();
        state.record_healthy(t0);
        assert_eq!(state.poll_interval(), Duration::from_secs(15));
        state.record_healthy(t0 + Duration::from_secs(15));
        assert_eq!(state.poll_interval(), Duration::from_secs(15));
        state.record_healthy(t0 + Duration::from_secs(30));
        assert_eq!(state.poll_interval(), Duration::from_secs(30));

        for &expected_ms in &FAST_BACKOFFS_MS {
            assert_eq!(
                state.next_failure_delay(0),
                Duration::from_millis(expected_ms)
            );
            assert!(!state.in_cooldown);
            assert_eq!(state.poll_interval(), Duration::from_secs(5));
        }

        assert_eq!(
            state.next_failure_delay(0),
            Duration::from_secs(COOLDOWN_RETRY_SECS)
        );
        assert!(state.in_cooldown);
        assert_eq!(
            state.next_failure_delay(0),
            Duration::from_secs(COOLDOWN_RETRY_SECS)
        );
        assert!(state.in_cooldown);
    }

    #[test]
    fn watchdog_state_clears_cooldown_on_recovery_and_resets_after_60s_health() {
        let mut state = HubWatchdogState::new(0);
        for _ in 0..=FAST_BACKOFFS_MS.len() {
            let _ = state.next_failure_delay(0);
        }
        assert!(state.in_cooldown);

        let recovered_at = Instant::now();
        state.record_healthy(recovered_at);
        assert!(!state.in_cooldown);
        assert_eq!(state.consecutive_failures, FAST_BACKOFFS_MS.len());

        // Healthy for 59s is not enough to reset consecutive_failures.
        state.record_healthy(recovered_at + Duration::from_secs(HEALTHY_RESET_SECS - 1));
        assert_eq!(state.consecutive_failures, FAST_BACKOFFS_MS.len());

        // Flapping before 60s re-enters cooldown instead of resetting fast backoff.
        assert_eq!(
            state.next_failure_delay(0),
            Duration::from_secs(COOLDOWN_RETRY_SECS)
        );
        assert!(state.in_cooldown);

        // Sustained health for 60s resets consecutive_failures back to 0.
        let stable_at = recovered_at + Duration::from_secs(70);
        state.record_healthy(stable_at);
        assert!(!state.in_cooldown);
        state.record_healthy(stable_at + Duration::from_secs(HEALTHY_RESET_SECS));
        assert_eq!(state.consecutive_failures, 0);
        assert_eq!(
            state.next_failure_delay(0),
            Duration::from_millis(FAST_BACKOFFS_MS[0])
        );
        assert!(!state.in_cooldown);
    }

    #[test]
    fn watchdog_state_manual_epoch_reset_clears_cooldown_and_backoff_immediately() {
        let mut state = HubWatchdogState::new(3);
        for _ in 0..=FAST_BACKOFFS_MS.len() {
            let _ = state.next_failure_delay(3);
        }
        assert!(state.in_cooldown);
        assert!(!state.sync_reset_epoch(3));

        assert!(state.sync_reset_epoch(4));
        assert!(!state.in_cooldown);
        assert_eq!(state.consecutive_failures, 0);
        assert_eq!(state.last_seen_epoch(), 4);
        assert_eq!(
            state.next_failure_delay(4),
            Duration::from_millis(FAST_BACKOFFS_MS[0])
        );
    }

    #[test]
    fn watchdog_loop_manual_epoch_reset_and_stop_interrupt_backoff_without_stalling() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        let stop = Arc::new(AtomicBool::new(false));
        let wake = Arc::new(PowerWakeSignal::new(Duration::from_millis(5)));
        let reset_epoch = Arc::new(AtomicU64::new(0));
        let probes = Arc::new(AtomicUsize::new(0));
        let recoveries = Arc::new(AtomicUsize::new(0));

        let stop_t = Arc::clone(&stop);
        let wake_t = Arc::clone(&wake);
        let reset_epoch_t = Arc::clone(&reset_epoch);
        let probes_t = Arc::clone(&probes);
        let recoveries_t = Arc::clone(&recoveries);

        let handle = thread::spawn(move || {
            run_hub_watchdog_loop(
                &stop_t,
                &wake_t,
                &reset_epoch_t,
                || {
                    probes_t.fetch_add(1, Ordering::SeqCst);
                    false
                },
                || {
                    recoveries_t.fetch_add(1, Ordering::SeqCst);
                },
            );
        });

        // Wake the initial 5s poll so the loop probes false and enters the 2s backoff wait.
        thread::sleep(Duration::from_millis(15));
        wake.notify_immediate();
        let wait_probe = Instant::now();
        while probes.load(Ordering::SeqCst) < 1 {
            assert!(wait_probe.elapsed() < Duration::from_millis(200));
            thread::sleep(Duration::from_millis(2));
        }

        // Bump reset_epoch during the 2s backoff wait: loop must wake, skip redundant recover_hub, and reset.
        thread::sleep(Duration::from_millis(15));
        reset_epoch.fetch_add(1, Ordering::SeqCst);
        wake.notify_immediate();
        thread::sleep(Duration::from_millis(25));
        assert_eq!(
            recoveries.load(Ordering::SeqCst),
            0,
            "manual epoch reset during backoff wait should skip redundant recover_hub"
        );

        // Stop during poll/backoff wait must exit within 100ms.
        stop.store(true, Ordering::SeqCst);
        let stop_at = Instant::now();
        wake.notify_immediate();
        handle.join().expect("watchdog should exit cleanly");
        assert!(
            stop_at.elapsed() < Duration::from_millis(100),
            "watchdog did not exit within 100ms on stop signal"
        );
    }
}
