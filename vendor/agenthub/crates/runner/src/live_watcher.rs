//! OS-native filesystem watcher for local provider session stores.
//!
//! Replaces timer-only discovery and mirroring lag with immediate event-driven
//! notifications via `FindFirstChangeNotificationW` on Windows and `inotify` on
//! Linux. Any file creation or append inside tracked provider directories bumps
//! the matching provider counter + `fs_change_seq()`, publishes on `crate::live`,
//! and wakes the remote runner loop in <1 ms.

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::Duration,
};

static FS_CHANGE_SEQ: AtomicU64 = AtomicU64::new(0);
static FS_CHANGE_CLAUDE: AtomicU64 = AtomicU64::new(0);
static FS_CHANGE_CODEX: AtomicU64 = AtomicU64::new(0);
static FS_CHANGE_ANTIGRAVITY: AtomicU64 = AtomicU64::new(0);

static WATCHING_CLAUDE: AtomicBool = AtomicBool::new(false);
static WATCHING_CODEX: AtomicBool = AtomicBool::new(false);
static WATCHING_ANTIGRAVITY: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, PartialEq, Eq)]
enum WatchScope {
    All,
    Claude,
    Codex,
    Antigravity,
}

/// Monotonic counter incremented whenever an OS watch observes a file change
/// inside a provider session store.
pub fn fs_change_seq() -> u64 {
    FS_CHANGE_SEQ.load(Ordering::Acquire)
}

pub fn fs_change_seq_claude() -> u64 {
    FS_CHANGE_CLAUDE.load(Ordering::Acquire)
}

pub fn fs_change_seq_codex() -> u64 {
    FS_CHANGE_CODEX.load(Ordering::Acquire)
}

pub fn fs_change_seq_antigravity() -> u64 {
    FS_CHANGE_ANTIGRAVITY.load(Ordering::Acquire)
}

pub fn is_watching_claude() -> bool {
    WATCHING_CLAUDE.load(Ordering::Acquire)
}

pub fn is_watching_codex() -> bool {
    WATCHING_CODEX.load(Ordering::Acquire)
}

pub fn is_watching_antigravity() -> bool {
    WATCHING_ANTIGRAVITY.load(Ordering::Acquire)
}

pub fn is_active() -> bool {
    is_watching_claude() || is_watching_codex() || is_watching_antigravity()
}

/// Signals that Antigravity live daemon status changed (even without a disk write)
/// so `local_store_scanner` and remote `ready` refreshes re-evaluate promptly.
pub(crate) fn mark_antigravity_live_change() {
    FS_CHANGE_ANTIGRAVITY.fetch_add(1, Ordering::Release);
    FS_CHANGE_SEQ.fetch_add(1, Ordering::Release);
}

#[cfg(any(target_os = "linux", windows))]
fn update_watching_flags(claude: bool, codex: bool, ag: bool) {
    WATCHING_CLAUDE.store(claude, Ordering::Release);
    WATCHING_CODEX.store(codex, Ordering::Release);
    WATCHING_ANTIGRAVITY.store(ag, Ordering::Release);
}

#[cfg(any(target_os = "linux", windows))]
fn mark_fs_change_scoped(scope: WatchScope) {
    match scope {
        WatchScope::All => {
            FS_CHANGE_CLAUDE.fetch_add(1, Ordering::Release);
            FS_CHANGE_CODEX.fetch_add(1, Ordering::Release);
            FS_CHANGE_ANTIGRAVITY.fetch_add(1, Ordering::Release);
        }
        WatchScope::Claude => {
            FS_CHANGE_CLAUDE.fetch_add(1, Ordering::Release);
        }
        WatchScope::Codex => {
            FS_CHANGE_CODEX.fetch_add(1, Ordering::Release);
        }
        WatchScope::Antigravity => {
            FS_CHANGE_ANTIGRAVITY.fetch_add(1, Ordering::Release);
        }
    }
    FS_CHANGE_SEQ.fetch_add(1, Ordering::Release);
    crate::live::publish();
    crate::remote_host::wake::notify();
}

#[cfg(test)]
pub(crate) fn bump_for_test() {
    FS_CHANGE_CLAUDE.fetch_add(1, Ordering::Release);
    FS_CHANGE_CODEX.fetch_add(1, Ordering::Release);
    FS_CHANGE_ANTIGRAVITY.fetch_add(1, Ordering::Release);
    FS_CHANGE_SEQ.fetch_add(1, Ordering::Release);
}

#[cfg(any(target_os = "linux", windows))]
fn watched_session_roots() -> Vec<(PathBuf, WatchScope)> {
    let mut roots: Vec<(PathBuf, WatchScope)> = Vec::new();
    let mut push_dir = |path: PathBuf, scope: WatchScope| {
        if path.is_dir() && !roots.iter().any(|(existing, _)| existing == &path) {
            roots.push((path, scope));
        }
    };
    if let Some(home) = crate::collectors::home_dir() {
        for codex_home in crate::usage_ledger::codex_homes(&home) {
            push_dir(codex_home.join("sessions"), WatchScope::Codex);
            push_dir(codex_home.join("archived_sessions"), WatchScope::Codex);
        }
        push_dir(home.join(".claude").join("projects"), WatchScope::Claude);
        push_dir(
            home.join(".gemini").join("antigravity").join("brain"),
            WatchScope::Antigravity,
        );
        push_dir(
            home.join(".gemini")
                .join("antigravity")
                .join("conversations"),
            WatchScope::Antigravity,
        );
    }
    if let Ok(config_dir) = crate::collectors::discover_claude_config_dir() {
        push_dir(config_dir.join("projects"), WatchScope::Claude);
    }
    for (config_dir, _) in crate::usage_ledger::claude_transcript_roots() {
        push_dir(config_dir.join("projects"), WatchScope::Claude);
    }
    for ag_home in crate::collectors::antigravity::discover_antigravity_homes() {
        push_dir(ag_home.join("brain"), WatchScope::Antigravity);
        push_dir(ag_home.join("conversations"), WatchScope::Antigravity);
    }
    roots
}

/// Starts the background OS directory watcher thread bound to `stop`.
pub fn start(stop: Arc<AtomicBool>) {
    if cfg!(test) {
        return;
    }
    let _ = thread::Builder::new()
        .name("agenthub-fs-watcher".into())
        .stack_size(512 * 1024)
        .spawn(move || run_watcher(stop));
}

#[cfg(target_os = "linux")]
fn run_watcher(stop: Arc<AtomicBool>) {
    use std::{
        collections::HashMap, ffi::CString, os::unix::ffi::OsStrExt, path::Path, time::Instant,
    };

    const MAX_WATCHES: usize = 512;
    const RESCAN_INTERVAL: Duration = Duration::from_secs(60);

    fn add_recursive_watches(
        fd: i32,
        dir: &Path,
        scope: WatchScope,
        depth: usize,
        watched_paths: &mut HashMap<PathBuf, i32>,
        wd_scopes: &mut HashMap<i32, WatchScope>,
    ) -> bool {
        if depth > 4 || watched_paths.len() >= MAX_WATCHES {
            return false;
        }
        let mut added = false;
        if !watched_paths.contains_key(dir) {
            let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
                return false;
            };
            let mask = libc::IN_MODIFY
                | libc::IN_CREATE
                | libc::IN_MOVED_TO
                | libc::IN_CLOSE_WRITE
                | libc::IN_DELETE;
            // SAFETY: `fd` is a valid inotify descriptor and `c_path` is NUL-terminated.
            let wd = unsafe { libc::inotify_add_watch(fd, c_path.as_ptr(), mask) };
            if wd < 0 {
                return false;
            }
            watched_paths.insert(dir.to_path_buf(), wd);
            wd_scopes.insert(wd, scope);
            added = true;
        }
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                if watched_paths.len() >= MAX_WATCHES {
                    break;
                }
                let path = entry.path();
                if path.is_dir() {
                    added |= add_recursive_watches(
                        fd,
                        &path,
                        scope,
                        depth + 1,
                        watched_paths,
                        wd_scopes,
                    );
                }
            }
        }
        added
    }

    let sync_flags = |wd_scopes: &HashMap<i32, WatchScope>| {
        let mut cl = false;
        let mut cx = false;
        let mut ag = false;
        for &scope in wd_scopes.values() {
            match scope {
                WatchScope::Claude => cl = true,
                WatchScope::Codex => cx = true,
                WatchScope::Antigravity => ag = true,
                WatchScope::All => {
                    cl = true;
                    cx = true;
                    ag = true;
                }
            }
        }
        update_watching_flags(cl, cx, ag);
    };

    // SAFETY: `inotify_init1` with standard flags has no preconditions.
    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    if fd < 0 {
        update_watching_flags(false, false, false);
        return;
    }
    let mut watched_paths: HashMap<PathBuf, i32> = HashMap::new();
    let mut wd_scopes: HashMap<i32, WatchScope> = HashMap::new();
    for (root, scope) in watched_session_roots() {
        add_recursive_watches(fd, &root, scope, 0, &mut watched_paths, &mut wd_scopes);
    }
    sync_flags(&wd_scopes);
    let mut last_rescan = Instant::now();
    let mut buf = [0u8; 8192];

    while !stop.load(Ordering::Relaxed) {
        if last_rescan.elapsed() >= RESCAN_INTERVAL {
            last_rescan = Instant::now();
            for (root, scope) in watched_session_roots() {
                if add_recursive_watches(fd, &root, scope, 0, &mut watched_paths, &mut wd_scopes) {
                    mark_fs_change_scoped(scope);
                }
            }
            sync_flags(&wd_scopes);
        }
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: `pfd` points to a single valid `pollfd` struct.
        let rc = unsafe { libc::poll(&mut pfd, 1, 500) };
        if rc <= 0 {
            continue;
        }
        let mut saw_claude = false;
        let mut saw_codex = false;
        let mut saw_ag = false;
        let mut saw_all = false;
        let mut saw_dir_create = false;
        let mut saw_ignored = false;
        loop {
            // SAFETY: reading from valid non-blocking inotify `fd` into `buf`.
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
            let mut offset = 0usize;
            let total = n as usize;
            let hdr_size = std::mem::size_of::<libc::inotify_event>();
            while offset + hdr_size <= total {
                // SAFETY: `offset + hdr_size <= total`; unaligned read avoids UB.
                let ev: libc::inotify_event =
                    unsafe { std::ptr::read_unaligned(buf.as_ptr().add(offset).cast()) };
                let step = hdr_size.saturating_add(ev.len as usize);
                if (ev.mask & libc::IN_IGNORED) != 0 {
                    wd_scopes.remove(&ev.wd);
                    watched_paths.retain(|_, w| *w != ev.wd);
                    saw_ignored = true;
                } else {
                    match wd_scopes.get(&ev.wd).copied().unwrap_or(WatchScope::All) {
                        WatchScope::Claude => saw_claude = true,
                        WatchScope::Codex => saw_codex = true,
                        WatchScope::Antigravity => saw_ag = true,
                        WatchScope::All => saw_all = true,
                    }
                    if (ev.mask & libc::IN_ISDIR) != 0
                        && (ev.mask & (libc::IN_CREATE | libc::IN_MOVED_TO)) != 0
                    {
                        saw_dir_create = true;
                    }
                }
                if step == 0 {
                    break;
                }
                offset = offset.saturating_add(step);
            }
        }
        if saw_dir_create {
            for (root, scope) in watched_session_roots() {
                add_recursive_watches(fd, &root, scope, 0, &mut watched_paths, &mut wd_scopes);
            }
        }
        if saw_dir_create || saw_ignored {
            sync_flags(&wd_scopes);
        }
        if saw_all || saw_claude || saw_codex || saw_ag {
            thread::sleep(Duration::from_millis(15));
            if saw_all {
                mark_fs_change_scoped(WatchScope::All);
            } else {
                if saw_claude {
                    mark_fs_change_scoped(WatchScope::Claude);
                }
                if saw_codex {
                    mark_fs_change_scoped(WatchScope::Codex);
                }
                if saw_ag {
                    mark_fs_change_scoped(WatchScope::Antigravity);
                }
            }
        }
    }
    update_watching_flags(false, false, false);
    // SAFETY: `fd` is owned by this watcher thread and closed once on exit.
    unsafe {
        libc::close(fd);
    }
}

#[cfg(windows)]
fn run_watcher(stop: Arc<AtomicBool>) {
    use std::{os::windows::ffi::OsStrExt, time::Instant};
    use windows_sys::Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Storage::FileSystem::{
            FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
            FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FindCloseChangeNotification,
            FindFirstChangeNotificationW, FindNextChangeNotification,
        },
        System::Threading::{WaitForMultipleObjects, WaitForSingleObject},
    };

    const RESCAN_INTERVAL: Duration = Duration::from_secs(60);
    let filter = FILE_NOTIFY_CHANGE_FILE_NAME
        | FILE_NOTIFY_CHANGE_DIR_NAME
        | FILE_NOTIFY_CHANGE_SIZE
        | FILE_NOTIFY_CHANGE_LAST_WRITE;

    let open_watches = || -> Vec<(PathBuf, WatchScope, HANDLE)> {
        let mut out = Vec::new();
        for (root, scope) in watched_session_roots() {
            let wide: Vec<u16> = root
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            // SAFETY: `wide` is NUL-terminated UTF-16 and `bWatchSubtree = 1`.
            let handle = unsafe { FindFirstChangeNotificationW(wide.as_ptr(), 1, filter) };
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                out.push((root, scope, handle));
            }
        }
        let cl = out
            .iter()
            .any(|(_, s, _)| matches!(s, WatchScope::Claude | WatchScope::All));
        let cx = out
            .iter()
            .any(|(_, s, _)| matches!(s, WatchScope::Codex | WatchScope::All));
        let ag = out
            .iter()
            .any(|(_, s, _)| matches!(s, WatchScope::Antigravity | WatchScope::All));
        update_watching_flags(cl, cx, ag);
        out
    };

    let close_watches = |watches: &mut Vec<(PathBuf, WatchScope, HANDLE)>| {
        for (_, _, h) in watches.drain(..) {
            // SAFETY: each handle was returned by `FindFirstChangeNotificationW`.
            unsafe {
                FindCloseChangeNotification(h);
            }
        }
        update_watching_flags(false, false, false);
    };

    let mut watches = open_watches();
    let mut last_rescan = Instant::now();

    while !stop.load(Ordering::Relaxed) {
        if watches.is_empty() {
            thread::sleep(Duration::from_millis(500));
            if last_rescan.elapsed() >= RESCAN_INTERVAL {
                last_rescan = Instant::now();
                watches = open_watches();
                for (_, scope, _) in &watches {
                    mark_fs_change_scoped(*scope);
                }
            }
            continue;
        }
        if last_rescan.elapsed() >= RESCAN_INTERVAL {
            last_rescan = Instant::now();
            let desired = watched_session_roots();
            let new_scopes: Vec<WatchScope> = desired
                .iter()
                .filter(|(p, _)| !watches.iter().any(|(w, _, _)| w == p))
                .map(|(_, s)| *s)
                .collect();
            if !new_scopes.is_empty() {
                close_watches(&mut watches);
                watches = open_watches();
                for scope in new_scopes {
                    mark_fs_change_scoped(scope);
                }
                if watches.is_empty() {
                    continue;
                }
            }
        }
        let handles: Vec<HANDLE> = watches.iter().map(|(_, _, h)| *h).collect();
        let count = handles.len().min(64) as u32;
        // SAFETY: `handles` holds `count` valid change-notification handles.
        let wait = unsafe { WaitForMultipleObjects(count, handles.as_ptr(), 0, 500) };
        if wait == WAIT_TIMEOUT {
            continue;
        }
        let idx = wait.wrapping_sub(WAIT_OBJECT_0) as usize;
        if idx < count as usize {
            let mut saw_claude = false;
            let mut saw_codex = false;
            let mut saw_ag = false;
            let mut saw_all = false;
            let mut need_reopen = false;

            let mut note_scope = |scope: WatchScope| match scope {
                WatchScope::Claude => saw_claude = true,
                WatchScope::Codex => saw_codex = true,
                WatchScope::Antigravity => saw_ag = true,
                WatchScope::All => saw_all = true,
            };

            note_scope(watches[idx].1);
            // SAFETY: `handles[idx]` is a valid change-notification handle.
            if unsafe { FindNextChangeNotification(handles[idx]) } == 0 {
                need_reopen = true;
            }
            // Drain all other signaled handles non-blockingly so lower-indexed active
            // providers (e.g. Codex) can never starve higher-indexed ones (Claude/AG).
            for (j, &h) in handles.iter().take(count as usize).enumerate() {
                if j == idx {
                    continue;
                }
                // SAFETY: `h` is a valid change-notification handle.
                if unsafe { WaitForSingleObject(h, 0) } == WAIT_OBJECT_0 {
                    note_scope(watches[j].1);
                    if unsafe { FindNextChangeNotification(h) } == 0 {
                        need_reopen = true;
                    }
                }
            }
            if need_reopen {
                close_watches(&mut watches);
                watches = open_watches();
            }
            thread::sleep(Duration::from_millis(15));
            if saw_all {
                mark_fs_change_scoped(WatchScope::All);
            } else {
                if saw_claude {
                    mark_fs_change_scoped(WatchScope::Claude);
                }
                if saw_codex {
                    mark_fs_change_scoped(WatchScope::Codex);
                }
                if saw_ag {
                    mark_fs_change_scoped(WatchScope::Antigravity);
                }
            }
        } else {
            thread::sleep(Duration::from_millis(100));
        }
    }
    close_watches(&mut watches);
}

#[cfg(not(any(target_os = "linux", windows)))]
fn run_watcher(stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(500));
    }
}
