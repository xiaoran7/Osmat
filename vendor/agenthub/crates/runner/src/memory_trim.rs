//! Periodic idle memory reclamation and OS heap compaction.
//!
//! Keeps long-running `agenthub-runner` daemons at a minimal resident memory
//! footprint by dropping derived/expired caches once no consumer is active and
//! asking the platform allocator to return freed heap pages to the OS.

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

const RECLAIM_INTERVAL: Duration = Duration::from_secs(10);
const USAGE_IDLE_TTL: Duration = Duration::from_secs(20);
const LOCAL_STORE_DECODED_TTL: Duration = Duration::from_secs(10);
const DASHBOARD_IDLE_TTL: Duration = Duration::from_secs(20);

static LAST_RECLAIM: Mutex<Option<Instant>> = Mutex::new(None);

/// Runs an idle memory reclamation sweep if at least `RECLAIM_INTERVAL` has
/// elapsed since the previous sweep.
pub(crate) fn maybe_reclaim_idle_memory() {
    let due = {
        let Ok(mut guard) = LAST_RECLAIM.lock() else {
            return;
        };
        let due = guard.is_none_or(|ts| ts.elapsed() >= RECLAIM_INTERVAL);
        if due {
            *guard = Some(Instant::now());
        }
        due
    };
    if due {
        reclaim_idle_memory();
    }
}

/// Drops idle derived caches across subsystems and compacts the OS allocator.
pub(crate) fn reclaim_idle_memory() {
    let _ = crate::usage_ledger::release_idle_memory(USAGE_IDLE_TTL);
    let _ = crate::remote_host::local_store_scanner::release_idle_decoded_cache(
        LOCAL_STORE_DECODED_TTL,
    );
    crate::conversation::reclaim_conversation_caches();
    crate::collectors::workspace::clear_workspace_idle_caches();
    crate::collectors::clear_claude_idle_caches();
    crate::collectors::meta_disk_cache::clear_all_transcript_meta_ram_caches();
    crate::collectors::antigravity::clear_antigravity_daemon_idle_caches();
    crate::web_server::clear_dashboard_idle_cache(DASHBOARD_IDLE_TTL);
    #[cfg(target_os = "windows")]
    if !crate::tray_menu::is_visible() {
        crate::tray_menu::release_icon_bank();
    }
    #[cfg(not(target_os = "windows"))]
    crate::tray_menu::release_icon_bank();
    trim_os_allocator();
}

/// Coalesces free blocks in the platform heap and releases unused working-set
/// pages back to the operating system.
pub(crate) fn trim_os_allocator() {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::System::{
            Memory::{GetProcessHeap, HeapCompact},
            Threading::{GetCurrentProcess, SetProcessWorkingSetSize},
        };
        // Only compact the serialized default process heap (never enumerate foreign
        // DLL private heaps via GetProcessHeaps, which may be HEAP_NO_SERIALIZE or
        // concurrently destroyed).
        let heap = GetProcessHeap();
        if !heap.is_null() {
            let _ = HeapCompact(heap, 0);
        }
        #[cfg(target_env = "msvc")]
        {
            unsafe extern "C" {
                fn _heapmin() -> i32;
            }
            let _ = _heapmin();
        }
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        let _ = malloc_trim(0);
    }
}
