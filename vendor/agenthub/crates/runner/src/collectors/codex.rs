use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, RwLock},
    time::{Duration, SystemTime},
};

use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

use super::*;

/// Reads Codex's metadata-only state database when an app-server executable is
/// unavailable (notably for Microsoft Store installs). Message bodies live in
/// rollout JSONL files and are intentionally never opened here.
pub fn collect_codex_local_threads(limit: u32) -> Result<Value, CollectorError> {
    collect_codex_local_threads_shared(limit).map(Arc::unwrap_or_clone)
}

pub fn collect_codex_local_threads_shared(limit: u32) -> Result<Arc<Value>, CollectorError> {
    let Some(database) = discover_codex_state_database()? else {
        return Ok(Arc::new(json!({ "data": [], "nextCursor": null })));
    };
    collect_codex_local_threads_shared_from(&database, limit)
}

struct CodexLocalThreadsCache {
    db_path: PathBuf,
    limit: u32,
    rollout_generation: u64,
    db_len: u64,
    db_mtime: Option<SystemTime>,
    wal_len: u64,
    wal_mtime: Option<SystemTime>,
    data: Arc<Vec<u8>>,
}

fn codex_threads_cache() -> &'static RwLock<Option<CodexLocalThreadsCache>> {
    static CACHE: OnceLock<RwLock<Option<CodexLocalThreadsCache>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

pub(crate) fn release_codex_catalog() {
    if let Ok(mut guard) = codex_threads_cache().write() {
        *guard = None;
    }
    if let Ok(mut guard) = history_cache().write() {
        *guard = None;
    }
    super::codex_enrich::clear_enrichment_rows();
}

pub fn collect_codex_local_threads_from(
    database: &Path,
    limit: u32,
) -> Result<Value, CollectorError> {
    collect_codex_local_threads_shared_from(database, limit).map(Arc::unwrap_or_clone)
}

pub fn collect_codex_local_threads_shared_from(
    database: &Path,
    limit: u32,
) -> Result<Arc<Value>, CollectorError> {
    let rollout_generation = crate::live_watcher::fs_change_seq_codex();
    let db_meta = fs::metadata(database).ok();
    let db_len = db_meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = db_meta.and_then(|m| m.modified().ok());
    let wal_path = database.with_file_name(format!(
        "{}-wal",
        database
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state_5.db")
    ));
    let wal_meta = fs::metadata(&wal_path).ok();
    let wal_len = wal_meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let wal_mtime = wal_meta.and_then(|m| m.modified().ok());
    if let Ok(guard) = codex_threads_cache().read()
        && let Some(ref c) = *guard
        && c.db_path == database
        && c.limit == limit
        && c.rollout_generation == rollout_generation
        && c.db_len == db_len
        && c.db_mtime == mtime
        && c.wal_len == wal_len
        && c.wal_mtime == wal_mtime
    {
        let data = Arc::clone(&c.data);
        drop(guard);
        if let Ok(bytes) = zstd::decode_all(data.as_slice())
            && let Ok(threads) = serde_json::from_slice(&bytes)
        {
            return Ok(Arc::new(threads));
        }
    }

    let program = "Codex local state".to_owned();
    let connection = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|source| CollectorError::Database {
        program: program.clone(),
        source,
    })?;
    let _ = connection.busy_timeout(Duration::from_millis(500));
    let columns = connection
        .prepare("PRAGMA table_info(threads)")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<HashSet<_>, _>>()
        })
        .map_err(|source| CollectorError::Database {
            program: program.clone(),
            source,
        })?;
    if !columns.contains("id") || !columns.contains("cwd") {
        return Ok(Arc::new(json!({ "data": [], "nextCursor": null })));
    }

    let created = seconds_expression(&columns, "created_at_ms", "created_at");
    let updated = seconds_expression(&columns, "updated_at_ms", "updated_at");
    let recency = seconds_expression(&columns, "recency_at_ms", "recency_at");
    let created_ms = millis_expression(&columns, "created_at_ms", "created_at");
    let updated_ms = millis_expression(&columns, "updated_at_ms", "updated_at");
    let recency_ms = millis_expression(&columns, "recency_at_ms", "recency_at");
    let source = match (
        columns.contains("thread_source"),
        columns.contains("source"),
    ) {
        (true, true) => "COALESCE(NULLIF(thread_source, ''), source, '')",
        (true, false) => "COALESCE(thread_source, '')",
        (false, true) => "COALESCE(source, '')",
        (false, false) => "''",
    };
    let order_by = if columns.contains("recency_at_ms") {
        "recency_at_ms"
    } else if columns.contains("recency_at") {
        "recency_at"
    } else if columns.contains("updated_at_ms") {
        "updated_at_ms"
    } else {
        "updated_at"
    };
    let model_expr = optional_column(&columns, &["model"]);
    let tokens_expr = optional_column(&columns, &["tokens_used"]);
    let archived_expr = if columns.contains("archived") {
        "COALESCE(archived, 0)"
    } else {
        "0"
    };
    let rollout_expr = optional_column(&columns, &["rollout_path"]);
    let title_cols: Vec<&str> = ["name", "title"]
        .into_iter()
        .filter(|c| columns.contains(*c))
        .collect();
    // Privacy: check title presence as a boolean only; never select raw DB title/preview text here.
    let has_title_expr = if title_cols.is_empty() {
        "0".to_owned()
    } else {
        let non_empty: Vec<String> = title_cols
            .iter()
            .map(|c| format!("NULLIF(TRIM({c}), '')"))
            .collect();
        let coalesced = if non_empty.len() == 1 {
            non_empty[0].clone()
        } else {
            format!("COALESCE({})", non_empty.join(", "))
        };
        format!("CASE WHEN {coalesced} IS NOT NULL THEN 1 ELSE 0 END")
    };

    let root = database.parent().unwrap_or_else(|| Path::new("."));
    let session_titles = super::codex_rollout::load_codex_session_index(root);
    let rollout_index = super::codex_rollout::discover_codex_rollout_index(root);
    let history_counts = load_codex_history_counts(&root.join("thread_history_1.sqlite"));

    let sql = format!(
        "SELECT id, cwd, {created}, {updated}, {recency}, {source}, {model_expr}, {tokens_expr}, {created_ms}, {updated_ms}, {recency_ms}, {archived_expr}, {rollout_expr}, {has_title_expr} FROM threads ORDER BY {order_by} DESC LIMIT ?1"
    );
    let mut statement = connection
        .prepare(&sql)
        .map_err(|source| CollectorError::Database {
            program: program.clone(),
            source,
        })?;
    let mut seen_ids = HashSet::new();
    let mut rows = statement
        .query_map([i64::from(limit)], |row| {
            let id = row.get::<_, String>(0)?;
            let raw_cwd = row.get::<_, String>(1).unwrap_or_default();
            let cwd = super::codex_enrich::strip_windows_verbatim(&raw_cwd);
            let created_at = row.get::<_, Option<i64>>(2)?.unwrap_or_default();
            let updated_at = row.get::<_, Option<i64>>(3)?.unwrap_or_default();
            let recency_at = row.get::<_, Option<i64>>(4)?.unwrap_or_default();
            let source = row
                .get::<_, String>(5)
                .unwrap_or_else(|_| "localStore".to_owned());
            let mut model = row.get::<_, Option<String>>(6).ok().flatten();
            let tokens_used = row
                .get::<_, Option<i64>>(7)
                .ok()
                .flatten()
                .unwrap_or(0)
                .max(0) as u64;
            let c_ms = row.get::<_, Option<i64>>(8)?.unwrap_or_default();
            let u_ms = row.get::<_, Option<i64>>(9)?.unwrap_or_default();
            let r_ms = row.get::<_, Option<i64>>(10)?.unwrap_or_default();
            let archived = row.get::<_, i64>(11).unwrap_or(0) != 0;
            let rollout_opt = row.get::<_, Option<String>>(12).ok().flatten();
            let has_db_title = row.get::<_, i64>(13).unwrap_or(0) != 0;
            let mut last_activity_at_ms = r_ms.max(u_ms).max(c_ms);

            let resolved_rollout = super::codex_rollout::resolve_codex_rollout_path(
                root,
                rollout_opt.as_deref(),
                &id,
                &rollout_index,
            );
            let running = resolved_rollout
                .as_deref()
                .filter(|_| !archived)
                .and_then(super::codex_rollout::codex_rollout_running_state);
            let rollout_summary = resolved_rollout
                .filter(|p| {
                    !super::codex_rollout::should_defer_large_zst_rollout(
                        p,
                        !cwd.is_empty(),
                        model.as_deref().is_some_and(|s| !s.trim().is_empty()),
                        session_titles.contains_key(&id) || has_db_title,
                        tokens_used > 0,
                        archived,
                    )
                })
                .and_then(|p| super::codex_rollout::read_codex_rollout_summary_cached(&p));

            let base_reqs = history_counts.get(&id).copied().unwrap_or(1).max(1);
            let (in_tok, pt, ct, cr, cw, net_tt, reqs) = if let Some(ref sum) = rollout_summary {
                if sum.last_event_at_ms > last_activity_at_ms {
                    last_activity_at_ms = sum.last_event_at_ms;
                }
                if model.as_deref().is_none_or(|s| s.trim().is_empty()) && sum.model.is_some() {
                    model = sum.model.clone();
                }
                if sum.prompt_tokens > 0 || sum.completion_tokens > 0 {
                    (
                        sum.input_tokens,
                        sum.prompt_tokens,
                        sum.completion_tokens,
                        sum.cache_read_tokens,
                        sum.cache_write_tokens,
                        sum.net_total_tokens,
                        sum.request_count.max(base_reqs),
                    )
                } else if tokens_used > 0 {
                    (tokens_used, tokens_used, 0, 0, 0, tokens_used, base_reqs)
                } else {
                    (0, 0, 0, 0, 0, 0, base_reqs)
                }
            } else if tokens_used > 0 {
                (tokens_used, tokens_used, 0, 0, 0, tokens_used, base_reqs)
            } else {
                (0, 0, 0, 0, 0, 0, base_reqs)
            };

            let mut item = json!({
                "id": id,
                "session_id": id,
                "cwd": cwd,
                "workspace_path": cwd,
                "createdAt": created_at,
                "updatedAt": updated_at,
                "recencyAt": recency_at,
                "last_activity_at_ms": last_activity_at_ms,
                "source": source,
                "archived": archived,
                "status": { "type": if running == Some(true) { "active" } else { "persisted" } },
                "request_count": reqs,
                "calls": reqs
            });
            if let Some(active) = running {
                item["desktop_active"] = json!(active);
            }
            if let Some(t) = session_titles
                .get(&id)
                .or_else(|| rollout_summary.as_ref().and_then(|s| s.title.as_ref()))
            {
                item["title"] = json!(t);
                item["name"] = json!(t);
            }
            if let Some(m) = model {
                item["model"] = json!(m);
            }
            if net_tt > 0 || pt > 0 || cr > 0 {
                item["input_tokens"] = json!(in_tok);
                item["total_tokens"] = json!(net_tt);
                item["prompt_tokens"] = json!(pt);
                item["completion_tokens"] = json!(ct);
                item["cache_read_tokens"] = json!(cr);
                item["cache_write_tokens"] = json!(cw);
            }
            Ok(item)
        })
        .map_err(|source| CollectorError::Database {
            program: program.clone(),
            source,
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|source| CollectorError::Database { program, source })?;
    for row in &rows {
        if let Some(id) = row.get("id").and_then(Value::as_str) {
            seen_ids.insert(id.to_owned());
        }
    }
    // Include any on-disk rollouts in sessions/ or archived_sessions/ not present in state_5.sqlite.
    for (tid, path) in rollout_index.iter() {
        if seen_ids.contains(tid) {
            continue;
        }
        let Some(sum) = super::codex_rollout::read_codex_rollout_summary_cached(path) else {
            continue;
        };
        if sum.parent_id.is_some() {
            continue;
        }
        let eff_id = sum.session_id.clone().unwrap_or_else(|| tid.clone());
        if !seen_ids.insert(eff_id.clone()) {
            continue;
        }
        let title = session_titles.get(&eff_id).cloned().or(sum.title.clone());
        if title.is_none() && sum.net_total_tokens == 0 && sum.prompt_tokens == 0 {
            continue;
        }
        let cwd = sum.cwd.unwrap_or_default();
        let archived = path.to_string_lossy().contains("archived_sessions");
        let running = (!archived)
            .then(|| super::codex_rollout::codex_rollout_running_state(path))
            .flatten();
        let eff_last_ms = if sum.last_event_at_ms > 0 {
            sum.last_event_at_ms
        } else {
            sum.last_activity_at_ms
        };
        let mut item = json!({
            "id": eff_id,
            "session_id": eff_id,
            "cwd": cwd,
            "workspace_path": cwd,
            "last_activity_at_ms": eff_last_ms,
            "source": "rolloutDisk",
            "archived": archived,
            "status": { "type": if running == Some(true) { "active" } else { "persisted" } },
            "request_count": sum.request_count.max(1),
            "calls": sum.request_count.max(1)
        });
        if let Some(active) = running {
            item["desktop_active"] = json!(active);
        }
        if let Some(t) = title {
            item["title"] = json!(t);
            item["name"] = json!(t);
        }
        if let Some(m) = sum.model {
            item["model"] = json!(m);
        }
        if sum.net_total_tokens > 0 || sum.prompt_tokens > 0 || sum.cache_read_tokens > 0 {
            item["input_tokens"] = json!(sum.input_tokens);
            item["total_tokens"] = json!(sum.net_total_tokens);
            item["prompt_tokens"] = json!(sum.prompt_tokens);
            item["completion_tokens"] = json!(sum.completion_tokens);
            item["cache_read_tokens"] = json!(sum.cache_read_tokens);
            item["cache_write_tokens"] = json!(sum.cache_write_tokens);
        }
        rows.push(item);
    }
    rows.sort_by_key(|r| {
        std::cmp::Reverse(
            r.get("last_activity_at_ms")
                .and_then(Value::as_i64)
                .unwrap_or(0),
        )
    });
    rows.truncate(limit as usize);
    let mut result = json!({ "nextCursor": null });
    result["data"] = Value::Array(rows);
    let result = Arc::new(result);
    super::codex_rollout::catalog_cache::flush();
    if let Ok(bytes) = serde_json::to_vec(result.as_ref())
        && let Ok(data) = zstd::encode_all(bytes.as_slice(), 1)
        && let Ok(mut guard) = codex_threads_cache().write()
    {
        *guard = Some(CodexLocalThreadsCache {
            db_path: database.to_path_buf(),
            limit,
            rollout_generation,
            db_len,
            db_mtime: mtime,
            wal_len,
            wal_mtime,
            data: Arc::new(data),
        });
    }
    Ok(result)
}

#[test]
fn catalog_reads_are_isolated_and_idle_rebuild_preserves_rows() {
    let root = tempfile::tempdir().unwrap();
    let database = root.path().join("state_5.sqlite");
    Connection::open(&database)
            .unwrap()
            .execute_batch(
                "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, created_at INTEGER, updated_at INTEGER);
                 INSERT INTO threads VALUES ('a', '/work', 1, 1), ('b', '/work', 2, 2);",
            )
            .unwrap();
    let read = || collect_codex_local_threads_from(&database, 2).unwrap();
    let mut first = read();
    let original = first["data"].take();
    assert_eq!(original[0]["id"], "b");
    assert_eq!(read()["data"], original);
    release_codex_catalog();
    assert_eq!(read()["data"], original);
    let limited = collect_codex_local_threads_from(&database, 1).unwrap();
    assert_eq!(limited["data"].as_array().unwrap().len(), 1);
}

pub(crate) fn merge_local_codex_threads(
    native: &mut Vec<Value>,
    local: impl IntoIterator<Item = Value>,
) {
    let by_id: HashMap<String, usize> = native
        .iter()
        .enumerate()
        .filter_map(|(index, thread)| Some((thread["id"].as_str()?.to_owned(), index)))
        .collect();
    for stored in local {
        let Some(id) = stored["id"].as_str() else {
            continue;
        };
        let Some(&index) = by_id.get(id) else {
            native.push(stored);
            continue;
        };
        let thread = &mut native[index];
        if let Some(active) = stored["desktop_active"].as_bool()
            && matches!(
                thread.pointer("/status/type").and_then(Value::as_str),
                Some("notLoaded" | "idle" | "persisted") | None
            )
        {
            thread["desktop_active"] = json!(active);
            thread["status"] = json!({ "type": if active { "active" } else { "idle" } });
            if let Some(last) = stored["last_activity_at_ms"].as_i64() {
                let native_ms = super::codex_enrich::normalize_codex_timestamp_ms(
                    thread["updatedAt"].as_i64().unwrap_or(0),
                );
                thread["last_activity_at_ms"] = json!(last.max(native_ms));
            }
        }
    }
}

type HistoryCounts = Arc<HashMap<String, u64>>;
type HistoryCache = Option<(
    PathBuf,
    u64,
    Option<SystemTime>,
    u64,
    Option<SystemTime>,
    HistoryCounts,
)>;

fn history_cache() -> &'static RwLock<HistoryCache> {
    static CACHE: OnceLock<RwLock<HistoryCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

pub(crate) fn load_codex_history_counts(hist_path: &Path) -> HistoryCounts {
    let cache = history_cache();
    let Ok(meta) = fs::metadata(hist_path) else {
        return HistoryCounts::default();
    };
    let db_len = meta.len();
    let db_mtime = meta.modified().ok();
    let wal_path = hist_path.with_file_name("thread_history_1.sqlite-wal");
    let wal_meta = fs::metadata(&wal_path).ok();
    let wal_len = wal_meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let wal_mtime = wal_meta.and_then(|m| m.modified().ok());

    if let Ok(guard) = cache.read()
        && let Some((ref c_path, c_len, c_mtime, c_wal_len, c_wal_mtime, ref map)) = *guard
        && c_path == hist_path
        && c_len == db_len
        && c_mtime == db_mtime
        && c_wal_len == wal_len
        && c_wal_mtime == wal_mtime
    {
        return Arc::clone(map);
    }

    let Ok(hist_conn) = Connection::open_with_flags(
        hist_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return HistoryCounts::default();
    };
    let _ = hist_conn.busy_timeout(Duration::from_millis(500));
    // Prefer the tiny covering index on `thread_turns(thread_id, rollout_ordinal)`
    // instead of scanning the full `thread_items` table (~400+ MiB).
    let query = if hist_conn
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_turns'")
        .and_then(|mut s| s.exists([]))
        .unwrap_or(false)
    {
        "SELECT thread_id, COUNT(*) FROM thread_turns GROUP BY thread_id"
    } else {
        "SELECT thread_id, COUNT(*) FROM thread_items WHERE item_type = 'agentMessage' GROUP BY thread_id"
    };
    let Ok(mut stmt) = hist_conn.prepare(query) else {
        return HistoryCounts::default();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        let tid: String = row.get(0)?;
        let count: i64 = row.get(1)?;
        Ok((tid, count.max(0) as u64))
    }) else {
        return HistoryCounts::default();
    };
    let mut history_counts = HashMap::new();
    for row in rows {
        let Ok((tid, count)) = row else {
            return HistoryCounts::default();
        };
        history_counts.insert(tid, count);
    }

    let history_counts = Arc::new(history_counts);
    if let Ok(mut guard) = cache.write() {
        *guard = Some((
            hist_path.to_path_buf(),
            db_len,
            db_mtime,
            wal_len,
            wal_mtime,
            Arc::clone(&history_counts),
        ));
    }
    history_counts
}

pub(crate) fn optional_column<'a>(columns: &HashSet<String>, candidates: &'a [&str]) -> &'a str {
    candidates
        .iter()
        .copied()
        .find(|column| columns.contains(*column))
        .unwrap_or("NULL")
}

pub(crate) fn millis_expression(columns: &HashSet<String>, millis: &str, seconds: &str) -> String {
    match (columns.contains(millis), columns.contains(seconds)) {
        (true, true) => format!("COALESCE(NULLIF({millis}, 0), {seconds} * 1000)"),
        (true, false) => millis.to_owned(),
        (false, true) => format!("{seconds} * 1000"),
        (false, false) => "NULL".to_owned(),
    }
}

fn seconds_expression(columns: &HashSet<String>, millis: &str, seconds: &str) -> String {
    match (columns.contains(millis), columns.contains(seconds)) {
        (true, true) => format!("COALESCE(NULLIF({millis}, 0) / 1000, {seconds})"),
        (true, false) => format!("{millis} / 1000"),
        (false, true) => seconds.to_owned(),
        (false, false) => "NULL".to_owned(),
    }
}

pub(crate) fn discover_codex_state_database() -> Result<Option<PathBuf>, CollectorError> {
    let root = if let Some(path) = env::var_os("CODEX_HOME").filter(|value| !value.is_empty()) {
        PathBuf::from(path)
    } else if let Some(home) = home_dir() {
        home.join(".codex")
    } else {
        return Ok(None);
    };
    discover_codex_state_database_in(&root)
}

pub(crate) fn discover_codex_state_database_in(
    root: &Path,
) -> Result<Option<PathBuf>, CollectorError> {
    if !root.is_dir() {
        return Ok(None);
    }
    let program = "Codex local state".to_owned();
    let mut candidates = fs::read_dir(root)
        .map_err(|source| CollectorError::Io {
            program: program.clone(),
            source,
        })?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            let version = name
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse::<u32>()
                .ok()?;
            entry
                .file_type()
                .ok()
                .filter(|kind| kind.is_file())
                .map(|_| (version, path))
        })
        .collect::<Vec<_>>();
    candidates.sort_by_key(|(version, _)| std::cmp::Reverse(*version));
    if let Some((_, path)) = candidates.into_iter().next() {
        return Ok(Some(path));
    }
    let legacy = root.join("state.sqlite");
    Ok(legacy.is_file().then_some(legacy))
}
/// Returns root thread IDs that have at least one active/running child subagent item
/// before child rows are collapsed into their parent's `subagents` list.
pub(crate) fn mark_active_subagents_and_roots(
    items: &[Value],
    subs_by_root: &mut HashMap<String, Vec<super::codex_enrich::CodexSubagentEntry>>,
) -> HashSet<String> {
    let mut active_children: HashSet<&str> = HashSet::new();
    for item in items {
        let is_running = matches!(
            item.pointer("/status/type").and_then(Value::as_str),
            Some("active" | "running" | "inProgress" | "in_progress")
        );
        if is_running && let Some(id) = item.get("id").and_then(Value::as_str) {
            active_children.insert(id);
        }
    }
    let mut active_roots = HashSet::new();
    for (root_id, subs) in subs_by_root.iter_mut() {
        let mut root_active = false;
        for sub in subs.iter_mut() {
            let live = active_children.contains(sub.id.as_str());
            sub.is_running = live;
            sub.execution_state = if live { "running" } else { "idle" }.to_owned();
            if sub.provider_session_id.is_empty() {
                sub.provider_session_id = sub.id.clone();
            }
            if live {
                root_active = true;
            }
        }
        if root_active {
            active_roots.insert(root_id.clone());
        }
    }
    active_roots
}

/// Local fallback for Codex `thread/read` when `codex app-server` is absent or
/// omits a subagent thread, resolving `(cwd, title, is_running)` from `state_5.sqlite`.
pub fn find_codex_local_thread_info(
    session_id: &str,
    param_cwd: Option<&Path>,
) -> Option<(PathBuf, Option<String>, bool)> {
    let target = session_id.trim();
    if target.is_empty() {
        return None;
    }
    let local = collect_codex_local_threads_shared(5000).ok()?;
    let item = local
        .get("data")
        .and_then(Value::as_array)?
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(target))?;
    let raw_cwd = item
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
        .map(super::codex_enrich::strip_windows_verbatim);
    let cwd = raw_cwd
        .map(PathBuf::from)
        .or_else(|| {
            param_cwd
                .filter(|p| !p.as_os_str().is_empty() && *p != Path::new("."))
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd = dunce::canonicalize(&cwd).unwrap_or(cwd);
    let title = item
        .get("name")
        .or_else(|| item.get("preview"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(160).collect::<String>());
    let is_running = matches!(
        item.pointer("/status/type").and_then(Value::as_str),
        Some("active" | "running" | "inProgress" | "in_progress")
    );
    Some((cwd, title, is_running))
}
