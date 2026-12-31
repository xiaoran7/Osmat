use std::{
    borrow::Cow,
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, RwLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use chrono::DateTime;
use serde::{Deserialize, Serialize};

use crate::usage_ledger::{FileMark, RolloutCheckpoint};

use super::{
    BoundedLruCache,
    codex_enrich::{parse_codex_subagent_meta, strip_windows_verbatim},
    local_prompt_title, metadata_label,
};

pub(super) mod catalog_cache;
mod catalog_scan;
mod liveness;
pub(crate) mod schema;
mod session_index;
pub(crate) use catalog_scan::should_defer_large_zst_rollout;
use catalog_scan::{catalog_record, try_scan_large_rollout_head_tail, visit_catalog_lines};
pub(crate) use liveness::codex_rollout_running_state;
use schema::{RolloutLine, RolloutUsage};
pub(crate) use session_index::load_codex_session_index;

const ROLLOUT_LINE_LIMIT: usize = 8 * 1024 * 1024;
const ROLLOUT_MAX_DECOMPRESSED_BYTES: u64 = 128 * 1024 * 1024;
const ROLLOUT_READER_CAPACITY: usize = 128 * 1024;
const ROLLOUT_SCAN_MAX_DEPTH: usize = 8;
const ROLLOUT_INDEX_TTL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct CodexRolloutSummary {
    pub(crate) session_id: Option<String>,
    pub(crate) cwd: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) reasoning_effort: Option<String>,
    pub(crate) last_activity_at_ms: i64,
    pub(crate) last_event_at_ms: i64,
    /// Uncached input tokens (Codex `input_tokens - cached_input_tokens - cache_write_input_tokens`).
    pub(crate) input_tokens: u64,
    /// Full prompt tokens including cache reads and cache writes (for cost / hit-rate parity).
    pub(crate) prompt_tokens: u64,
    pub(crate) completion_tokens: u64,
    pub(crate) cache_read_tokens: u64,
    pub(crate) cache_write_tokens: u64,
    /// Net billable/display total (`input_tokens + cache_write_tokens + completion_tokens`, excluding cache reads).
    pub(crate) net_total_tokens: u64,
    pub(crate) context_used_tokens: u64,
    pub(crate) context_window_tokens: u64,
    pub(crate) request_count: u64,
    pub(crate) parent_id: Option<String>,
    pub(crate) subagent_depth: u32,
    pub(crate) subagent_kind: Option<String>,
}

type RolloutSummaryCache = BoundedLruCache<PathBuf, (FileMark, CodexRolloutSummary)>;

fn rollout_summary_cache() -> &'static RwLock<RolloutSummaryCache> {
    static CACHE: OnceLock<RwLock<RolloutSummaryCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(BoundedLruCache::new(512)))
}

type IncrementalCache = BoundedLruCache<PathBuf, (u64, RolloutCheckpoint, RolloutSummaryState)>;

fn incremental_cache() -> &'static RwLock<IncrementalCache> {
    static CACHE: OnceLock<RwLock<IncrementalCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(BoundedLruCache::new(16)))
}

type RolloutFileIndex = Arc<HashMap<String, PathBuf>>;
type RolloutFileIndexCache = Option<(Instant, PathBuf, RolloutFileIndex)>;

fn rollout_file_index_cache() -> &'static RwLock<RolloutFileIndexCache> {
    static CACHE: OnceLock<RwLock<RolloutFileIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

pub(crate) fn clear_codex_rollout_caches() {
    if let Ok(mut g) = rollout_summary_cache().write() {
        g.clear_and_shrink();
    }
    if let Ok(mut g) = incremental_cache().write() {
        g.clear_and_shrink();
    }
    session_index::clear();
    if let Ok(mut g) = rollout_file_index_cache().write() {
        *g = None;
    }
}

pub(crate) fn clear_codex_rollout_caches_retaining_hot(hot_cutoff_ms: i64, max_hot: usize) {
    if let Ok(mut g) = rollout_summary_cache().write() {
        g.clear_and_shrink();
    }
    if let Ok(mut g) = incremental_cache().write() {
        let mut kept = 0usize;
        g.retain_entries(|_, (_, _, state)| {
            if kept < max_hot && state.summary.last_activity_at_ms >= hot_cutoff_ms {
                kept += 1;
                true
            } else {
                false
            }
        });
    }
    session_index::clear();
    if let Ok(mut g) = rollout_file_index_cache().write() {
        *g = None;
    }
}

pub(crate) fn extract_codex_rollout_thread_id(filename: &str) -> Option<String> {
    let stem = filename
        .strip_suffix(".jsonl.zst")
        .or_else(|| filename.strip_suffix(".jsonl"))?;
    let rest = stem.strip_prefix("rollout-")?;
    // Both YYYY-MM-DD and YYYY-MM-DDTHH-MM-SS precede the thread ID.
    // In the date-only form byte 19 may already be the UUID's first hyphen.
    let bytes = rest.as_bytes();
    let after_ts = match bytes.get(10) {
        Some(b'T') if bytes.get(19) == Some(&b'-') => &rest[20..],
        Some(b'-') if bytes.get(4) == Some(&b'-') && bytes.get(7) == Some(&b'-') => &rest[11..],
        _ => rest,
    };
    let base = after_ts.split('_').next().unwrap_or(after_ts).trim();
    (!base.is_empty()).then(|| base.to_owned())
}

fn collect_rollout_dir(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > ROLLOUT_SCAN_MAX_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_rollout_dir(&path, depth + 1, out);
            continue;
        }
        let name = path.file_name().and_then(|v| v.to_str()).unwrap_or("");
        if name.starts_with("rollout-")
            && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))
        {
            out.push(path);
        }
    }
}

/// Scans `sessions/` and `archived_sessions/` under `codex_root` for `.jsonl` and `.jsonl.zst`
/// rollouts, preferring plain `.jsonl` over a `.zst` twin and newest files when multiple segments exist.
pub(crate) fn discover_codex_rollout_index(codex_root: &Path) -> RolloutFileIndex {
    if let Ok(guard) = rollout_file_index_cache().read()
        && let Some((cached_at, ref cached_root, ref map)) = *guard
        && cached_root == codex_root
        && cached_at.elapsed() < ROLLOUT_INDEX_TTL
    {
        return Arc::clone(map);
    }

    let mut files = Vec::new();
    for folder in ["sessions", "archived_sessions"] {
        let dir = codex_root.join(folder);
        if dir.is_dir() {
            collect_rollout_dir(&dir, 0, &mut files);
        }
    }
    let plain_set: HashSet<PathBuf> = files
        .iter()
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".jsonl"))
        })
        .cloned()
        .collect();

    let mut by_id: HashMap<String, (i64, bool, PathBuf)> = HashMap::new();
    for path in files {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if let Some(plain_name) = name.strip_suffix(".zst")
            && plain_set.contains(&path.with_file_name(plain_name))
        {
            continue;
        }
        let Some(tid) = extract_codex_rollout_thread_id(name) else {
            continue;
        };
        let is_plain = name.ends_with(".jsonl");
        let mtime_ms = fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let replace = match by_id.get(&tid) {
            None => true,
            Some((old_ms, old_plain, _)) => {
                mtime_ms > *old_ms || (mtime_ms == *old_ms && is_plain && !*old_plain)
            }
        };
        if replace {
            by_id.insert(tid, (mtime_ms, is_plain, path));
        }
    }

    let out: RolloutFileIndex = Arc::new(by_id.into_iter().map(|(k, (_, _, p))| (k, p)).collect());
    if let Ok(mut guard) = rollout_file_index_cache().write() {
        *guard = Some((Instant::now(), codex_root.to_path_buf(), Arc::clone(&out)));
    }
    out
}

pub(crate) fn rollout_twin_path(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?;
    if let Some(plain) = name.strip_suffix(".zst") {
        Some(path.with_file_name(plain))
    } else if name.ends_with(".jsonl") {
        Some(path.with_file_name(format!("{name}.zst")))
    } else {
        None
    }
}

/// Resolves a Codex rollout path inside `codex_root`, falling back to its `.jsonl`/`.jsonl.zst`
/// twin and the scanned `sessions/` + `archived_sessions/` index.
pub(crate) fn resolve_codex_rollout_path(
    codex_root: &Path,
    raw_rollout: Option<&str>,
    thread_id: &str,
    rollout_index: &HashMap<String, PathBuf>,
) -> Option<PathBuf> {
    let root_canon = dunce::canonicalize(codex_root).unwrap_or_else(|_| codex_root.to_path_buf());
    if let Some(raw) = raw_rollout.map(str::trim).filter(|s| !s.is_empty()) {
        let clean = strip_windows_verbatim(raw);
        let p = Path::new(&clean);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            root_canon.join(p)
        };
        for cand in std::iter::once(full.clone()).chain(rollout_twin_path(&full)) {
            if let Ok(canon) = dunce::canonicalize(&cand)
                && canon.starts_with(&root_canon)
                && canon.is_file()
            {
                return Some(canon);
            }
        }
    }
    if let Some(found) = rollout_index.get(thread_id)
        && let Ok(canon) = dunce::canonicalize(found)
        && canon.starts_with(&root_canon)
        && canon.is_file()
    {
        return Some(canon);
    }
    None
}

pub(super) type TokenCounts = (u64, u64, u64, u64);

#[derive(Default)]
pub(super) struct RolloutSummaryState {
    pub(super) summary: CodexRolloutSummary,
    pub(super) high_total: Option<TokenCounts>,
    pub(super) seen_responses: HashSet<String>,
    pub(super) recorded_totals: HashSet<(u64, u64)>,
    pub(super) pending_tur: VecDeque<TokenCounts>,
}

/// Reads and caches full metadata & exact non-cached/cached token metrics for one Codex rollout
/// (supporting both plain `.jsonl` and zstd-compressed `.jsonl.zst`).
pub(crate) fn read_codex_rollout_summary_cached(path: &Path) -> Option<CodexRolloutSummary> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let stamp = catalog_cache::FileStamp::of(&meta);
    let mark = FileMark {
        len: meta.len(),
        modified_ms: stamp
            .as_ref()
            .and_then(|stamp| stamp.modified.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |age| age.as_millis() as i64),
    };
    if let Ok(guard) = rollout_summary_cache().read()
        && let Some((previous, cached)) = guard.get(path)
        && *previous == mark
    {
        return Some(cached.clone());
    }

    let retained = stamp
        .as_ref()
        .and_then(|stamp| catalog_cache::read(path, stamp));
    let summary = match retained {
        Some(summary) => summary,
        None => {
            let (summary, complete) = read_codex_rollout_summary(path, &mark)?;
            if complete && let Some(stamp) = stamp {
                catalog_cache::remember(path, stamp, &summary);
            }
            summary
        }
    };
    if let Ok(mut guard) = rollout_summary_cache().write() {
        guard.insert(path.to_path_buf(), (mark, summary.clone()));
    }
    Some(summary)
}

fn read_codex_rollout_summary(path: &Path, mark: &FileMark) -> Option<(CodexRolloutSummary, bool)> {
    let mut file = fs::File::open(path).ok()?;
    let is_zst = path
        .file_name()
        .and_then(|v| v.to_str())
        .is_some_and(|n| n.ends_with(".zst"));
    let previous = (!is_zst)
        .then(|| incremental_cache().write().ok()?.remove(path))
        .flatten();
    let (offset, mut state) = previous
        .and_then(|(len, checkpoint, state)| {
            if len >= mark.len {
                return None;
            }
            checkpoint
                .append_offset(&mut file, mark.len)
                .map(|offset| (offset, state))
        })
        .unwrap_or_else(|| {
            let mut state = RolloutSummaryState::default();
            state.summary.session_id = path
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(extract_codex_rollout_thread_id);
            (0, state)
        });
    state.summary.last_activity_at_ms = mark.modified_ms.max(state.summary.last_event_at_ms);
    file.seek(SeekFrom::Start(offset)).ok()?;
    let complete = if is_zst {
        let decoder = zstd::stream::Decoder::new(BufReader::new(file)).ok()?;
        scan_summary(
            &mut BufReader::with_capacity(
                ROLLOUT_READER_CAPACITY,
                decoder.take(ROLLOUT_MAX_DECOMPRESSED_BYTES),
            ),
            &mut state,
        )
    } else {
        let complete = if offset == 0
            && let Some(fast_ok) = try_scan_large_rollout_head_tail(&mut file, mark.len, &mut state)
        {
            fast_ok
        } else {
            file.seek(SeekFrom::Start(offset)).ok()?;
            scan_summary(
                &mut BufReader::with_capacity(
                    ROLLOUT_READER_CAPACITY,
                    (&mut file).take(mark.len.saturating_sub(offset)),
                ),
                &mut state,
            )
        };
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_millis() as i64;
        if complete
            && now_ms.saturating_sub(mark.modified_ms) < 300_000
            && state.seen_responses.len() + state.recorded_totals.len() <= 8_192
            && let Some(checkpoint) = RolloutCheckpoint::read(&mut file, mark.len)
            && let Ok(mut cache) = incremental_cache().write()
        {
            let summary = state.summary.clone();
            cache.insert(path.to_path_buf(), (mark.len, checkpoint, state));
            return Some((summary, true));
        }
        complete
    };
    Some((state.summary, complete))
}

pub(super) fn finalize_summary_totals(summary: &mut CodexRolloutSummary) {
    summary.net_total_tokens = summary
        .input_tokens
        .saturating_add(summary.cache_write_tokens)
        .saturating_add(summary.completion_tokens);
}

fn add_raw_tokens(summary: &mut CodexRolloutSummary, raw: TokenCounts) {
    let (raw_in, raw_out, cached, cw) = raw;
    if raw_in == 0 && raw_out == 0 {
        return;
    }
    let uncached = raw_in.saturating_sub(cached.saturating_add(cw));
    summary.input_tokens = summary.input_tokens.saturating_add(uncached);
    summary.prompt_tokens = summary.prompt_tokens.saturating_add(raw_in);
    summary.completion_tokens = summary.completion_tokens.saturating_add(raw_out);
    summary.cache_read_tokens = summary.cache_read_tokens.saturating_add(cached);
    summary.cache_write_tokens = summary.cache_write_tokens.saturating_add(cw);
    summary.request_count = summary.request_count.saturating_add(1);
}

fn scan_summary(reader: &mut impl BufRead, state: &mut RolloutSummaryState) -> bool {
    let complete = visit_catalog_lines(reader, |line| {
        let _ = apply_catalog_line(line, state, true);
    });
    finalize_summary_totals(&mut state.summary);
    complete
}

pub(super) fn apply_catalog_line(
    line: &[u8],
    state: &mut RolloutSummaryState,
    accumulate_tokens: bool,
) -> Option<TokenCounts> {
    if line.is_empty() {
        return None;
    }
    let RolloutSummaryState {
        summary,
        high_total,
        seen_responses,
        recorded_totals,
        pending_tur,
    } = state;
    if let Some(ts) = crate::usage_ledger::line_timestamp_ms(line) {
        if ts > summary.last_event_at_ms {
            summary.last_event_at_ms = ts;
        }
        if ts > summary.last_activity_at_ms {
            summary.last_activity_at_ms = ts;
        }
    }
    let need_title = summary.title.is_none();
    let relevant = catalog_record(line, need_title).unwrap_or_else(|| {
        crate::usage_ledger::contains(line, b"\"session_meta\"")
            || crate::usage_ledger::contains(line, b"\"turn_context\"")
            || crate::usage_ledger::contains(line, b"\"thread_settings_applied\"")
            || crate::usage_ledger::contains(line, b"\"task_started\"")
            || crate::usage_ledger::contains(line, b"\"token_usage_record\"")
            || crate::usage_ledger::contains(line, b"\"compacted\"")
            || crate::usage_ledger::contains(line, b"\"token_count\"")
            || (need_title
                && (crate::usage_ledger::contains(line, b"\"user_message\"")
                    || crate::usage_ledger::contains(line, b"\"role\":\"user\"")))
    });
    if !relevant {
        return None;
    }
    let value = serde_json::from_slice::<RolloutLine<'_>>(line).ok()?;
    if let Some(ts) = value
        .timestamp
        .as_deref()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
    {
        if ts > summary.last_event_at_ms {
            summary.last_event_at_ms = ts;
        }
        if ts > summary.last_activity_at_ms {
            summary.last_activity_at_ms = ts;
        }
    }
    let payload = value.payload.0?;
    let mut observed_thread_total = None;

    match value.kind.as_deref() {
        Some("session_meta") => {
            if let Some(id) = payload
                .session_id
                .as_deref()
                .or(payload.id.as_deref())
                .filter(|s| !s.is_empty())
            {
                summary.session_id = Some(id.to_owned());
            }
            if let Some(c) = payload.cwd.as_deref().filter(|s| !s.is_empty()) {
                summary.cwd = Some(strip_windows_verbatim(c));
            }
            if let Some(m) = payload
                .base_instructions
                .0
                .and_then(|bi| bi.provenance.0)
                .and_then(|p| p.model.0)
                .or(payload.model.0)
                .as_deref()
                .and_then(|s| metadata_label(s, super::MAX_CONFIG_VALUE_CHARS))
            {
                summary.model = Some(m);
            }
            if let Some(src_val) = payload.source {
                let src_str: Cow<'_, str> = match &src_val {
                    serde_json::Value::String(s) => Cow::Borrowed(s.as_str()),
                    other => Cow::Owned(other.to_string()),
                };
                if let Some((pid, depth, kind)) =
                    parse_codex_subagent_meta(&src_str, None, None, None)
                {
                    summary.parent_id = Some(pid);
                    summary.subagent_depth = depth;
                    summary.subagent_kind = Some(kind);
                }
            }
        }
        Some("turn_context") => {
            if let Some(c) = payload.cwd.as_deref().filter(|s| !s.is_empty())
                && summary.cwd.is_none()
            {
                summary.cwd = Some(strip_windows_verbatim(c));
            }
            if let Some(m) = payload
                .model
                .as_deref()
                .and_then(|s| metadata_label(s, super::MAX_CONFIG_VALUE_CHARS))
            {
                summary.model = Some(m);
            }
            if let Some(eff) = payload
                .effort
                .as_deref()
                .or(payload.reasoning_effort.as_deref())
                .and_then(|s| metadata_label(s, 64))
            {
                summary.reasoning_effort = Some(eff);
            }
        }
        Some("token_usage_record") => {
            let rid = payload.response_id.as_deref().unwrap_or_default();
            if !rid.is_empty() && !seen_responses.insert(rid.to_owned()) {
                return None;
            }
            if let Some(tot) = payload.thread_token_usage.0 {
                let t = tot.raw_tuple();
                recorded_totals.insert((t.0, t.1));
                observed_thread_total = Some(t);
            }
            if accumulate_tokens && let Some(u) = payload.usage.0 {
                let raw = u.raw_tuple();
                add_raw_tokens(summary, raw);
                if raw.0 > 0 || raw.1 > 0 {
                    if pending_tur.len() >= 64 {
                        pending_tur.pop_front();
                    }
                    pending_tur.push_back(raw);
                }
            }
        }
        Some("compacted") => {
            if let Some(rec) = payload.latest_token_usage_record.0 {
                let rid = rec.response_id.as_deref().unwrap_or_default();
                if !rid.is_empty() && !seen_responses.insert(rid.to_owned()) {
                    return None;
                }
                if let Some(tot) = rec.thread_token_usage.0 {
                    let t = tot.raw_tuple();
                    recorded_totals.insert((t.0, t.1));
                    observed_thread_total = Some(t);
                }
                if accumulate_tokens && let Some(u) = rec.usage.0 {
                    let raw = u.raw_tuple();
                    add_raw_tokens(summary, raw);
                    if raw.0 > 0 || raw.1 > 0 {
                        if pending_tur.len() >= 64 {
                            pending_tur.pop_front();
                        }
                        pending_tur.push_back(raw);
                    }
                }
            }
        }
        Some("event_msg") => match payload.kind.as_deref() {
            Some("thread_settings_applied") => {
                if let Some(m) = payload
                    .thread_settings
                    .0
                    .and_then(|ts| ts.model.0)
                    .as_deref()
                    .and_then(|s| metadata_label(s, super::MAX_CONFIG_VALUE_CHARS))
                {
                    summary.model = Some(m);
                }
            }
            Some("task_started") => {
                if let Some(win) = payload.model_context_window.0.filter(|&v| v > 0) {
                    summary.context_window_tokens = win;
                }
            }
            Some("user_message") if summary.title.is_none() => {
                if let Some(text) = payload.message.as_deref().or(payload.text.as_deref()) {
                    summary.title = local_prompt_title(text);
                }
            }
            Some("token_count") => {
                if let Some(info) = payload.info.0 {
                    if let Some(win) = info.model_context_window.0.filter(|&v| v > 0) {
                        summary.context_window_tokens = win;
                    }
                    let last_raw = info
                        .last_token_usage
                        .0
                        .as_ref()
                        .map(RolloutUsage::raw_tuple);
                    if let Some(last) = &info.last_token_usage.0 {
                        let (lin, _lout, lcr, _lcw) = last.raw_tuple();
                        let prompt_used = if lcr <= lin {
                            lin
                        } else {
                            lin.saturating_add(lcr)
                        };
                        let used = last.total_tokens.0.unwrap_or(0).max(prompt_used);
                        if used > 0 {
                            summary.context_used_tokens = used;
                        }
                    }
                    if accumulate_tokens {
                        if let Some(tot) = info.total_token_usage.0 {
                            let t = tot.raw_tuple();
                            if recorded_totals.contains(&(t.0, t.1)) {
                                return None;
                            }
                            let delta = match *high_total {
                                None => {
                                    *high_total = Some(t);
                                    Some(t)
                                }
                                Some(prev) if t.0 >= prev.0 && t.1 >= prev.1 => {
                                    let d = (
                                        t.0.saturating_sub(prev.0),
                                        t.1.saturating_sub(prev.1),
                                        t.2.saturating_sub(prev.2),
                                        t.3.saturating_sub(prev.3),
                                    );
                                    *high_total = Some(t);
                                    (d.0 > 0 || d.1 > 0).then_some(d)
                                }
                                Some(_) => {
                                    *high_total = Some(t);
                                    if t.0 > 0 || t.1 > 0 {
                                        last_raw.or(Some(t))
                                    } else {
                                        None
                                    }
                                }
                            };
                            if let Some(d) = delta {
                                if let Some(pos) = pending_tur
                                    .iter()
                                    .position(|&u| u == d || last_raw == Some(u))
                                {
                                    pending_tur.remove(pos);
                                } else {
                                    add_raw_tokens(summary, d);
                                }
                            }
                        } else if let Some(l) = last_raw {
                            add_raw_tokens(summary, l);
                        }
                    }
                }
            }
            _ => {}
        },
        Some("response_item")
            if summary.title.is_none() && payload.role.as_deref() == Some("user") =>
        {
            if let Some(parts) = payload.content {
                for part in parts {
                    if let Some(text) = part.text.as_deref()
                        && let Some(t) = local_prompt_title(text)
                    {
                        summary.title = Some(t);
                        break;
                    }
                }
            }
        }
        _ => {}
    }
    observed_thread_total
}
