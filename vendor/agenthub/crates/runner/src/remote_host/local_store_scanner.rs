use super::*;

const SCAN_IDLE_SKIP_WINDOW: Duration = Duration::from_secs(300);
const SCAN_RUNNING_RECHECK_WINDOW: Duration = Duration::from_secs(15);
const SCAN_RUNNING_BG_RECHECK_WINDOW: Duration = Duration::from_secs(60);
const SCAN_UNWATCHED_SUBSCRIBER_WINDOW: Duration = Duration::from_secs(5);
const SCAN_BG_DEBOUNCE_WINDOW: Duration = Duration::from_secs(15);
const CODEC_RAW: u8 = 0;
const CODEC_ZSTD: u8 = 1;

fn local_store_cache() -> &'static Mutex<LocalStoreCache> {
    static CACHE: OnceLock<Mutex<LocalStoreCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LocalStoreCache::default()))
}

struct ProviderSlice {
    fs_seq: u64,
    scanned_at: Instant,
    has_running: bool,
    digest: [u8; 32],
    structural_digest: [u8; 32],
    zst: Vec<u8>,
}

#[derive(Default)]
struct LocalStoreCache {
    /// Timestamp and combined SHA-256 digest across all provider slices.
    snapshot_meta: Option<(Instant, [u8; 32])>,
    /// Combined structural digest (id, provider, cwd, title, model, status, subagents)
    /// excluding fast-changing token counts / timestamps.
    structural_meta: Option<[u8; 32]>,
    /// Per-provider zstd slices so an Antigravity write never decompresses or
    /// re-walks Claude (zero DOM allocations for unchanged providers).
    claude_slice: Option<ProviderSlice>,
    antigravity_slice: Option<ProviderSlice>,
    plugins_slice: Option<([u8; 32], Vec<u8>)>,
    /// Short-lived decoded snapshot shared across burst readers and evicted when idle.
    decoded_items: Option<(Instant, Arc<Vec<Value>>)>,
    /// `live_watcher::fs_change_seq()` observed when the last scan started.
    last_fs_seq: u64,
    /// Monotonically incremented each time a scan produces a different list.
    generation: u64,
    /// Monotonically incremented only when structural session fields change.
    structural_generation: u64,
    /// Set while a scan is running, so only one runs at a time.
    scanning: bool,
    /// Set by a caller that needs a pass sooner than the one in flight.
    again: bool,
    /// Forces full re-scan of all providers on the next pass.
    force_all: bool,
}

fn spawn_scan_thread() {
    if std::thread::Builder::new()
        .name("agenthub-store-scan".into())
        .stack_size(1024 * 1024)
        .spawn(run_scan_pass)
        .is_err()
    {
        let mut cache = local_store_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.scanning = false;
        cache.again = false;
    }
}

/// Start a background scan of the local session stores, if one is not running.
///
/// A caller that arrives while a pass is running does not need to start
/// another: that pass is reading the stores now, and a store written between
/// its start and its read of that path is seen by it. Only a caller that
/// arrives *after* the pass began — a deleted session, a file the pass never
/// touched — asks for a follow-up with [`restart_local_store_scan`].
pub(crate) fn start_local_store_scan() {
    let mut cache = match local_store_cache().lock() {
        Ok(cache) => cache,
        Err(_) => return,
    };
    if cache.scanning {
        return;
    }
    cache.scanning = true;
    drop(cache);
    spawn_scan_thread();
}

struct ScanResetGuard {
    completed: bool,
}

impl Drop for ScanResetGuard {
    fn drop(&mut self) {
        if !self.completed {
            let mut cache = local_store_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            cache.scanning = false;
            cache.again = false;
        }
    }
}

fn compress_sessions_with_digest(items: &[Value]) -> ([u8; 32], Vec<u8>) {
    let Ok(json_bytes) = serde_json::to_vec(items) else {
        return ([0u8; 32], Vec::new());
    };
    let digest: [u8; 32] = Sha256::digest(&json_bytes).into();
    let payload = match zstd::encode_all(json_bytes.as_slice(), 1) {
        Ok(zst) => {
            let mut out = Vec::with_capacity(zst.len() + 1);
            out.push(CODEC_ZSTD);
            out.extend_from_slice(&zst);
            out
        }
        Err(_) => {
            let mut out = Vec::with_capacity(json_bytes.len() + 1);
            out.push(CODEC_RAW);
            out.extend_from_slice(&json_bytes);
            out
        }
    };
    (digest, payload)
}

fn decompress_sessions(encoded: &[u8]) -> Vec<Value> {
    let Some((&tag, body)) = encoded.split_first() else {
        return Vec::new();
    };
    match tag {
        CODEC_ZSTD => zstd::decode_all(body)
            .ok()
            .and_then(|json_bytes| serde_json::from_slice(&json_bytes).ok())
            .unwrap_or_default(),
        CODEC_RAW => serde_json::from_slice(body).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn slice_has_running(items: &[Value]) -> bool {
    items.iter().any(|item| {
        item.pointer("/status/type")
            .and_then(Value::as_str)
            .is_some_and(|s| s.eq_ignore_ascii_case("running"))
    })
}

fn combine_digests(a: &[u8; 32], b: &[u8; 32], c: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(a);
    h.update(b);
    h.update(c);
    h.finalize().into()
}

fn structural_slice_digest(items: &[Value]) -> [u8; 32] {
    let mut rows: Vec<(&str, &str, &str, &str, &str, &str, Vec<(&str, &str, &str)>)> = items
        .iter()
        .map(|item| {
            let id = item
                .get("id")
                .or_else(|| item.get("provider_session_id"))
                .or_else(|| item.get("session_id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let provider = item.get("provider").and_then(Value::as_str).unwrap_or("");
            let cwd = item
                .get("cwd")
                .or_else(|| item.get("workspace_path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let title = item
                .get("name")
                .or_else(|| item.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let model = item.get("model").and_then(Value::as_str).unwrap_or("");
            let status = item
                .pointer("/status/type")
                .or_else(|| item.get("execution_state"))
                .or_else(|| item.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut subs: Vec<(&str, &str, &str)> = item
                .get("subagents")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| {
                            let sid = s.get("id").and_then(Value::as_str)?;
                            let kind = s.get("kind").and_then(Value::as_str).unwrap_or("");
                            let st = s
                                .get("execution_state")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            Some((sid, kind, st))
                        })
                        .collect()
                })
                .unwrap_or_default();
            subs.sort_unstable();
            (id, provider, cwd, title, model, status, subs)
        })
        .collect();
    rows.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    let mut h = Sha256::new();
    for (id, provider, cwd, title, model, status, subs) in rows {
        for field in [id, provider, cwd, title, model, status] {
            h.update((field.len() as u32).to_le_bytes());
            h.update(field.as_bytes());
        }
        h.update((subs.len() as u32).to_le_bytes());
        for (sid, kind, st) in subs {
            for f in [sid, kind, st] {
                h.update((f.len() as u32).to_le_bytes());
                h.update(f.as_bytes());
            }
        }
    }
    h.finalize().into()
}

fn run_scan_pass() {
    let mut reset_guard = ScanResetGuard { completed: false };
    loop {
        let scan_fs_seq = crate::live_watcher::fs_change_seq();
        let claude_seq = crate::live_watcher::fs_change_seq_claude();
        let ag_seq = crate::live_watcher::fs_change_seq_antigravity();
        let claude_watched = crate::live_watcher::is_watching_claude();
        let ag_watched = crate::live_watcher::is_watching_antigravity();
        let has_subs = crate::live::has_subscribers();
        let unwatched_ttl = if has_subs {
            SCAN_UNWATCHED_SUBSCRIBER_WINDOW
        } else {
            SCAN_BG_DEBOUNCE_WINDOW
        };
        let (claude_reuse_digest, ag_reuse_digest, force_all, first_scan) = local_store_cache()
            .lock()
            .map(|mut c| {
                let force = c.force_all;
                c.force_all = false;
                let first = c.snapshot_meta.is_none();
                let cl_d = (!force)
                    .then(|| {
                        c.claude_slice.as_ref().and_then(|s| {
                            let ttl = if s.has_running {
                                if has_subs {
                                    SCAN_RUNNING_RECHECK_WINDOW
                                } else {
                                    SCAN_RUNNING_BG_RECHECK_WINDOW
                                }
                            } else if claude_watched {
                                SCAN_IDLE_SKIP_WINDOW
                            } else {
                                unwatched_ttl
                            };
                            (s.fs_seq == claude_seq && s.scanned_at.elapsed() < ttl)
                                .then_some((s.digest, s.structural_digest))
                        })
                    })
                    .flatten();
                let ag_d = (!force)
                    .then(|| {
                        c.antigravity_slice.as_ref().and_then(|s| {
                            // `live.rs` polls `antigravity_live_digest()` and bumps
                            // `FS_CHANGE_ANTIGRAVITY` on any Running <-> Idle change,
                            // so watched Antigravity never needs blind 15s re-walks.
                            let ttl = if ag_watched {
                                SCAN_IDLE_SKIP_WINDOW
                            } else if s.has_running {
                                if has_subs {
                                    SCAN_RUNNING_RECHECK_WINDOW
                                } else {
                                    SCAN_RUNNING_BG_RECHECK_WINDOW
                                }
                            } else {
                                unwatched_ttl
                            };
                            (s.fs_seq == ag_seq && s.scanned_at.elapsed() < ttl)
                                .then_some((s.digest, s.structural_digest))
                        })
                    })
                    .flatten();
                (cl_d, ag_d, force, first)
            })
            .unwrap_or((None, None, true, true));

        // Cleared before the stores are read, so only a store that reported a
        // change during this pass can make it publish.
        let _ = crate::collectors::take_store_change();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let (claude_digest, claude_struct_digest, new_claude_slice) = match claude_reuse_digest {
            Some((d, sd)) if !force_all => (d, sd, None),
            _ => {
                let items = collect_claude_store_items(now_ms);
                let has_running = slice_has_running(&items);
                let sd = structural_slice_digest(&items);
                let (d, zst) = compress_sessions_with_digest(&items);
                drop(items);
                (
                    d,
                    sd,
                    Some(ProviderSlice {
                        fs_seq: claude_seq,
                        scanned_at: Instant::now(),
                        has_running,
                        digest: d,
                        structural_digest: sd,
                        zst,
                    }),
                )
            }
        };
        let (ag_digest, ag_struct_digest, new_ag_slice) = match ag_reuse_digest {
            Some((d, sd)) if !force_all => (d, sd, None),
            _ => {
                let items = collect_antigravity_store_items();
                let has_running = slice_has_running(&items);
                let sd = structural_slice_digest(&items);
                let (d, zst) = compress_sessions_with_digest(&items);
                drop(items);
                (
                    d,
                    sd,
                    Some(ProviderSlice {
                        fs_seq: ag_seq,
                        scanned_at: Instant::now(),
                        has_running,
                        digest: d,
                        structural_digest: sd,
                        zst,
                    }),
                )
            }
        };
        let plugin_items = crate::plugins::discover_all_plugin_sessions();
        let (plugins_digest, plugins_struct_digest, plugins_zst) = if plugin_items.is_empty() {
            ([0u8; 32], [0u8; 32], Vec::new())
        } else {
            let sd = structural_slice_digest(&plugin_items);
            let (d, zst) = compress_sessions_with_digest(&plugin_items);
            (d, sd, zst)
        };
        drop(plugin_items);

        let digest = combine_digests(&claude_digest, &ag_digest, &plugins_digest);
        let structural_digest = combine_digests(
            &claude_struct_digest,
            &ag_struct_digest,
            &plugins_struct_digest,
        );
        let stores_changed = crate::collectors::take_store_change();
        // Only walk the usage ledger in the background when a live console
        // subscriber is connected AND usage was recently queried; prevents
        // spurious `live::publish()` churn after idle eviction on other tabs.
        let usage_changed = if crate::live::has_subscribers()
            && crate::usage_ledger::has_recent_usage_query(Duration::from_secs(20))
        {
            crate::usage_ledger::refresh_change()
        } else {
            false
        };
        let Ok(mut cache) = local_store_cache().lock() else {
            return;
        };
        let rescanned_any = first_scan || new_claude_slice.is_some() || new_ag_slice.is_some();
        if let Some(updated) = new_claude_slice {
            cache.claude_slice = Some(updated);
        }
        if let Some(updated) = new_ag_slice {
            cache.antigravity_slice = Some(updated);
        }
        cache.plugins_slice = Some((plugins_digest, plugins_zst));
        let sessions_changed = match &cache.snapshot_meta {
            Some((_, previous_digest)) => previous_digest != &digest,
            None => true,
        };
        let structural_changed = match &cache.structural_meta {
            Some(previous) => previous != &structural_digest,
            None => true,
        };
        let now = Instant::now();
        cache.snapshot_meta = Some((now, digest));
        cache.structural_meta = Some(structural_digest);
        if sessions_changed {
            cache.decoded_items = None;
            cache.generation = cache.generation.wrapping_add(1).max(1);
        }
        if structural_changed {
            cache.structural_generation = cache.structural_generation.wrapping_add(1).max(1);
        }
        cache.last_fs_seq = scan_fs_seq;
        if !cache.again {
            cache.scanning = false;
            reset_guard.completed = true;
            drop(cache);
            if rescanned_any {
                crate::collectors::meta_disk_cache::clear_all_transcript_meta_ram_caches();
                crate::memory_trim::trim_os_allocator();
            }
            // Published only now, once the snapshot is in place: a subscriber
            // that wakes up and reads /api/dashboard sees the pass that
            // notified it, not the one before.
            if sessions_changed || stores_changed || usage_changed {
                crate::live::publish();
            }
            return;
        }
        cache.again = false;
    }
}

/// Drops the inflated `Vec<Value>` cache once idle while keeping the tiny
/// zstd-compressed snapshot intact for instant re-inflation on demand.
pub(crate) fn release_idle_decoded_cache(idle_for: Duration) -> bool {
    let Ok(mut cache) = local_store_cache().lock() else {
        return false;
    };
    if cache
        .decoded_items
        .as_ref()
        .is_some_and(|(ts, _)| ts.elapsed() >= idle_for)
    {
        cache.decoded_items = None;
        return true;
    }
    false
}

/// Asks for a scan pass on the next opportunity. Used by the tick thread.
/// Skips redundant walks when OS filesystem watchers report zero changes.
pub fn wake_scan() {
    let cur_fs_seq = crate::live_watcher::fs_change_seq();
    let all_watched =
        crate::live_watcher::is_watching_claude() && crate::live_watcher::is_watching_antigravity();
    let has_subs = crate::live::has_subscribers();
    let should_skip = local_store_cache().lock().is_ok_and(|cache| {
        if cache.again {
            return false;
        }
        let Some((ts, _)) = cache.snapshot_meta.as_ref() else {
            return false;
        };
        let claude_running = cache.claude_slice.as_ref().is_some_and(|s| s.has_running);
        let ag_unwatched_running = !crate::live_watcher::is_watching_antigravity()
            && cache
                .antigravity_slice
                .as_ref()
                .is_some_and(|s| s.has_running);
        let idle_window = if claude_running || ag_unwatched_running {
            if has_subs {
                SCAN_RUNNING_RECHECK_WINDOW
            } else {
                SCAN_RUNNING_BG_RECHECK_WINDOW
            }
        } else if all_watched {
            SCAN_IDLE_SKIP_WINDOW
        } else if has_subs {
            SCAN_UNWATCHED_SUBSCRIBER_WINDOW
        } else {
            SCAN_BG_DEBOUNCE_WINDOW
        };
        (cur_fs_seq == cache.last_fs_seq && ts.elapsed() < idle_window)
            || (!has_subs && ts.elapsed() < SCAN_BG_DEBOUNCE_WINDOW)
    });
    if should_skip {
        return;
    }
    start_local_store_scan();
}

/// Asks for a pass that begins after this call, even if one is running now.
///
/// Used by endpoints whose own write happened mid-pass — deleting a session,
/// renaming the device — where the running pass may have already read the
/// state that write changed.
fn restart_local_store_scan() {
    let mut cache = match local_store_cache().lock() {
        Ok(cache) => cache,
        Err(_) => return,
    };
    cache.force_all = true;
    if cache.scanning {
        cache.again = true;
        return;
    }
    cache.scanning = true;
    drop(cache);
    spawn_scan_thread();
}

/// Forces an immediate local store scan and waits briefly for incremental completion.
pub fn force_local_store_scan() {
    restart_local_store_scan();
    wait_for_active_local_store_scan(Duration::from_millis(250));
}

/// Returns the generation counter of the last completed local store scan.
pub fn local_store_scan_generation() -> u64 {
    local_store_cache()
        .lock()
        .ok()
        .map(|cache| cache.generation)
        .unwrap_or(0)
}

/// Returns the structural generation counter (id, provider, cwd, title, model,
/// status, subagents) so remote catalog refreshes skip pure token-tick churn.
pub fn local_store_structural_generation() -> u64 {
    local_store_cache()
        .lock()
        .ok()
        .map(|cache| cache.structural_generation)
        .unwrap_or(0)
}

pub(crate) fn wait_for_active_local_store_scan(timeout: Duration) {
    let start = Instant::now();
    while start.elapsed() < timeout {
        let scanning = match local_store_cache().lock() {
            Ok(cache) => cache.scanning,
            Err(_) => return,
        };
        if !scanning {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

/// Pre-warms the local store scan in the background so sessions from Claude,
/// ZCode, Grok, etc. are loaded by the time the first request arrives.
pub fn warm_up_local_store_scan() {
    start_local_store_scan();
}

/// Returns true if the initial local store scan has produced cached results.
pub fn is_local_store_ready() -> bool {
    local_store_cache()
        .lock()
        .ok()
        .map(|cache| cache.snapshot_meta.is_some())
        .unwrap_or(false)
}

/// Wait for the initial local store scan to finish if it hasn't completed yet, up to `timeout`.
/// This prevents returning only partial provider results (like Codex-only) on cold start.
pub fn ensure_initial_local_store_scan(timeout: Duration) {
    start_local_store_scan();
    let start = Instant::now();
    while start.elapsed() < timeout {
        let (ready, scanning) = match local_store_cache().lock() {
            Ok(cache) => (cache.snapshot_meta.is_some(), cache.scanning),
            Err(_) => return,
        };
        if ready && !scanning {
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}

/// The local store sessions found by the last scan.
///
/// An empty list means the scan has not finished yet, not that the machine
/// has no sessions, so the caller publishes what it has rather than claiming
/// the store is empty.
pub(crate) fn cached_local_store_sessions() -> Arc<Vec<Value>> {
    let (claude_zst, ag_zst, plugins_zst, expected_gen) = {
        let Ok(mut cache) = local_store_cache().lock() else {
            return Arc::default();
        };
        if let Some((ref mut ts, ref items)) = cache.decoded_items {
            *ts = Instant::now();
            return Arc::clone(items);
        }
        if cache.snapshot_meta.is_none() {
            return Arc::default();
        }
        let cl = cache
            .claude_slice
            .as_ref()
            .map(|s| s.zst.clone())
            .unwrap_or_default();
        let ag = cache
            .antigravity_slice
            .as_ref()
            .map(|s| s.zst.clone())
            .unwrap_or_default();
        let pl = cache
            .plugins_slice
            .as_ref()
            .map(|(_, z)| z.clone())
            .unwrap_or_default();
        (cl, ag, pl, cache.generation)
    };
    let mut items = decompress_sessions(&claude_zst);
    items.extend(decompress_sessions(&ag_zst));
    items.extend(decompress_sessions(&plugins_zst));
    let decoded = Arc::new(items);
    if let Ok(mut cache) = local_store_cache().lock()
        && cache.generation == expected_gen
    {
        cache.decoded_items = Some((Instant::now(), Arc::clone(&decoded)));
    }
    decoded
}

fn collect_claude_store_items(now_ms: i64) -> Vec<Value> {
    let mut items = Vec::new();
    if let Ok(claude_entries) = crate::collectors::collect_claude_sessions_for_remote() {
        for entry in claude_entries {
            let provider = if entry.desktop {
                "claude_desktop"
            } else {
                "claude_code"
            };
            // Probe JSONL tail for sessions touched within 30 min (including active subagents)
            // so long-running commands/background tasks do not falsely flip to idle after 60s.
            let effective_last_ms = entry
                .subagents
                .iter()
                .map(|sub| sub.last_activity_at_ms)
                .fold(entry.last_activity_at_ms, i64::max);
            let is_running = now_ms.saturating_sub(effective_last_ms) <= 1_800_000
                && crate::collectors::is_claude_session_running(&entry.session_id);
            let status_type = if is_running { "running" } else { "idle" };
            let net_total = entry
                .input_tokens
                .saturating_add(entry.cache_write_tokens)
                .saturating_add(entry.completion_tokens);
            items.push(json!({
                "id": format!("claude_{}", entry.session_id),
                "session_id": format!("claude_{}", entry.session_id),
                "cwd": entry.cwd,
                "workspace_path": entry.cwd,
                "name": entry.title.clone().unwrap_or_else(|| entry.session_id.clone()),
                "title": entry.title,
                "provider": provider,
                "agent_name": provider,
                "model": entry.model,
                "input_tokens": entry.input_tokens,
                "prompt_tokens": entry.prompt_tokens,
                "completion_tokens": entry.completion_tokens,
                "total_tokens": net_total,
                "cache_read_tokens": entry.cache_read_tokens,
                "cache_write_tokens": entry.cache_write_tokens,
                "context_used_tokens": entry.context_used_tokens,
                "context_window_tokens": entry.context_window_tokens,
                "request_count": entry.request_count,
                "calls": entry.request_count.max(1),
                "last_activity_at_ms": entry.last_activity_at_ms,
                "resumable": !is_running,
                "status": { "type": status_type },
                "subagents": entry.subagents.iter().map(|s| json!({
                    "id": s.id,
                    "provider_session_id": crate::collectors::claude_subagent_session_id(&entry.session_id, &s.id),
                    "kind": s.kind, "description": s.description, "parent": s.parent, "depth": s.depth,
                    "execution_state": if s.is_running { "running" } else { "idle" },
                    "model": s.model, "last_activity_at_ms": s.last_activity_at_ms
                })).collect::<Vec<_>>()
            }));
        }
    }
    items
}

fn collect_antigravity_store_items() -> Vec<Value> {
    let mut items = Vec::new();
    if let Ok(antigravity_entries) = crate::collectors::collect_antigravity_sessions_detailed() {
        let ag_bin = crate::collectors::discover_antigravity_binary();
        let ag_resumable = crate::collectors::is_antigravity_runtime_available(&ag_bin);
        for entry in antigravity_entries {
            let status_type = if entry.is_running { "running" } else { "idle" };
            let uncached_input = entry.prompt_tokens.saturating_sub(entry.cache_read_tokens);
            let net_total = uncached_input.saturating_add(entry.completion_tokens);
            items.push(json!({
                "id": format!("antigravity_{}", entry.session_id),
                "session_id": format!("antigravity_{}", entry.session_id),
                "cwd": entry.cwd,
                "workspace_path": entry.cwd,
                "name": entry.title.clone().unwrap_or_else(|| entry.session_id.clone()),
                "title": entry.title,
                "provider": "antigravity",
                "agent_name": "antigravity",
                "model": entry.model,
                "input_tokens": uncached_input,
                "prompt_tokens": entry.prompt_tokens,
                "completion_tokens": entry.completion_tokens,
                "total_tokens": net_total,
                "cache_read_tokens": entry.cache_read_tokens,
                "context_used_tokens": entry.context_used_tokens,
                "context_window_tokens": entry.context_window_tokens,
                "request_count": entry.request_count,
                "calls": entry.request_count.max(1),
                "last_activity_at_ms": entry.last_activity_at_ms,
                "resumable": ag_resumable && !entry.is_running,
                "status": { "type": status_type },
                "subagents": entry.subagents.iter().map(|s| json!({
                    "id": s.id,
                    "provider_session_id": format!("antigravity_{}", s.id),
                    "kind": s.kind, "description": s.description, "parent": s.parent, "depth": s.depth,
                    "execution_state": if s.is_running { "running" } else { "idle" },
                    "model": s.model, "last_activity_at_ms": s.last_activity_at_ms
                })).collect::<Vec<_>>()
            }));
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structural_slice_digest_ignores_tokens_and_detects_status_change() {
        let base = vec![json!({
            "id": "antigravity_abc",
            "provider": "antigravity",
            "cwd": "/repo",
            "name": "Chat",
            "model": "gemini-3",
            "status": { "type": "running" },
            "prompt_tokens": 100,
            "last_activity_at_ms": 1000
        })];
        let token_tick = vec![json!({
            "id": "antigravity_abc",
            "provider": "antigravity",
            "cwd": "/repo",
            "name": "Chat",
            "model": "gemini-3",
            "status": { "type": "running" },
            "prompt_tokens": 999_999,
            "last_activity_at_ms": 9999
        })];
        let status_idle = vec![json!({
            "id": "antigravity_abc",
            "provider": "antigravity",
            "cwd": "/repo",
            "name": "Chat",
            "model": "gemini-3",
            "status": { "type": "idle" },
            "prompt_tokens": 999_999,
            "last_activity_at_ms": 9999
        })];
        assert_eq!(
            structural_slice_digest(&base),
            structural_slice_digest(&token_tick)
        );
        assert_ne!(
            structural_slice_digest(&base),
            structural_slice_digest(&status_idle)
        );
        let (_, encoded) = compress_sessions_with_digest(&base);
        assert_eq!(decompress_sessions(&encoded), base);
    }
}
