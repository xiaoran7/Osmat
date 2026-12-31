use super::*;
use std::sync::Mutex;

pub(crate) static LEDGER_WALK: Mutex<()> = Mutex::new(());

/// One file's calls, kept across walks: a store this size should not be
/// re-read because one unrelated transcript grew.
#[derive(Debug, Default)]
pub(crate) struct LedgerCache {
    /// When the store was last walked.
    pub(crate) walked_at: Option<Instant>,
    /// Monotonically bumped only when underlying records actually change.
    pub(crate) generation: u64,
    /// Whether `usage_index.db` metadata has been loaded for this cache epoch.
    pub(crate) cold_loaded: bool,
    /// File fingerprints backed by SQLite cold storage (`usage_index.db`).
    pub(crate) cold_manifest: HashMap<PathBuf, IndexedFileMeta>,
    /// Maximum timestamp across cold archived files (`None` when none contain calls).
    pub(crate) cold_max_t: Option<i64>,
    /// Cold paths invalidated on disk and awaiting deletion from `usage_index.db`.
    pub(crate) dirty_db_removals: HashSet<PathBuf>,
    /// Each Claude / Claude Desktop transcript file's incremental byte-offset state.
    pub(crate) files: HashMap<PathBuf, TranscriptState>,
    /// Each Codex rollout's fingerprint and the per-call records it held.
    pub(crate) codex: HashMap<PathBuf, (FileMark, CodexCallHistory)>,
    /// Antigravity transcript caches keyed by file path.
    pub(crate) other_files: HashMap<PathBuf, (FileMark, Vec<LedgerRecord>)>,
    /// Magpie gateway `usage.jsonl` caches keyed by file path.
    pub(crate) magpie_gateway: HashMap<PathBuf, (FileMark, Vec<LedgerRecord>)>,
    /// Validated sanitized usage records ingested from active external plugins,
    /// keyed by `plugin_id` and kept strictly separate from `magpie_gateway`.
    pub(crate) plugin_usage: HashMap<String, Vec<LedgerRecord>>,
    /// Non-retaining handle to the last full-ledger merge while active callers borrow it.
    pub(crate) records_weak: std::sync::Weak<Vec<LedgerRecord>>,
    /// Memoised 53-week heatmap keyed by `local_day` for the current generation.
    pub(crate) heat_cache: Option<(String, Vec<DayPoint>)>,
    /// Memoised digests keyed by `(period, limit, local_day)` for the current generation.
    pub(crate) digests: HashMap<(&'static str, usize, String), Arc<LedgerDigest>>,
    /// Immutable RAM rollup of `usage_index.db` cold files (survives hot appends!).
    pub(crate) cold_rollup: Option<Arc<ColdRollupSnapshot>>,
    /// `live_watcher::fs_change_seq()` observed at the last full transcript walk.
    pub(crate) last_walk_fs_seq: u64,
    /// Monotonic counter incremented when idle eviction drops cold/gateway state,
    /// preventing concurrent queries from persisting partial digests.
    pub(crate) cache_epoch: u64,
}

impl LedgerCache {
    pub(crate) fn recompute_cold_max_t(&mut self) {
        self.cold_max_t = self.cold_manifest.values().filter_map(|m| m.max_t).max();
    }

    pub(crate) fn mark_cold_path_dirty(&mut self, path: &Path) {
        if self.cold_manifest.remove(path).is_some() {
            self.dirty_db_removals.insert(path.to_path_buf());
            self.cold_rollup = None;
            self.recompute_cold_max_t();
        }
    }

    pub(crate) fn remove_missing_cold_paths(
        &mut self,
        source: &str,
        live: &HashSet<&Path>,
    ) -> bool {
        let missing: Vec<PathBuf> = self
            .cold_manifest
            .iter()
            .filter(|(p, meta)| meta.source == source && !live.contains(p.as_path()))
            .map(|(p, _)| p.clone())
            .collect();
        if !missing.is_empty() {
            for p in missing {
                self.cold_manifest.remove(&p);
                self.dirty_db_removals.insert(p);
            }
            self.cold_rollup = None;
            self.recompute_cold_max_t();
            return true;
        }
        false
    }
}

pub(crate) fn ledger_cache() -> &'static RwLock<LedgerCache> {
    static CACHE: OnceLock<RwLock<LedgerCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(LedgerCache::default()))
}

/// How long a walk is reused when nobody forces it.
///
/// The scan pass that drives the console calls [`refresh_change`] once per
/// tick, which walks the stores without this gate and is what keeps the
/// ledger on the same clock as the session list. The gate only bounds work
/// done by a request that arrives between ticks.
const LEDGER_TTL: Duration = Duration::from_millis(1200);

/// Drops the memoised walk and file-backed transcript caches. A session moved
/// to the trash is still on disk at its old path in the cache until the next
/// park, and the fingerprint of a path that no longer exists never matches,
/// so the calls of a deleted conversation would otherwise stay in the ledger
/// for its TTL.
///
/// Push-ingested `plugin_usage` records survive transcript cache resets and
/// are cleared only on explicit source switches or [`clear_plugin_usage_records`].
/// `generation` and `cache_epoch` advance monotonically so concurrent queries
/// cannot persist stale derived caches across the reset.
pub fn forget_transcripts() {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    if let Ok(mut guard) = ledger_cache().write() {
        let plugin_usage = std::mem::take(&mut guard.plugin_usage);
        let generation = guard.generation.wrapping_add(1).max(1);
        let cache_epoch = guard.cache_epoch.wrapping_add(1);
        *guard = LedgerCache {
            plugin_usage,
            generation,
            cache_epoch,
            ..LedgerCache::default()
        };
    }
    prune_interner();
}

/// Queries the live file size and change/modification timestamp directly from
/// the OS file control block (port of Magpie's `statLogFile` in
/// `internal/usage/log_change_windows.go`).
///
/// On Windows NTFS, `std::fs::metadata(path)` (`GetFileAttributesExW`) and
/// `DirEntry::metadata()` (`FindNextFileW`) read the parent directory index
/// entry, whose size and `LastWriteTime` stay frozen for 30+ minutes while an
/// agent process holds the `.jsonl` file handle open for appending. Opening
/// a handle with `FILE_READ_ATTRIBUTES` and querying `GetFileInformationByHandleEx`
/// (`FileBasicInfo`) reads the live kernel FCB `ChangeTime` and size immediately.
#[cfg(windows)]
pub(crate) fn live_file_mark(path: &Path) -> Option<(u64, i64)> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FileBasicInfo, GetFileInformationByHandleEx,
        GetFileSizeEx, OPEN_EXISTING,
    };

    #[repr(C)]
    struct WinFileBasicInfo {
        creation_time: i64,
        last_access_time: i64,
        last_write_time: i64,
        change_time: i64,
        file_attributes: u32,
        _pad: u32,
    }

    fn filetime_to_unix_ms(ft: i64) -> i64 {
        if ft <= 0 {
            0
        } else {
            (ft / 10_000).saturating_sub(11_644_473_600_000)
        }
    }

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );
        if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
            let mut size: i64 = 0;
            let size_ok = GetFileSizeEx(handle, &mut size) != 0 && size >= 0;
            let mut basic: WinFileBasicInfo = std::mem::zeroed();
            let basic_ok = GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&raw mut basic).cast(),
                std::mem::size_of::<WinFileBasicInfo>() as u32,
            ) != 0;
            CloseHandle(handle);
            if size_ok && basic_ok {
                if (basic.file_attributes & 0x10) != 0 {
                    return None;
                }
                let stamp_ms = filetime_to_unix_ms(basic.change_time)
                    .max(filetime_to_unix_ms(basic.last_write_time));
                return Some((size as u64, stamp_ms));
            }
        }
    }

    if let Ok(file) = fs::File::open(path)
        && let Ok(meta) = file.metadata()
        && meta.is_file()
    {
        let mut mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        unsafe {
            let mut basic: WinFileBasicInfo = std::mem::zeroed();
            if GetFileInformationByHandleEx(
                file.as_raw_handle() as HANDLE,
                FileBasicInfo,
                (&raw mut basic).cast(),
                std::mem::size_of::<WinFileBasicInfo>() as u32,
            ) != 0
            {
                mtime = mtime
                    .max(filetime_to_unix_ms(basic.change_time))
                    .max(filetime_to_unix_ms(basic.last_write_time));
            }
        }
        return Some((meta.len(), mtime));
    }

    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

#[cfg(not(windows))]
pub(crate) fn live_file_mark(path: &Path) -> Option<(u64, i64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

/// Walks incremental stores if stale or `force`, bumps `generation`, clears stale
/// digests, spills eligible cold files to SQLite, and returns `true` if data changed.
pub(crate) fn walk_stores_if_needed(force: bool) -> bool {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    let cur_fs_seq = crate::live_watcher::fs_change_seq();
    if !force
        && let Ok(guard) = ledger_cache().read()
        && let Some(at) = guard.walked_at
    {
        if at.elapsed() < LEDGER_TTL
            && (guard.magpie_gateway.is_empty() || !is_magpie_ledger_disabled())
        {
            return false;
        }
        // When OS directory watchers are active and report zero changes inside
        // provider session trees, avoid re-statting thousands of `.jsonl` files.
        if cur_fs_seq > 0
            && cur_fs_seq == guard.last_walk_fs_seq
            && at.elapsed() < Duration::from_secs(30)
            && guard.dirty_db_removals.is_empty()
        {
            drop(guard);
            let magpie_changed = home_dir()
                .is_some_and(|home| update_magpie_gateway_calls(&home, &active_routed_providers()));
            if !magpie_changed {
                if let Ok(mut w) = ledger_cache().write() {
                    w.walked_at = Some(Instant::now());
                }
                return false;
            }
            if let Ok(mut w) = ledger_cache().write() {
                w.walked_at = Some(Instant::now());
                w.generation = w.generation.wrapping_add(1).max(1);
                w.heat_cache = None;
                w.digests.clear();
                w.records_weak = std::sync::Weak::new();
            }
            return true;
        }
    }

    ensure_cold_manifest_loaded();
    let routed = active_routed_providers();
    let claude_changed = update_claude_calls(&routed);
    let other_changed = update_other_agent_calls(&routed);
    let any_changed = claude_changed || other_changed;

    let (first_walk, has_dirty_removals) = ledger_cache()
        .read()
        .map(|g| (g.walked_at.is_none(), !g.dirty_db_removals.is_empty()))
        .unwrap_or((true, false));

    if !any_changed && !first_walk && !has_dirty_removals {
        if let Ok(mut guard) = ledger_cache().write() {
            guard.walked_at = Some(Instant::now());
            guard.last_walk_fs_seq = cur_fs_seq;
        }
        return false;
    }

    compact_and_spill_cold();

    if let Ok(mut guard) = ledger_cache().write() {
        guard.walked_at = Some(Instant::now());
        guard.last_walk_fs_seq = cur_fs_seq;
        if any_changed {
            guard.generation = guard.generation.wrapping_add(1).max(1);
            guard.heat_cache = None;
            guard.digests.clear();
            guard.records_weak = std::sync::Weak::new();
        } else {
            guard.generation = guard.generation.max(1);
        }
    }
    if any_changed || first_walk {
        prune_interner();
    }
    any_changed || first_walk
}

/// Assembles, deduplicates, and retry-marks records with `t >= min_since_ms`.
/// Hot-window queries skip cloning cold history and avoid touching `usage_index.db`
/// unless cold archived files overlap `[min_since_ms, now]`.
/// Returns `(records, cold_ok)` where `cold_ok` is `false` if a needed cold DB read failed.
pub(crate) fn collect_windowed_records(min_since_ms: i64) -> (Vec<LedgerRecord>, bool) {
    let mut records = Vec::new();
    let mut gateway_candidates = Vec::new();
    let mut need_cold_db = false;
    let mut hot_paths = HashSet::new();

    if let Ok(guard) = ledger_cache().read() {
        need_cold_db = !guard.cold_manifest.is_empty()
            && (min_since_ms == i64::MIN
                || guard.cold_max_t.is_some_and(|max_t| min_since_ms <= max_t));

        if need_cold_db {
            // Never resurrect invalidated/deleted sessions whose SQLite removal is still pending.
            hot_paths.extend(guard.dirty_db_removals.iter().cloned());
        }

        for (path, state) in &guard.files {
            if state.cold_archived {
                continue;
            }
            if need_cold_db {
                hot_paths.insert(path.clone());
            }
            records.extend(state.calls.iter().filter(|r| r.t >= min_since_ms).cloned());
        }
        for (path, (_, history)) in &guard.codex {
            let recs = &history.calls;
            if recs.is_empty() && guard.cold_manifest.contains_key(path) {
                continue;
            }
            if need_cold_db {
                hot_paths.insert(path.clone());
            }
            records.extend(recs.iter().filter(|r| r.t >= min_since_ms).cloned());
        }
        for (path, (_, recs)) in &guard.other_files {
            if recs.is_empty() && guard.cold_manifest.contains_key(path) {
                continue;
            }
            if need_cold_db {
                hot_paths.insert(path.clone());
            }
            records.extend(recs.iter().filter(|r| r.t >= min_since_ms).cloned());
        }
        if is_builtin_magpie_enabled() {
            for (_, recs) in guard.magpie_gateway.values() {
                gateway_candidates.extend(recs.iter().filter(|r| r.t >= min_since_ms).cloned());
            }
        } else if magpie_usage_source() == MagpieUsageSource::Plugin {
            for recs in guard.plugin_usage.values() {
                gateway_candidates.extend(recs.iter().filter(|r| r.t >= min_since_ms).cloned());
            }
        }
    }

    let mut cold_ok = true;
    if need_cold_db {
        if let Some(db_path) = active_index_db_path()
            && db_path.is_file()
        {
            match UsageIndexDb::open_read_only(&db_path)
                .and_then(|db| db.query_records_since(min_since_ms, &hot_paths))
            {
                Ok(cold) => records.extend(cold),
                Err(_) => cold_ok = false,
            }
        } else {
            cold_ok = false;
        }
    }

    // Fold in Magpie gateway records (`usage.jsonl`) that were not already
    // captured in a local session file (port of Magpie's `gatewayMatches`).
    records.extend(filter_unmatched_gateway_records(
        &records,
        gateway_candidates,
        true,
    ));

    records.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut records);
    mark_retries(&mut records);
    (records, cold_ok)
}

fn claude_records_arc_with_status(force: bool) -> (Arc<Vec<LedgerRecord>>, bool) {
    let _query = ActiveQueryGuard::enter();
    walk_stores_if_needed(force);
    let (gen_before, epoch_before) = if let Ok(guard) = ledger_cache().read() {
        if let Some(hit) = guard.records_weak.upgrade() {
            return (hit, true);
        }
        (guard.generation, guard.cache_epoch)
    } else {
        (0, 0)
    };

    let (records, cold_ok) = collect_windowed_records(i64::MIN);
    let merged = Arc::new(records);
    if let Ok(mut guard) = ledger_cache().write() {
        if cold_ok && guard.generation == gen_before && guard.cache_epoch == epoch_before {
            guard.records_weak = Arc::downgrade(&merged);
        }
    }
    prune_interner();
    (merged, cold_ok)
}

/// Walks every usage store now and reports whether anything changed.
///
/// The scan pass calls this once per tick, after the session stores were
/// refreshed, so the usage page and the session list move together: a
/// notification is only published when both saw the same new data.
pub fn refresh_change() -> bool {
    let before = ledger_cache()
        .read()
        .map(|guard| guard.generation)
        .unwrap_or(0);
    walk_stores_if_needed(true);
    let after = ledger_cache()
        .read()
        .map(|guard| guard.generation)
        .unwrap_or(0);
    after != before
}

/// Reports whether the local transcript and SQLite stores have been walked at least once.
pub fn is_ledger_warm() -> bool {
    ledger_cache()
        .read()
        .map(|guard| guard.walked_at.is_some())
        .unwrap_or(false)
}

/// Returns `(generation, Arc<LedgerDigest>)`, reusing the memoised digest when
/// no underlying transcript or SQLite row changed within the current local day.
pub fn digest_cached(period: Period, recent_limit: usize) -> (u64, Arc<LedgerDigest>) {
    digest_cached_with_force(period, recent_limit, false)
}

/// Like [`digest_cached`], with `force = true` bypassing `LEDGER_TTL` so a
/// manual refresh immediately tail-reads any newly written transcript lines.
pub fn digest_cached_with_force(
    period: Period,
    recent_limit: usize,
    force: bool,
) -> (u64, Arc<LedgerDigest>) {
    let _query = ActiveQueryGuard::enter();
    walk_stores_if_needed(force);
    digest_cached_inner(period, recent_limit, false)
}

pub(crate) fn digest_cached_inner(
    period: Period,
    recent_limit: usize,
    walk_if_needed: bool,
) -> (u64, Arc<LedgerDigest>) {
    let _query = ActiveQueryGuard::enter();
    let needs_cold_rewalk =
        walk_if_needed || ledger_cache().read().is_ok_and(|g| g.walked_at.is_none());
    if needs_cold_rewalk {
        walk_stores_if_needed(false);
    }
    let now_ms = chrono::Local::now().timestamp_millis();
    let today = local_day(now_ms);
    let key = (period.key(), recent_limit, today.clone());

    let (gen_before, epoch_before, cached_all, cached_heat, has_cold, cached_rollup) =
        if let Ok(guard) = ledger_cache().read() {
            if let Some(hit) = guard.digests.get(&key) {
                return (guard.generation.max(1), Arc::clone(hit));
            }
            let heat = guard
                .heat_cache
                .as_ref()
                .filter(|(d, _)| d == &today)
                .map(|(_, h)| h.clone());
            (
                guard.generation,
                guard.cache_epoch,
                guard.records_weak.upgrade(),
                heat,
                !guard.cold_manifest.is_empty(),
                guard.cold_rollup.clone(),
            )
        } else {
            (0, 0, None, None, false, None)
        };

    let (built, heat_to_store, cacheable) = if let Some(all_records) = cached_all {
        let need_heat = cached_heat.is_none();
        let d = digest::digest_with_heat(&all_records, period, recent_limit, cached_heat);
        let heat = need_heat.then(|| d.heat.clone());
        (Arc::new(d), heat, true)
    } else if has_cold {
        // Sub-millisecond cold rollup path: never re-scan 250k+ cold SQLite rows!
        let (hot_records, exclude_hot, dirty_empty, gateway_cold_ok) = collect_hot_only_records();
        let (cold_opt, cold_ok) = load_or_use_cold_rollup(cached_rollup, &exclude_hot, dirty_empty);
        let cold_recent = if recent_limit > 0 && cold_ok {
            let hot_in_period = hot_records
                .iter()
                .filter(|r| r.t >= period.since_ms(now_ms))
                .count();
            if hot_in_period < recent_limit {
                active_index_db_path()
                    .filter(|p| p.is_file())
                    .and_then(|p| UsageIndexDb::open_read_only(&p).ok())
                    .and_then(|db| {
                        db.query_recent_since(period.since_ms(now_ms), recent_limit, &exclude_hot)
                            .ok()
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };
        let need_heat = cached_heat.is_none();
        let d = digest_with_cold_rollup(
            &hot_records,
            cold_opt.as_deref(),
            cold_recent,
            period,
            recent_limit,
            cached_heat,
        );
        let heat = need_heat.then(|| d.heat.clone());
        (Arc::new(d), heat, cold_ok && gateway_cold_ok)
    } else if matches!(period, Period::All) {
        let (all_records, cold_ok) = claude_records_arc_with_status(false);
        let need_heat = cached_heat.is_none();
        let d = digest::digest_with_heat(&all_records, period, recent_limit, cached_heat);
        let heat = need_heat.then(|| d.heat.clone());
        (Arc::new(d), heat, cold_ok)
    } else if let Some(heat) = cached_heat {
        let window_since = period
            .since_ms(now_ms)
            .saturating_sub(RETRY_WINDOW_MS + 60_000);
        let (windowed, cold_ok) = collect_windowed_records(window_since);
        let d = Arc::new(digest::digest_with_heat(
            &windowed,
            period,
            recent_limit,
            Some(heat),
        ));
        drop(windowed);
        prune_interner();
        (d, None, cold_ok)
    } else {
        let heat_since = digest::heat_window_start(now_ms).saturating_sub(86_400_000);
        let window_since = period
            .since_ms(now_ms)
            .min(heat_since)
            .saturating_sub(RETRY_WINDOW_MS + 60_000);
        let (windowed, cold_ok) = collect_windowed_records(window_since);
        let d = digest::digest_with_heat(&windowed, period, recent_limit, None);
        let heat = d.heat.clone();
        drop(windowed);
        prune_interner();
        (Arc::new(d), Some(heat), cold_ok)
    };

    let mut generation = gen_before.max(1);
    if let Ok(mut guard) = ledger_cache().write() {
        generation = guard.generation.max(1);
        if cacheable && guard.generation == gen_before && guard.cache_epoch == epoch_before {
            if let Some(heat) = heat_to_store {
                guard.heat_cache = Some((today, heat));
            }
            if guard.digests.len() > 4 {
                guard.digests.clear();
            }
            guard.digests.insert(key, Arc::clone(&built));
        }
    }
    (generation, built)
}

/// Coding Assistant and Claude Desktop's own calls, incrementally reading only
/// newly appended bytes per `.jsonl` transcript file across `~/.claude` and
/// Claude Desktop's `local-agent-mode-sessions` directories.
pub(crate) fn update_claude_calls(routed: &HashMap<String, String>) -> bool {
    let roots = claude_transcript_roots();
    let file_marks = if roots.is_empty() {
        Vec::new()
    } else {
        transcript_files_from_roots(&roots)
    };
    if file_marks.is_empty()
        && ledger_cache().read().is_ok_and(|g| {
            g.files.is_empty() && !g.cold_manifest.values().any(|m| m.source == "claude")
        })
    {
        return false;
    }

    // Fast path: check under read lock without cloning any TranscriptState or LedgerRecord.
    if let Ok(guard) = ledger_cache().read()
        && guard.walked_at.is_some()
        && guard.files.len() == file_marks.len()
        && !guard
            .cold_manifest
            .iter()
            .any(|(p, m)| m.source == "claude" && !guard.files.contains_key(p))
        && file_marks.iter().all(|(p, agent, len, mtime)| {
            guard.files.get(p).is_some_and(|old| {
                old.seen_len == *len && old.modified_ms == *mtime && old.default_agent == *agent
            })
        })
    {
        return false;
    }

    let Ok(mut guard) = ledger_cache().write() else {
        return false;
    };
    let mark_set: HashSet<&Path> = file_marks.iter().map(|(p, ..)| p.as_path()).collect();
    let count_diff = guard.files.len() != file_marks.len();
    guard.files.retain(|p, _| mark_set.contains(p.as_path()));
    let cold_removed = guard.remove_missing_cold_paths("claude", &mark_set);
    let mut any_changed = count_diff || cold_removed;

    for (path, default_agent, len, modified_ms) in file_marks {
        if let Some(state) = guard.files.get_mut(&path) {
            if state.seen_len == len
                && state.modified_ms == modified_ms
                && state.default_agent == default_agent
            {
                continue;
            }
            let was_cold = state.cold_archived;
            let was_pruned = state.index_pruned;
            if was_cold {
                guard.mark_cold_path_dirty(&path);
            }
            let state = guard.files.get_mut(&path).expect("state present");
            let prev_offset = state.offset;
            let prev_calls = state.calls.len();
            let prev_last = state
                .calls
                .last()
                .map(|r| (r.t, r.input, r.output, r.cache_read, r.cache_write));
            if !was_cold
                && !was_pruned
                && len >= state.offset
                && state.default_agent == default_agent
            {
                state.modified_ms = modified_ms;
                let _ = read_transcript_incremental(&path, state, routed);
                state.seen_len = state.seen_len.max(len);
            } else {
                state.offset = 0;
                state.seen_len = 0;
                state.calls.clear();
                state.index.clear();
                state.cold_archived = false;
                state.index_pruned = false;
                state.default_agent = default_agent;
                state.modified_ms = modified_ms;
                let _ = read_transcript_incremental(&path, state, routed);
                state.seen_len = state.seen_len.max(len);
            }
            let next_last = state
                .calls
                .last()
                .map(|r| (r.t, r.input, r.output, r.cache_read, r.cache_write));
            if was_cold
                || state.offset != prev_offset
                || state.calls.len() != prev_calls
                || next_last != prev_last
            {
                any_changed = true;
            }
        } else if guard.cold_manifest.get(&path).is_some_and(|m| {
            m.source == "claude" && m.file_len == len && m.modified_ms == modified_ms
        }) {
            guard.files.insert(
                path,
                TranscriptState {
                    offset: len,
                    seen_len: len,
                    modified_ms,
                    default_agent,
                    cold_archived: true,
                    index_pruned: true,
                    ..TranscriptState::default()
                },
            );
            any_changed = true;
        } else {
            guard.mark_cold_path_dirty(&path);
            let mut fresh = TranscriptState {
                modified_ms,
                default_agent,
                ..TranscriptState::default()
            };
            let _ = read_transcript_incremental(&path, &mut fresh, routed);
            fresh.seen_len = fresh.seen_len.max(len);
            guard.files.insert(path, fresh);
            any_changed = true;
        }
    }
    any_changed
}

/// The calls of the other CLIs and local gateways on this machine, each read
/// incrementally from its own authority rather than re-reading unchanged archives.
pub(crate) fn update_other_agent_calls(routed: &HashMap<String, String>) -> bool {
    let Some(home) = home_dir() else {
        return false;
    };
    let cx_changed = update_codex_calls(&home, routed);
    let other_changed = update_extra_client_calls(&home, routed);
    let gw_changed = update_magpie_gateway_calls(&home, routed);
    cx_changed || other_changed || gw_changed
}
