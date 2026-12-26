// Author: Tanner
// Bounded pipe collector with Win32 CancelSynchronousIo teardown for FloorJobCage.

use std::ffi::c_void;
use std::io::{self, Read};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE};
use windows::Win32::System::Threading::{GetCurrentProcess, GetCurrentThread};
use windows::Win32::System::IO::CancelSynchronousIo;

const CANCEL_SETTLE_TIMEOUT_MS: u64 = 50;
const CANCEL_RETRY_INTERVAL_MS: u64 = 10;

fn duplicate_current_thread_handle() -> Option<HANDLE> {
    unsafe {
        let mut dup = HANDLE::default();
        let proc = GetCurrentProcess();
        let thread = GetCurrentThread();
        if DuplicateHandle(
            proc,
            thread,
            proc,
            &mut dup,
            0,
            false,
            DUPLICATE_SAME_ACCESS,
        )
        .is_ok()
            && !dup.is_invalid()
        {
            Some(dup)
        } else {
            None
        }
    }
}

pub(crate) fn read_bounded_and_drain_into<R: Read, F: FnMut(&[u8]) -> bool>(
    mut reader: R,
    limit: usize,
    mut on_bytes: F,
) {
    let mut captured = 0usize;
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = limit.saturating_sub(captured);
                let take = n.min(remaining);
                if !on_bytes(&chunk[..take]) {
                    break;
                }
                captured += take;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

struct PipeState {
    buf: Vec<u8>,
    finished: bool,
    abandoned: bool,
    thread_handle: Option<usize>,
}

pub(crate) struct PipeCollector {
    shared: Arc<(Mutex<PipeState>, Condvar)>,
}

impl PipeCollector {
    pub(crate) fn spawn<R: Read + Send + 'static>(pipe: Option<R>, limit: usize) -> Self {
        let Some(reader) = pipe else {
            return Self {
                shared: Arc::new((
                    Mutex::new(PipeState {
                        buf: Vec::new(),
                        finished: true,
                        abandoned: false,
                        thread_handle: None,
                    }),
                    Condvar::new(),
                )),
            };
        };
        let shared = Arc::new((
            Mutex::new(PipeState {
                buf: Vec::new(),
                finished: false,
                abandoned: false,
                thread_handle: None,
            }),
            Condvar::new(),
        ));
        let bg = Arc::clone(&shared);
        thread::spawn(move || {
            let dup_handle = duplicate_current_thread_handle();
            {
                let (lock, cvar) = &*bg;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                if state.abandoned {
                    state.finished = true;
                    cvar.notify_all();
                    drop(state);
                    drop(reader);
                    if let Some(h) = dup_handle {
                        unsafe {
                            let _ = CloseHandle(h);
                        }
                    }
                    return;
                }
                state.thread_handle = dup_handle.map(|h| h.0 as usize);
            }

            read_bounded_and_drain_into(reader, limit, |bytes| {
                let (lock, _) = &*bg;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                if state.abandoned {
                    return false;
                }
                if !bytes.is_empty() {
                    state.buf.extend_from_slice(bytes);
                }
                true
            });

            let handle_to_close = {
                let (lock, cvar) = &*bg;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                state.finished = true;
                cvar.notify_all();
                state.thread_handle.take()
            };
            if let Some(raw) = handle_to_close {
                unsafe {
                    let _ = CloseHandle(HANDLE(raw as *mut c_void));
                }
            }
        });
        Self { shared }
    }

    pub(crate) fn collect_until(self, deadline: Instant) -> String {
        let (lock, cvar) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !state.finished {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if rem.is_zero() {
                break;
            }
            let (guard, wait_res) = cvar
                .wait_timeout(state, rem)
                .unwrap_or_else(|e| e.into_inner());
            state = guard;
            if wait_res.timed_out() {
                break;
            }
        }
        let bytes = std::mem::take(&mut state.buf);
        if !state.finished {
            state.abandoned = true;
            cancel_and_settle(cvar, state);
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

impl Drop for PipeCollector {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        if !state.abandoned {
            state.buf.clear();
            state.buf.shrink_to_fit();
            if !state.finished {
                state.abandoned = true;
                cancel_and_settle(cvar, state);
            }
        }
    }
}

fn cancel_and_settle<'a>(cvar: &Condvar, mut state: std::sync::MutexGuard<'a, PipeState>) {
    let settle_deadline = Instant::now() + Duration::from_millis(CANCEL_SETTLE_TIMEOUT_MS);
    loop {
        if let Some(raw) = state.thread_handle {
            unsafe {
                let _ = CancelSynchronousIo(HANDLE(raw as *mut c_void));
            }
        }
        if state.finished {
            break;
        }
        let Some(rem) = settle_deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if rem.is_zero() {
            break;
        }
        let wait_step = rem.min(Duration::from_millis(CANCEL_RETRY_INTERVAL_MS));
        let (guard, _) = cvar
            .wait_timeout(state, wait_step)
            .unwrap_or_else(|e| e.into_inner());
        state = guard;
        if state.finished {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn read_bounded_and_drain<R: Read>(r: R, limit: u64) -> String {
        let mut buf = Vec::new();
        read_bounded_and_drain_into(r, limit.min(usize::MAX as u64) as usize, |bytes| {
            buf.extend_from_slice(bytes);
            true
        });
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[test]
    fn read_bounded_and_drain_prevents_broken_pipe_above_limit() {
        let (mut reader, mut writer) = io::pipe().expect("io::pipe");
        let writer_thread = thread::spawn(move || {
            let chunk = vec![b'x'; 64 * 1024];
            // Write 2.5 MiB (> 2 MiB cap) and assert zero BrokenPipe errors.
            for _ in 0..40 {
                writer.write_all(&chunk).expect("pipe write must not EPIPE");
            }
        });
        let captured = read_bounded_and_drain(&mut reader, 2 * 1024 * 1024);
        writer_thread.join().expect("writer thread join");
        assert_eq!(captured.len(), 2 * 1024 * 1024);
    }

    #[test]
    fn bounded_pipe_collector_cancels_blocked_read_and_releases_buffer_after_deadline() {
        let (reader, mut writer) = io::pipe().expect("io::pipe");
        let collector = PipeCollector::spawn(Some(reader), 1024);
        let shared = Arc::clone(&collector.shared);
        writer
            .write_all(b"partial output before hang")
            .expect("write partial output");
        writer.flush().expect("flush partial output");

        let started = Instant::now();
        let captured = collector.collect_until(started + Duration::from_millis(120));
        let elapsed = started.elapsed();

        assert_eq!(captured, "partial output before hang");
        assert!(
            elapsed < Duration::from_millis(1_000),
            "collect_until must return promptly after deadline, took {elapsed:?}"
        );

        let (lock, _) = &*shared;
        let state = lock.lock().unwrap_or_else(|e| e.into_inner());
        assert!(state.abandoned, "timed-out collector must mark abandoned");
        assert!(
            state.buf.is_empty(),
            "timed-out collector must release internal buffer"
        );
        assert!(
            state.finished,
            "CancelSynchronousIo must terminate blocked reader thread"
        );
        assert!(
            state.thread_handle.is_none(),
            "reader thread handle must be closed on exit"
        );
        drop(state);
        drop(writer);
    }
}
