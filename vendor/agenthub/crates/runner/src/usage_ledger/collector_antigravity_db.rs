//! Antigravity SQLite conversation database (`conversations/<id>.db`) reader.
//!
//! Antigravity keeps per-conversation SQLite WAL databases under
//! `~/.gemini/antigravity/conversations/<id>.db` (and Insiders / CLI roots).
//! While message payloads are encrypted at rest, `steps.metadata`
//! (`exa.cortex_pb.CortexStepMetadata`) and `gen_metadata.data` are plain
//! protobufs containing exact nanosecond timestamps (`created_at`,
//! `viewable_at`, `finished_generating_at`), token counts (including
//! `cache_write`), vendor `response_id`, and the resolved model ID.

use std::ffi::OsString;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use super::*;

#[derive(Debug, Clone)]
struct RawAgStep {
    step_idx: i64,
    created_ms: i64,
    viewable_ms: Option<i64>,
    finished_ms: Option<i64>,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    response_id: String,
    gen_idx: i64,
    model: String,
}

/// Computes a WAL-aware [`FileMark`] combining the main `.db` file and its
/// sibling `-wal` file so live writes in WAL mode immediately invalidate cache.
pub(crate) fn live_sqlite_file_mark(db_path: &Path) -> Option<FileMark> {
    let (mut len, mut modified_ms) = live_file_mark(db_path)?;
    let wal_path = sibling_sqlite_path(db_path, "-wal");
    if let Some((wal_len, wal_mod)) = live_file_mark(&wal_path) {
        len = len.saturating_add(wal_len);
        modified_ms = modified_ms.max(wal_mod);
    }
    Some(FileMark { len, modified_ms })
}

fn sibling_sqlite_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os: OsString = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Strips a lone trailing lowercase letter deployment suffix from Google
/// Gemini deployment IDs (e.g. `gemini-3.8-flash-n` -> `gemini-3.8-flash`,
/// `gemini-4-argon-d` -> `gemini-4-argon`) while preserving multi-char tiers
/// like `-pro`, `-lite`, `-xhigh`, `-high`, or `-001`.
pub(crate) fn strip_gemini_deployment_suffix(raw: &str) -> &str {
    let s = raw.trim();
    if let Some((base, tail)) = s.rsplit_once('-')
        && tail.len() == 1
        && tail.as_bytes()[0].is_ascii_lowercase()
        && base.starts_with("gemini-")
        && base.len() > "gemini-".len()
    {
        return base;
    }
    s
}

/// Reads a protobuf varint from `buf`, returning `(value, remaining_slice)`.
fn pb_varint(buf: &[u8]) -> Option<(u64, &[u8])> {
    let mut val = 0u64;
    let mut shift = 0u32;
    for (idx, &b) in buf.iter().enumerate() {
        if idx >= 10 {
            return None;
        }
        val |= u64::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Some((val, &buf[idx + 1..]));
        }
        shift += 7;
    }
    None
}

/// Walks top-level fields of a protobuf wire message.
/// Invokes `on_field(field_num, varint_val, len_delimited_bytes)`.
fn pb_walk<'a>(mut buf: &'a [u8], mut on_field: impl FnMut(u32, u64, Option<&'a [u8]>)) -> bool {
    while !buf.is_empty() {
        let Some((tag, rest)) = pb_varint(buf) else {
            return false;
        };
        let num = (tag >> 3) as u32;
        if num == 0 {
            return false;
        }
        buf = rest;
        match tag & 7 {
            0 => {
                let Some((val, rest)) = pb_varint(buf) else {
                    return false;
                };
                buf = rest;
                on_field(num, val, None);
            }
            1 => {
                if buf.len() < 8 {
                    return false;
                }
                buf = &buf[8..];
            }
            2 => {
                let Some((len, rest)) = pb_varint(buf) else {
                    return false;
                };
                let Ok(len) = usize::try_from(len) else {
                    return false;
                };
                if rest.len() < len {
                    return false;
                }
                on_field(num, 0, Some(&rest[..len]));
                buf = &rest[len..];
            }
            5 => {
                if buf.len() < 4 {
                    return false;
                }
                buf = &buf[4..];
            }
            _ => return false,
        }
    }
    true
}

/// Decodes a `google.protobuf.Timestamp` (`1: seconds, 2: nanos`) into epoch ms.
fn pb_timestamp_ms(buf: &[u8]) -> Option<i64> {
    let mut sec = 0u64;
    let mut nanos = 0u64;
    let _ = pb_walk(buf, |num, val, bytes| {
        if bytes.is_some() {
            return;
        }
        match num {
            1 => sec = val,
            2 => nanos = val,
            _ => {}
        }
    });
    if sec == 0 || sec > (1u64 << 40) || nanos >= 1_000_000_000 {
        return None;
    }
    Some((sec as i64) * 1000 + (nanos as i64) / 1_000_000)
}

/// Extracts the model identifier from a `gen_metadata.data` protobuf:
/// outer field `1` -> inner field `19`, else `21`, else `22`.
pub(crate) fn parse_gen_model(buf: &[u8]) -> Option<String> {
    let mut named: [Option<&str>; 3] = [None, None, None];
    let _ = pb_walk(buf, |num, _, bytes| {
        if num != 1 {
            return;
        }
        let Some(inner) = bytes else {
            return;
        };
        let _ = pb_walk(inner, |n, _, b| {
            let Some(raw) = b else {
                return;
            };
            let Ok(text) = std::str::from_utf8(raw) else {
                return;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.len() > 200 {
                return;
            }
            match n {
                19 => named[0] = Some(trimmed),
                21 => named[1] = Some(trimmed),
                22 => named[2] = Some(trimmed),
                _ => {}
            }
        });
    });
    named.into_iter().flatten().next().map(|m| {
        let stripped = strip_gemini_deployment_suffix(m);
        normalize_usage_model_name(stripped).to_owned()
    })
}

/// Extracts one model call step from `steps.metadata` (`CortexStepMetadata`).
fn parse_step_metadata(step_idx: i64, buf: &[u8]) -> Option<RawAgStep> {
    let mut created_ms: Option<i64> = None;
    let mut viewable_ms: Option<i64> = None;
    let mut finished_ms: Option<i64> = None;
    let mut usage_bytes: Option<&[u8]> = None;
    let mut gen_idx: i64 = 0;

    let ok = pb_walk(buf, |num, _, bytes| match num {
        1 => {
            if let Some(b) = bytes {
                created_ms = pb_timestamp_ms(b);
            }
        }
        6 => {
            if let Some(b) = bytes {
                viewable_ms = pb_timestamp_ms(b);
            }
        }
        7 => {
            if let Some(b) = bytes {
                finished_ms = pb_timestamp_ms(b);
            }
        }
        9 => usage_bytes = bytes,
        20 => {
            if let Some(b) = bytes {
                let _ = pb_walk(b, |n, v, inner| {
                    if n == 3 && inner.is_none() {
                        gen_idx = v as i64;
                    }
                });
            }
        }
        _ => {}
    });
    if !ok {
        return None;
    }
    let created_ms = created_ms?;
    let usage = usage_bytes?;

    let mut input = 0u64;
    let mut output = 0u64;
    let mut cache_write = 0u64;
    let mut cache_read = 0u64;
    let mut response_id = String::new();
    let usage_ok = pb_walk(usage, |num, val, bytes| match (num, bytes) {
        (2, None) => input = val,
        (3, None) => output = val,
        (4, None) => cache_write = val,
        (5, None) => cache_read = val,
        (11, Some(b)) => {
            if let Ok(s) = std::str::from_utf8(b) {
                response_id = s.to_owned();
            }
        }
        _ => {}
    });
    if !usage_ok || (input == 0 && output == 0 && cache_read == 0 && cache_write == 0) {
        return None;
    }

    Some(RawAgStep {
        step_idx,
        created_ms,
        viewable_ms,
        finished_ms,
        input,
        output,
        cache_read,
        cache_write,
        response_id,
        gen_idx,
        model: String::new(),
    })
}

fn open_readonly_ag_db(db_path: &Path) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(db_path, flags) {
        Ok(c) => c,
        Err(_) => {
            // Only fall back to `immutable=1` when no active WAL data exists.
            let wal = sibling_sqlite_path(db_path, "-wal");
            let has_wal = fs::metadata(&wal).is_ok_and(|m| m.len() > 0);
            if has_wal {
                return None;
            }
            let uri_path = db_path.to_string_lossy().replace('\\', "/");
            let uri = format!("file:{uri_path}?mode=ro&immutable=1");
            Connection::open_with_flags(uri, flags | OpenFlags::SQLITE_OPEN_URI).ok()?
        }
    };
    let _ = conn.busy_timeout(Duration::from_millis(250));
    let _ = conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = -128;
         PRAGMA mmap_size = 0;",
    );
    Some(conn)
}

/// Reads all model calls from one Antigravity `conversations/<id>.db` SQLite
/// database inside a single read-only snapshot transaction.
///
/// Returns `None` when the database cannot be opened or does not contain a
/// readable `steps` table, allowing the caller to fall back to `transcript*.jsonl`.
pub(crate) fn read_antigravity_db_calls(
    db_path: &Path,
    session_id: &str,
    home: &Path,
    routed: &HashMap<String, String>,
    db_cwds: Option<&HashMap<String, String>>,
) -> Option<Vec<LedgerRecord>> {
    let conn = open_readonly_ag_db(db_path)?;
    let tx = conn.unchecked_transaction().ok()?;

    let mut models: HashMap<i64, String> = HashMap::new();
    if let Ok(mut stmt) = tx.prepare("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL")
        && let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
        })
    {
        for row in rows.flatten() {
            if let Some(m) = parse_gen_model(&row.1) {
                models.insert(row.0, m);
            }
        }
    }

    let mut stmt = tx
        .prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx")
        .ok()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
        })
        .ok()?;

    let mut merged: Vec<RawAgStep> = Vec::new();
    let mut by_response: HashMap<String, usize> = HashMap::new();
    for row in rows.flatten() {
        let Some(mut step) = parse_step_metadata(row.0, &row.1) else {
            continue;
        };
        if let Some(m) = models.get(&step.gen_idx) {
            step.model = m.clone();
        }
        if !step.response_id.is_empty()
            && let Some(&prev_idx) = by_response.get(&step.response_id)
        {
            let prev = &merged[prev_idx];
            step.created_ms = prev.created_ms;
            step.viewable_ms = prev.viewable_ms.or(step.viewable_ms);
            step.finished_ms = step.finished_ms.or(prev.finished_ms);
            if step.model.is_empty() {
                step.model = prev.model.clone();
            }
            merged[prev_idx] = step;
            continue;
        }
        if !step.response_id.is_empty() {
            by_response.insert(step.response_id.clone(), merged.len());
        }
        merged.push(step);
    }
    drop(stmt);
    let _ = tx.rollback();

    let ag_home = db_path.parent().and_then(|p| p.parent());
    let bare_id = session_id.strip_prefix("insiders-").unwrap_or(session_id);
    let cwd = db_cwds
        .and_then(|map| map.get(session_id).or_else(|| map.get(bare_id)))
        .map(String::as_str)
        .unwrap_or("");
    let cwd_arc = intern(cwd);
    let session_arc = intern(session_id);
    let mut fallback_model: Option<String> = None;

    let mut out = Vec::with_capacity(merged.len());
    for step in merged {
        let model = if !step.model.is_empty() {
            step.model
        } else {
            fallback_model
                .get_or_insert_with(|| {
                    crate::collectors::antigravity::resolve_antigravity_model_for_home(
                        home, ag_home,
                    )
                })
                .clone()
        };
        let (t, asked, duration_ms, ttft_ms) = match step.finished_ms {
            Some(ended) if ended >= step.created_ms => {
                let total = (ended - step.created_ms).max(1) as u64;
                let ttft = step
                    .viewable_ms
                    .filter(|&first| first >= step.created_ms && first <= ended)
                    .map(|first| (first - step.created_ms).max(1) as u64);
                (ended, step.created_ms, Some(total), ttft)
            }
            _ => (step.created_ms, step.created_ms, None, None),
        };
        let provider = resolve_provider_label("antigravity", &model, routed);
        let cost = calc_cost_split(
            &model,
            step.input,
            step.output,
            step.cache_read,
            step.cache_write,
        );
        let _ = step.step_idx;
        out.push(LedgerRecord {
            t,
            asked,
            agent: "antigravity",
            provider,
            model: intern(&model),
            session: Arc::clone(&session_arc),
            cwd: Arc::clone(&cwd_arc),
            input: step.input,
            output: step.output,
            cache_read: step.cache_read,
            cache_write: step.cache_write,
            duration_ms,
            ttft_ms,
            error: None,
            cost,
            retried: false,
            recovered: false,
        });
    }
    Some(out)
}
