//! Persistent low-memory SQLite metadata cache (`~/.agenthub/session_meta.db`)
//! and zero-allocation streaming line reader for large `.jsonl` transcripts.
//!
//! Avoids re-reading gigabytes of historical Claude/Antigravity transcripts on
//! every startup and allows in-RAM metadata caches to be evicted cleanly while
//! idle without causing disk re-read thrashing on the next incremental scan.

use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, UNIX_EPOCH},
};

use rusqlite::{Connection, OpenFlags, params};

const RECENT_LIVE_MARK_WINDOW_MS: i64 = 2 * 3_600_000;
const HOT_INCREMENTAL_RETENTION_MS: i64 = 5 * 60_000;
const HOT_INCREMENTAL_MAX_ENTRIES: usize = 16;
const META_CACHE_SCHEMA_VERSION: i64 = 2;

static META_DB_WRITE_LOCK: Mutex<()> = Mutex::new(());

pub(crate) const KIND_CLAUDE_SESSION: &str = "claude_session";
pub(crate) const KIND_CLAUDE_SUBAGENT: &str = "claude_subagent";
pub(crate) const KIND_ANTIGRAVITY_METRICS: &str = "antigravity_metrics";
pub(crate) const KIND_MIRROR_FINGERPRINTS: &str = "mirror_fingerprints";

const FAST_JSONL_LINE_CAP: usize = 64 * 1024;

macro_rules! fill_buf_retry {
    ($reader:expr) => {
        loop {
            match $reader.fill_buf() {
                Ok(buf) => break buf,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            }
        }
    };
}

/// Fast `(file_len, modified_ms)` stat that avoids opening a Win32 handle
/// (`CreateFileW`) for historical files untouched for more than 2 hours,
/// unless `force_live` is requested (e.g. a known running/resumed session).
pub(crate) fn fast_file_mark_with_live(
    path: &Path,
    dir_entry_meta: Option<&fs::Metadata>,
    force_live: bool,
) -> Option<(u64, i64)> {
    if force_live {
        if let Some(live) = crate::usage_ledger::live_file_mark(path) {
            return Some(live);
        }
    }
    let meta = match dir_entry_meta {
        Some(m) => m.clone(),
        None => fs::metadata(path).ok()?,
    };
    if !meta.is_file() {
        return None;
    }
    let dir_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let now_ms = chrono::Utc::now().timestamp_millis();
    if dir_mtime == 0 || now_ms.saturating_sub(dir_mtime) <= RECENT_LIVE_MARK_WINDOW_MS {
        if let Some(live) = crate::usage_ledger::live_file_mark(path) {
            return Some(live);
        }
    }
    Some((meta.len(), dir_mtime))
}

pub(crate) fn fast_file_mark(
    path: &Path,
    dir_entry_meta: Option<&fs::Metadata>,
) -> Option<(u64, i64)> {
    fast_file_mark_with_live(path, dir_entry_meta, false)
}

fn meta_db_path() -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    super::home_dir().map(|h| h.join(".agenthub").join("session_meta.db"))
}

fn open_meta_db_read_only(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_millis(1500))?;
    let _ = conn.execute_batch(
        "PRAGMA temp_store = FILE;
         PRAGMA cache_size = -128;
         PRAGMA mmap_size = 0;",
    );
    Ok(conn)
}

fn open_meta_db_rw(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_millis(2000))?;
    // DELETE journal avoids persistent -wal/-shm sidecars so SQLITE_OPEN_READ_ONLY
    // readers never fail with SQLITE_READONLY_RECOVERY after an unclean shutdown.
    conn.execute_batch(
        "PRAGMA journal_mode = DELETE;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = -128;
         PRAGMA mmap_size = 0;",
    )?;
    conn.execute_batch("BEGIN IMMEDIATE;")?;
    let init_res = (|| -> rusqlite::Result<()> {
        let ver: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS file_meta_cache (
                kind TEXT NOT NULL,
                path TEXT NOT NULL,
                file_len INTEGER NOT NULL,
                modified_ms INTEGER NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (kind, path)
            );",
        )?;
        if ver != META_CACHE_SCHEMA_VERSION {
            conn.execute_batch(&format!(
                "DELETE FROM file_meta_cache; PRAGMA user_version = {META_CACHE_SCHEMA_VERSION};"
            ))?;
        }
        Ok(())
    })();
    match init_res {
        Ok(()) => conn.execute_batch("COMMIT;")?,
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK;");
            return Err(err);
        }
    }
    Ok(conn)
}

pub(crate) type CachedMetaMap = HashMap<String, (u64, i64, String)>;

/// Loads all cached metadata rows for `kind` into a short-lived map and
/// immediately closes SQLite (releasing all page buffers).
pub(crate) fn load_meta_kind(kind: &str) -> CachedMetaMap {
    let Some(db_path) = meta_db_path() else {
        return HashMap::new();
    };
    if !db_path.is_file() {
        return HashMap::new();
    }
    let Ok(conn) = open_meta_db_read_only(&db_path) else {
        return HashMap::new();
    };
    let ver: i64 = conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .unwrap_or(0);
    if ver != META_CACHE_SCHEMA_VERSION {
        let _ = conn.execute_batch("PRAGMA shrink_memory;");
        return HashMap::new();
    }
    let mut out = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT path, file_len, modified_ms, payload_json FROM file_meta_cache WHERE kind = ?1",
    ) && let Ok(mut rows) = stmt.query([kind])
    {
        while let Ok(Some(row)) = rows.next() {
            if let (Ok(path), Ok(len), Ok(mtime), Ok(payload)) = (
                row.get::<_, String>(0),
                row.get::<_, i64>(1),
                row.get::<_, i64>(2),
                row.get::<_, String>(3),
            ) {
                out.insert(path, (len.max(0) as u64, mtime, payload));
            }
        }
    }
    let _ = conn.execute_batch("PRAGMA shrink_memory;");
    out
}

/// Persists newly parsed or updated metadata rows in one short transaction and
/// immediately releases SQLite page buffers.
pub(crate) fn upsert_meta_batch(kind: &str, entries: &[(String, u64, i64, String)]) {
    if entries.is_empty() {
        return;
    }
    let Some(db_path) = meta_db_path() else {
        return;
    };
    let _write_guard = META_DB_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(mut conn) = open_meta_db_rw(&db_path) else {
        return;
    };
    if let Ok(tx) = conn.transaction() {
        if let Ok(mut stmt) = tx.prepare(
            "INSERT INTO file_meta_cache(kind, path, file_len, modified_ms, payload_json)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(kind, path) DO UPDATE SET
                 file_len = excluded.file_len,
                 modified_ms = excluded.modified_ms,
                 payload_json = excluded.payload_json",
        ) {
            for (path, len, mtime, payload) in entries {
                let _ = stmt.execute(params![kind, path, *len as i64, *mtime, payload]);
            }
        }
        let _ = tx.commit();
    }
    let _ = conn.execute_batch("PRAGMA shrink_memory;");
}

/// Removes deleted or stale cache keys for `kind` so `session_meta.db` stays bounded.
pub(crate) fn delete_meta_keys(kind: &str, keys: &[String]) {
    if keys.is_empty() {
        return;
    }
    let Some(db_path) = meta_db_path() else {
        return;
    };
    if !db_path.is_file() {
        return;
    }
    let _write_guard = META_DB_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(mut conn) = open_meta_db_rw(&db_path) else {
        return;
    };
    if let Ok(tx) = conn.transaction() {
        if let Ok(mut stmt) =
            tx.prepare("DELETE FROM file_meta_cache WHERE kind = ?1 AND path = ?2")
        {
            for key in keys {
                let _ = stmt.execute(params![kind, key]);
            }
        }
        let _ = tx.commit();
    }
    let _ = conn.execute_batch("PRAGMA shrink_memory;");
}

pub(crate) type PersistedMirrorEntry = (
    [u8; 32],
    Vec<crate::conversation::TranscriptFileFingerprint>,
);

/// Loads persisted `LiveTranscriptMirror` `(items_hash, file_fingerprints)` pairs
/// so warm restarts verify unchanged sessions via `stat()` ONLY when the saved
/// fingerprint set matches the `items_hash` committed in `remote_journal.db`.
pub(crate) fn load_mirror_fingerprints() -> HashMap<String, PersistedMirrorEntry> {
    let raw = load_meta_kind(KIND_MIRROR_FINGERPRINTS);
    let mut out = HashMap::with_capacity(raw.len());
    for (hub_id, (_, _, payload)) in raw {
        if let Ok((items_hash, entries)) =
            serde_json::from_str::<([u8; 32], Vec<(String, u64, Option<u128>)>)>(&payload)
        {
            let fps = entries
                .into_iter()
                .map(|(path, len, mtime_ns)| {
                    let st = mtime_ns.map(|ns| {
                        let secs = (ns / 1_000_000_000) as u64;
                        let nanos = (ns % 1_000_000_000) as u32;
                        UNIX_EPOCH + Duration::new(secs, nanos)
                    });
                    (PathBuf::from(path), len, st)
                })
                .collect();
            out.insert(hub_id, (items_hash, fps));
        }
    }
    out
}

/// Persists updated `LiveTranscriptMirror` `(hub_id, items_hash, fingerprints)` entries.
pub(crate) fn save_mirror_fingerprints(
    entries: &[(
        String,
        [u8; 32],
        Vec<crate::conversation::TranscriptFileFingerprint>,
    )],
) {
    if entries.is_empty() {
        return;
    }
    let mut batch = Vec::with_capacity(entries.len());
    for (hub_id, items_hash, fps) in entries {
        let wire: Vec<(String, u64, Option<u128>)> = fps
            .iter()
            .map(|(p, len, mtime)| {
                let ns = mtime
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos());
                (p.to_string_lossy().into_owned(), *len, ns)
            })
            .collect();
        if let Ok(json) = serde_json::to_string(&(*items_hash, wire)) {
            batch.push((hub_id.clone(), fps.len() as u64, 0_i64, json));
        }
    }
    upsert_meta_batch(KIND_MIRROR_FINGERPRINTS, &batch);
}

/// Result of reading one `\n`-delimited JSONL line into a bounded scratch buffer.
pub(crate) enum JsonlLine {
    Eof,
    /// Complete line fits in `scratch` (<= 64 KiB); parse via `from_slice`.
    Slice {
        terminated: bool,
        consumed: u64,
    },
    /// Line exceeded `scratch` cap; parse prefix `scratch` chained with `LineSliceReader`.
    Overflow {
        prefix_consumed: u64,
    },
}

/// Reads up to `64 KiB` of the next `\n`-delimited line into `scratch`.
pub(crate) fn read_jsonl_line_bounded<R: BufRead>(
    reader: &mut R,
    scratch: &mut Vec<u8>,
) -> io::Result<JsonlLine> {
    scratch.clear();
    let first = fill_buf_retry!(reader);
    if first.is_empty() {
        return Ok(JsonlLine::Eof);
    }
    let mut consumed = 0_u64;
    while scratch.len() < FAST_JSONL_LINE_CAP {
        let buf = fill_buf_retry!(reader);
        if buf.is_empty() {
            return Ok(JsonlLine::Slice {
                terminated: false,
                consumed,
            });
        }
        let room = FAST_JSONL_LINE_CAP - scratch.len();
        if let Some(nl) = memchr::memchr(b'\n', buf) {
            if nl <= room {
                scratch.extend_from_slice(&buf[..nl]);
                reader.consume(nl + 1);
                consumed = consumed.saturating_add((nl + 1) as u64);
                return Ok(JsonlLine::Slice {
                    terminated: true,
                    consumed,
                });
            }
            scratch.extend_from_slice(&buf[..room]);
            reader.consume(room);
            consumed = consumed.saturating_add(room as u64);
            return Ok(JsonlLine::Overflow {
                prefix_consumed: consumed,
            });
        }
        let take = buf.len().min(room);
        scratch.extend_from_slice(&buf[..take]);
        reader.consume(take);
        consumed = consumed.saturating_add(take as u64);
    }
    Ok(JsonlLine::Overflow {
        prefix_consumed: consumed,
    })
}

/// Reads and deserializes one `\n`-delimited JSONL line into an owned `T`.
pub(crate) fn read_jsonl_line_owned<T: serde::de::DeserializeOwned, R: BufRead>(
    reader: &mut R,
    scratch: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<Option<Result<T, serde_json::Error>>> {
    match read_jsonl_line_bounded(reader, scratch)? {
        JsonlLine::Eof => Ok(None),
        JsonlLine::Slice { .. } => Ok(Some(serde_json::from_slice(scratch))),
        JsonlLine::Overflow { .. } => {
            let mut tail = LineSliceReader::new(reader, max_bytes.saturating_sub(scratch.len()));
            let mut chained = io::Cursor::new(&scratch[..]).chain(&mut tail);
            let res = serde_json::from_reader(&mut chained);
            tail.finish_line()?;
            Ok(Some(res))
        }
    }
}

/// Evicts cold in-RAM transcript metadata caches while retaining a small hot set
/// (<= 16 actively modified files within 5m) for O(1) incremental append seeking.
pub(crate) fn clear_all_transcript_meta_ram_caches() {
    let hot_cutoff_ms = chrono::Utc::now()
        .timestamp_millis()
        .saturating_sub(HOT_INCREMENTAL_RETENTION_MS);
    if let Ok(mut g) = super::claude_metadata::transcript_metadata_cache().write() {
        let mut kept = 0usize;
        g.retain_entries(|_, state| {
            if kept < HOT_INCREMENTAL_MAX_ENTRIES && state.is_hot_since(hot_cutoff_ms) {
                kept += 1;
                true
            } else {
                false
            }
        });
    }
    if let Ok(mut g) = super::claude_subagent::subagent_cache().write() {
        g.clear_and_shrink();
    }
    super::antigravity::clear_antigravity_transcript_cache();
    super::codex_rollout::clear_codex_rollout_caches_retaining_hot(
        hot_cutoff_ms,
        HOT_INCREMENTAL_MAX_ENTRIES,
    );
}

/// Streaming `Read` adapter over a single `\n`-delimited line from a `BufRead`.
///
/// Allows `serde_json::Deserializer::from_reader` to parse huge `.jsonl` lines
/// containing megabytes of base64 screenshots directly through an 8 KiB buffer
/// with zero heap allocation for skipped fields (`IgnoredAny`).
pub(crate) struct LineSliceReader<'a, R: BufRead> {
    inner: &'a mut R,
    max_bytes: usize,
    read_bytes: usize,
    total_consumed: u64,
    hit_eol: bool,
    hit_eof: bool,
    exceeded: bool,
}

impl<'a, R: BufRead> LineSliceReader<'a, R> {
    pub(crate) fn new(inner: &'a mut R, max_bytes: usize) -> Self {
        Self {
            inner,
            max_bytes,
            read_bytes: 0,
            total_consumed: 0,
            hit_eol: false,
            hit_eof: false,
            exceeded: false,
        }
    }

    pub(crate) fn hit_eol(&self) -> bool {
        self.hit_eol
    }

    pub(crate) fn total_consumed(&self) -> u64 {
        self.total_consumed
    }

    /// Consumes any remaining bytes of the current line up to and including `\n`.
    pub(crate) fn finish_line(&mut self) -> io::Result<()> {
        while !self.hit_eol && !self.hit_eof {
            let buf = fill_buf_retry!(self.inner);
            if buf.is_empty() {
                self.hit_eof = true;
                break;
            }
            if let Some(at) = memchr::memchr(b'\n', buf) {
                let step = at + 1;
                self.inner.consume(step);
                self.total_consumed = self.total_consumed.saturating_add(step as u64);
                self.hit_eol = true;
                break;
            }
            let n = buf.len();
            self.inner.consume(n);
            self.total_consumed = self.total_consumed.saturating_add(n as u64);
        }
        Ok(())
    }
}

impl<R: BufRead> Read for LineSliceReader<'_, R> {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        if self.hit_eol || self.hit_eof || self.exceeded || dst.is_empty() {
            return Ok(0);
        }
        let available = fill_buf_retry!(self.inner);
        if available.is_empty() {
            self.hit_eof = true;
            return Ok(0);
        }
        let remaining_budget = self.max_bytes.saturating_sub(self.read_bytes);
        if remaining_budget == 0 {
            self.exceeded = true;
            return Ok(0);
        }
        // O(1) fast path for single-byte readers such as `serde_json::IoRead`.
        if dst.len() == 1 {
            let b = available[0];
            if b == b'\n' {
                self.inner.consume(1);
                self.total_consumed = self.total_consumed.saturating_add(1);
                self.hit_eol = true;
                return Ok(0);
            }
            dst[0] = b;
            self.inner.consume(1);
            self.total_consumed = self.total_consumed.saturating_add(1);
            self.read_bytes = self.read_bytes.saturating_add(1);
            return Ok(1);
        }
        let scan_len = available.len().min(dst.len()).min(remaining_budget);
        let window = &available[..scan_len];
        let (slice_len, found_nl) = match memchr::memchr(b'\n', window) {
            Some(at) => (at, true),
            None => (scan_len, false),
        };
        dst[..slice_len].copy_from_slice(&window[..slice_len]);
        self.read_bytes = self.read_bytes.saturating_add(slice_len);
        if found_nl || available.get(slice_len) == Some(&b'\n') {
            let step = slice_len + 1;
            self.inner.consume(step);
            self.total_consumed = self.total_consumed.saturating_add(step as u64);
            self.hit_eol = true;
        } else {
            self.inner.consume(slice_len);
            self.total_consumed = self.total_consumed.saturating_add(slice_len as u64);
            if slice_len == remaining_budget {
                self.exceeded = true;
            }
        }
        Ok(slice_len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::io::BufReader;

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    struct SampleRow {
        id: String,
        count: u64,
    }

    #[test]
    fn read_jsonl_line_owned_streams_oversized_lines_and_keeps_next_line_aligned() {
        let huge_blob = "A".repeat(FAST_JSONL_LINE_CAP + 40_000);
        let payload = format!(
            "{{\"id\":\"first\",\"blob\":\"{huge_blob}\",\"count\":7}}\n{{\"id\":\"second\",\"count\":42}}\n"
        );
        let mut reader = BufReader::with_capacity(4096, payload.as_bytes());
        let mut scratch = Vec::new();

        let row1 = read_jsonl_line_owned::<SampleRow, _>(&mut reader, &mut scratch, 256 * 1024)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            row1,
            SampleRow {
                id: "first".to_owned(),
                count: 7,
            }
        );
        assert!(scratch.len() <= FAST_JSONL_LINE_CAP);

        let row2 = read_jsonl_line_owned::<SampleRow, _>(&mut reader, &mut scratch, 256 * 1024)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            row2,
            SampleRow {
                id: "second".to_owned(),
                count: 42,
            }
        );

        let eof =
            read_jsonl_line_owned::<SampleRow, _>(&mut reader, &mut scratch, 256 * 1024).unwrap();
        assert!(eof.is_none());
    }

    #[test]
    fn line_slice_reader_handles_single_byte_reads_and_finish_line() {
        let data = b"hello world\nsecond\n";
        let mut reader = BufReader::with_capacity(4, &data[..]);
        let mut line = LineSliceReader::new(&mut reader, 5);
        let mut out = Vec::new();
        let mut byte = [0u8; 1];
        while line.read(&mut byte).unwrap() == 1 {
            out.push(byte[0]);
        }
        assert_eq!(out, b"hello");
        line.finish_line().unwrap();

        let mut line2 = LineSliceReader::new(&mut reader, 64);
        let mut out2 = String::new();
        line2.read_to_string(&mut out2).unwrap();
        assert_eq!(out2, "second");
    }
}
