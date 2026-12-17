use super::*;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

static INITIAL_WALK_QUEUED: AtomicBool = AtomicBool::new(false);
static REMOTE_REFRESH_QUEUED: AtomicBool = AtomicBool::new(false);
static ACTIVE_LEDGER_QUERIES: AtomicUsize = AtomicUsize::new(0);
static LAST_QUERY_MONOTONIC_MS: AtomicU64 = AtomicU64::new(0);

const REMOTE_LEDGER_TTL: Duration = Duration::from_secs(60);
const REMOTE_BG_REFRESH_AFTER: Duration = Duration::from_secs(15);

fn monotonic_now_ms() -> u64 {
    static PROCESS_EPOCH: OnceLock<Instant> = OnceLock::new();
    let epoch = PROCESS_EPOCH.get_or_init(Instant::now);
    // Offset by 1 so 0 unambiguously means "never queried".
    (epoch.elapsed().as_millis() as u64).saturating_add(1)
}

pub(crate) fn touch_last_query() {
    LAST_QUERY_MONOTONIC_MS.store(monotonic_now_ms(), Ordering::Release);
}

/// Returns `true` when any usage consumer queried the ledger within `within`.
pub(crate) fn has_recent_usage_query(within: Duration) -> bool {
    let last = LAST_QUERY_MONOTONIC_MS.load(Ordering::Acquire);
    if last == 0 {
        return false;
    }
    let now = monotonic_now_ms();
    let elapsed_ms = now.saturating_sub(last);
    elapsed_ms < within.as_millis().min(u64::MAX as u128) as u64
}

/// RAII guard pinning active usage-ledger queries so `release_idle_memory` can
/// never race with an in-flight walk/digest and poison cached rollups.
pub(crate) struct ActiveQueryGuard;

impl ActiveQueryGuard {
    pub(crate) fn enter() -> Self {
        ACTIVE_LEDGER_QUERIES.fetch_add(1, Ordering::AcqRel);
        touch_last_query();
        Self
    }
}

impl Drop for ActiveQueryGuard {
    fn drop(&mut self) {
        touch_last_query();
        ACTIVE_LEDGER_QUERIES.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Warms the usage ledger and common summary periods (`7d`, `today`) on a
/// background thread so remote clients get an immediate cache hit instead of
/// waiting for a cold directory walk.
pub(crate) fn prepare_remote_usage() -> bool {
    touch_last_query();
    if ledger_cache()
        .try_read()
        .is_ok_and(|cache| cache.walked_at.is_some())
    {
        return true;
    }
    if INITIAL_WALK_QUEUED.swap(true, Ordering::AcqRel) {
        return false;
    }
    let started = std::thread::Builder::new()
        .name("usage-index-warmup".into())
        .stack_size(1024 * 1024)
        .spawn(|| {
            struct ResetQueued;
            impl Drop for ResetQueued {
                fn drop(&mut self) {
                    INITIAL_WALK_QUEUED.store(false, Ordering::Release);
                }
            }

            let _reset = ResetQueued;
            let _query = ActiveQueryGuard::enter();
            let changed = walk_stores_if_needed(false);
            let _ = digest_cached_inner(Period::Days(7), 0, false);
            let _ = digest_cached_inner(Period::Today, 0, false);
            let _ = digest_cached_inner(Period::Days(30), 0, false);
            let _ = digest_cached_inner(Period::All, 0, false);
            if changed {
                crate::live::publish();
            }
        });
    if started.is_err() {
        INITIAL_WALK_QUEUED.store(false, Ordering::Release);
    }
    false
}

fn spawn_remote_background_refresh() {
    if REMOTE_REFRESH_QUEUED.swap(true, Ordering::AcqRel) {
        return;
    }
    let started = std::thread::Builder::new()
        .name("usage-remote-refresh".into())
        .stack_size(1024 * 1024)
        .spawn(|| {
            struct ResetRefresh;
            impl Drop for ResetRefresh {
                fn drop(&mut self) {
                    REMOTE_REFRESH_QUEUED.store(false, Ordering::Release);
                }
            }

            let _reset = ResetRefresh;
            let _query = ActiveQueryGuard::enter();
            if walk_stores_if_needed(true) {
                let _ = digest_cached_inner(Period::Days(7), 0, false);
                let _ = digest_cached_inner(Period::Today, 0, false);
                let _ = digest_cached_inner(Period::Days(30), 0, false);
                let _ = digest_cached_inner(Period::All, 0, false);
                crate::live::publish();
            }
        });
    if started.is_err() {
        REMOTE_REFRESH_QUEUED.store(false, Ordering::Release);
    }
}

/// Fast remote-insights query path: serves warm digests without blocking on
/// disk re-walks while refreshing in the background once past
/// [`REMOTE_BG_REFRESH_AFTER`].
pub(crate) fn digest_cached_remote(
    period: Period,
    recent_limit: usize,
    force: bool,
) -> (u64, Arc<LedgerDigest>) {
    let _query = ActiveQueryGuard::enter();
    if force {
        return digest_cached_with_force(period, recent_limit, true);
    }
    let age = ledger_cache()
        .read()
        .ok()
        .and_then(|guard| guard.walked_at.map(|t| t.elapsed()));
    if let Some(elapsed) = age
        && elapsed < REMOTE_LEDGER_TTL
    {
        if elapsed >= REMOTE_BG_REFRESH_AFTER {
            spawn_remote_background_refresh();
        }
        return digest_cached_inner(period, recent_limit, false);
    }
    digest_cached_with_force(period, recent_limit, false)
}

/// Drops derived usage rollups, digests, heatmaps, and cold-archived path tables
/// once no usage consumer has queried the ledger for `idle_for`.
///
/// The cold index remains safely persisted in `~/.agenthub/usage_index.db` and
/// reloads transparently on the next usage request.
pub(crate) fn release_idle_memory(idle_for: Duration) -> bool {
    if ACTIVE_LEDGER_QUERIES.load(Ordering::Acquire) > 0 || has_recent_usage_query(idle_for) {
        return false;
    }
    let Ok(_walk) = LEDGER_WALK.try_lock() else {
        return false;
    };
    if ACTIVE_LEDGER_QUERIES.load(Ordering::Acquire) > 0 || has_recent_usage_query(idle_for) {
        return false;
    }
    let mut released = false;
    if let Ok(mut guard) = ledger_cache().write() {
        if !guard.dirty_db_removals.is_empty() {
            return false;
        }
        if guard.cold_rollup.take().is_some() {
            released = true;
        }
        if guard.heat_cache.take().is_some() {
            released = true;
        }
        if !guard.digests.is_empty() || guard.digests.capacity() > 0 {
            guard.digests = HashMap::new();
            released = true;
        }
        guard.records_weak = std::sync::Weak::new();
        let has_evictable_cold = guard.walked_at.is_some()
            || !guard.cold_manifest.is_empty()
            || !guard.magpie_gateway.is_empty()
            || guard
                .files
                .values()
                .any(|s| s.cold_archived || s.calls.is_empty())
            || guard.codex.values().any(|(_, h)| h.calls.is_empty())
            || guard.other_files.values().any(|(_, r)| r.is_empty());
        if has_evictable_cold && active_index_db_path().is_some_and(|p| p.is_file()) {
            // Keep only hot unspilled files; cold stubs reload from SQLite on demand.
            guard
                .files
                .retain(|_, s| !s.cold_archived && !s.calls.is_empty());
            guard.codex.retain(|_, (_, h)| !h.calls.is_empty());
            guard.other_files.retain(|_, (_, r)| !r.is_empty());
            guard.magpie_gateway = HashMap::new();
            guard.cold_manifest = HashMap::new();
            guard.cold_loaded = false;
            guard.cold_max_t = None;
            guard.walked_at = None;
            guard.last_walk_fs_seq = 0;
            guard.cache_epoch = guard.cache_epoch.wrapping_add(1);
            if guard.files.is_empty() {
                guard.files = HashMap::new();
            } else {
                guard.files.shrink_to_fit();
            }
            if guard.codex.is_empty() {
                guard.codex = HashMap::new();
            } else {
                guard.codex.shrink_to_fit();
            }
            if guard.other_files.is_empty() {
                guard.other_files = HashMap::new();
            } else {
                guard.other_files.shrink_to_fit();
            }
            released = true;
        }
    }
    if released {
        prune_interner();
    }
    released
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_idle_memory_drops_derived_digests_and_rollups_when_idle() {
        let _lock = super::super::tests::TEST_MUTEX
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        LAST_QUERY_MONOTONIC_MS.store(0, Ordering::Release);
        {
            let mut guard = ledger_cache().write().unwrap();
            guard.digests.insert(
                ("today", 0, "2026-12-06".to_owned()),
                Arc::new(LedgerDigest::default()),
            );
            guard.cold_rollup = Some(Arc::new(ColdRollupSnapshot::default()));
        }
        assert!(release_idle_memory(Duration::ZERO));
        let guard = ledger_cache().read().unwrap();
        assert!(guard.digests.is_empty());
        assert!(guard.cold_rollup.is_none());
    }

    #[test]
    fn release_idle_memory_skips_while_query_guard_is_active() {
        let _lock = super::super::tests::TEST_MUTEX
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _active = ActiveQueryGuard::enter();
        {
            let mut guard = ledger_cache().write().unwrap();
            guard.digests.insert(
                ("today", 0, "2026-12-06".to_owned()),
                Arc::new(LedgerDigest::default()),
            );
        }
        assert!(!release_idle_memory(Duration::ZERO));
        let guard = ledger_cache().read().unwrap();
        assert!(!guard.digests.is_empty());
    }
}
