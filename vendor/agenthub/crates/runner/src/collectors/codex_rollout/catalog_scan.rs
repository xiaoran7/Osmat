use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
    time::Duration,
};

use super::{
    ROLLOUT_LINE_LIMIT, RolloutSummaryState, TokenCounts, apply_catalog_line, catalog_cache,
    finalize_summary_totals,
};
use crate::usage_ledger::{contains, read_bounded_ledger_line};

pub(super) const FAST_SCAN_MIN_BYTES: u64 = 768 * 1024;
const FAST_SCAN_HEAD_MAX_BYTES: u64 = 256 * 1024;
const FAST_SCAN_TAIL_BYTES: u64 = 512 * 1024;
const LARGE_ZST_DEFER_BYTES: u64 = 64 * 1024;

/// Returns `true` when `path` is a large compressed `.jsonl.zst` archive whose
/// catalog cache is cold and `state_5.sqlite` already provides complete catalog
/// metadata (avoiding hundreds of MiB of synchronous zstd decompression on cold start).
pub(crate) fn should_defer_large_zst_rollout(
    path: &Path,
    has_cwd: bool,
    has_model: bool,
    has_title: bool,
    has_tokens: bool,
    archived: bool,
) -> bool {
    if !(has_cwd && has_model && has_title && has_tokens) {
        return false;
    }
    if !path
        .file_name()
        .and_then(|v| v.to_str())
        .is_some_and(|n| n.ends_with(".zst"))
    {
        return false;
    }
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() <= LARGE_ZST_DEFER_BYTES {
        return false;
    }
    if let Some(stamp) = catalog_cache::FileStamp::of(&meta)
        && catalog_cache::read(path, &stamp).is_some()
    {
        return false;
    }
    if archived {
        return true;
    }
    meta.modified()
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age >= Duration::from_secs(3600))
}

fn record_type(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let kind = bytes.strip_prefix(b"\"type\":\"")?;
    let end = memchr::memchr(b'"', kind)?;
    Some((&kind[..end], &kind[end + 1..]))
}

pub(super) fn catalog_record(line: &[u8], need_title: bool) -> Option<bool> {
    let timestamp = line.strip_prefix(b"{\"timestamp\":\"")?;
    let end = memchr::memchr(b'"', timestamp)?;
    let mut fields = &timestamp[end + 1..];
    if let Some(ordinal) = fields.strip_prefix(b",\"ordinal\":") {
        let end = ordinal.iter().position(|byte| !byte.is_ascii_digit())?;
        fields = &ordinal[end..];
    }
    let (kind, tail) = record_type(fields.strip_prefix(b",")?)?;
    match kind {
        b"session_meta" | b"turn_context" | b"token_usage_record" | b"compacted" => Some(true),
        b"event_msg" => {
            let (event, _) = record_type(tail.strip_prefix(b",\"payload\":{")?)?;
            Some(
                matches!(
                    event,
                    b"thread_settings_applied" | b"task_started" | b"token_count"
                ) || (need_title && event == b"user_message"),
            )
        }
        b"response_item" if need_title => {
            let (item, _) = record_type(tail.strip_prefix(b",\"payload\":{")?)?;
            match item {
                b"message" => Some(contains(tail, b"\"role\":\"user\"")),
                b"function_call_output" | b"function_call" | b"reasoning" => Some(false),
                _ => None,
            }
        }
        _ => Some(false),
    }
}

pub(super) fn visit_catalog_lines(reader: &mut impl BufRead, mut visit: impl FnMut(&[u8])) -> bool {
    let mut spill = Vec::new();
    loop {
        match reader.fill_buf() {
            Ok([]) => return true,
            Ok(bytes) => {
                if let Some(end) = memchr::memchr(b'\n', bytes) {
                    if end <= ROLLOUT_LINE_LIMIT {
                        visit(&bytes[..end]);
                    }
                    reader.consume(end + 1);
                    continue;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return false,
        }
        let Ok((_, terminated, oversized)) =
            read_bounded_ledger_line(reader, &mut spill, ROLLOUT_LINE_LIMIT)
        else {
            return false;
        };
        if !oversized {
            visit(&spill);
        }
        if !terminated {
            return false;
        }
        if spill.capacity() > 512 * 1024 {
            spill = Vec::new();
        } else {
            spill.clear();
        }
    }
}

/// Fast head+tail scan for large plain `.jsonl` rollouts.
///
/// Modern Codex rollouts record authoritative cumulative `thread_token_usage`
/// inside every `token_usage_record` (and `compacted.latest_token_usage_record`),
/// while `session_meta` / first user title live near the start and latest model,
/// timestamp, and context usage live near the end. When the tail yields an
/// authoritative cumulative `thread_token_usage`, this avoids reading megabytes
/// of middle tool-output blobs. Otherwise returns `None` so the caller falls
/// back to a full streaming scan with zero fidelity loss on legacy rollouts.
pub(super) fn try_scan_large_rollout_head_tail(
    file: &mut fs::File,
    file_len: u64,
    state: &mut RolloutSummaryState,
) -> Option<bool> {
    if file_len <= FAST_SCAN_MIN_BYTES {
        return None;
    }
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut head_reader =
        BufReader::with_capacity(64 * 1024, (&mut *file).take(FAST_SCAN_HEAD_MAX_BYTES));
    let mut head_state = RolloutSummaryState::default();
    head_state.summary.session_id = state.summary.session_id.clone();
    head_state.summary.last_activity_at_ms = state.summary.last_activity_at_ms;
    let mut line_buf = Vec::new();
    let mut head_lines = 0usize;
    while head_lines < 64 {
        line_buf.clear();
        let Ok((n, terminated, oversized)) =
            read_bounded_ledger_line(&mut head_reader, &mut line_buf, ROLLOUT_LINE_LIMIT)
        else {
            break;
        };
        if n == 0 || !terminated {
            break;
        }
        head_lines += 1;
        if !oversized {
            let _ = apply_catalog_line(&line_buf, &mut head_state, false);
        }
        if head_state.summary.cwd.is_some()
            && head_state.summary.title.is_some()
            && head_state.summary.model.is_some()
            && head_state.summary.context_window_tokens > 0
        {
            break;
        }
    }

    let tail_start = file_len.saturating_sub(FAST_SCAN_TAIL_BYTES);
    file.seek(SeekFrom::Start(tail_start)).ok()?;
    let mut tail_reader = BufReader::with_capacity(
        64 * 1024,
        (&mut *file).take(file_len.saturating_sub(tail_start)),
    );
    // Discard the partial line at the seek boundary.
    let mut discard = Vec::new();
    let (_, skipped_nl, _) =
        read_bounded_ledger_line(&mut tail_reader, &mut discard, ROLLOUT_LINE_LIMIT).ok()?;
    if !skipped_nl {
        return None;
    }

    let mut tail_state = RolloutSummaryState::default();
    tail_state.summary.session_id = head_state.summary.session_id.clone();
    tail_state.summary.cwd = head_state.summary.cwd.clone();
    tail_state.summary.title = head_state.summary.title.clone();
    tail_state.summary.model = head_state.summary.model.clone();
    tail_state.summary.reasoning_effort = head_state.summary.reasoning_effort.clone();
    tail_state.summary.context_window_tokens = head_state.summary.context_window_tokens;
    tail_state.summary.context_used_tokens = head_state.summary.context_used_tokens;
    tail_state.summary.parent_id = head_state.summary.parent_id.clone();
    tail_state.summary.subagent_depth = head_state.summary.subagent_depth;
    tail_state.summary.subagent_kind = head_state.summary.subagent_kind.clone();
    tail_state.summary.last_activity_at_ms = head_state.summary.last_activity_at_ms;
    tail_state.summary.last_event_at_ms = head_state.summary.last_event_at_ms;

    let mut latest_thread_total: Option<TokenCounts> = None;
    let complete = visit_catalog_lines(&mut tail_reader, |line| {
        if let Some(tot) = apply_catalog_line(line, &mut tail_state, false) {
            latest_thread_total = Some(tot);
        }
    });

    let thread_total = latest_thread_total.filter(|&(i, o, _, _)| i > 0 || o > 0)?;
    let (raw_in, raw_out, cached, cw) = thread_total;
    let uncached = raw_in.saturating_sub(cached.saturating_add(cw));
    tail_state.summary.input_tokens = uncached;
    tail_state.summary.prompt_tokens = raw_in;
    tail_state.summary.completion_tokens = raw_out;
    tail_state.summary.cache_read_tokens = cached;
    tail_state.summary.cache_write_tokens = cw;
    tail_state.summary.request_count = tail_state.summary.request_count.max(1);
    tail_state.high_total = Some(thread_total);
    tail_state
        .recorded_totals
        .insert((thread_total.0, thread_total.1));
    finalize_summary_totals(&mut tail_state.summary);
    *state = tail_state;
    Some(complete)
}
