use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, RwLock},
    time::{Duration, SystemTime},
};

use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

use super::{
    codex::{
        discover_codex_state_database, load_codex_history_counts, millis_expression,
        optional_column,
    },
    codex_rollout::{
        clear_codex_rollout_caches, discover_codex_rollout_index, load_codex_session_index,
        read_codex_rollout_summary_cached, resolve_codex_rollout_path,
        should_defer_large_zst_rollout,
    },
    home_dir, local_prompt_title, metadata_label,
};

pub use super::codex_rollout::schema::CodexSubagentEntry;

#[derive(Debug, Clone, Default)]
pub(crate) struct CodexEnrichmentRow {
    pub cwd: String,
    pub title: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub last_activity_at_ms: i64,
    pub input_tokens: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub total_tokens: u64,
    pub context_used_tokens: u64,
    pub context_window_tokens: u64,
    pub request_count: u64,
    pub archived: bool,
    pub from_session_index: bool,
    pub parent_id: Option<String>,
    pub subagent_depth: u32,
    pub subagent_kind: Option<String>,
}

type EnrichmentIndex = Arc<HashMap<String, CodexEnrichmentRow>>;

struct CachedCodexIndex {
    db_path: PathBuf,
    db_len: u64,
    db_mtime: Option<SystemTime>,
    wal_len: u64,
    wal_mtime: Option<SystemTime>,
    rows: EnrichmentIndex,
}

fn enrichment_cache() -> &'static RwLock<Option<CachedCodexIndex>> {
    static CACHE: OnceLock<RwLock<Option<CachedCodexIndex>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

pub fn clear_codex_enrichment_cache() {
    clear_enrichment_rows();
    clear_codex_rollout_caches();
}

pub(super) fn clear_enrichment_rows() {
    if let Ok(mut g) = enrichment_cache().write() {
        *g = None;
    }
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\` or `//?/`).
pub fn strip_windows_verbatim(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
    {
        return rest.to_owned();
    }
    trimmed.to_owned()
}

/// Normalizes epoch seconds vs milliseconds into epoch milliseconds.
pub fn normalize_codex_timestamp_ms(val: i64) -> i64 {
    if val <= 0 {
        0
    } else if val < 100_000_000_000 {
        val.saturating_mul(1_000)
    } else {
        val
    }
}

/// Parses Codex subagent relationship from `source` JSON (`{"subagent":{"thread_spawn":{"parent_thread_id":...}}}`)
/// or explicit parent/role columns.
pub fn parse_codex_subagent_meta(
    source_raw: &str,
    explicit_parent: Option<&str>,
    nickname: Option<&str>,
    role: Option<&str>,
) -> Option<(String, u32, String)> {
    let clean_parent = explicit_parent.map(str::trim).filter(|s| !s.is_empty());
    let mut parsed_parent: Option<String> = clean_parent.map(str::to_owned);
    let mut depth = 1_u32;
    let mut json_nick: Option<String> = None;
    let mut json_role: Option<String> = None;

    let trimmed = source_raw.trim();
    if trimmed.starts_with('{')
        && let Ok(val) = serde_json::from_str::<Value>(trimmed)
        && let Some(sub) = val.get("subagent").and_then(Value::as_object)
    {
        for (variant, inner) in sub {
            if let Some(pid) = inner
                .get("parent_thread_id")
                .or_else(|| inner.get("parentThreadId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parsed_parent = Some(pid.to_owned());
            }
            if let Some(d) = inner.get("depth").and_then(Value::as_u64) {
                depth = (d as u32).max(1);
            }
            json_nick = inner
                .get("agent_nickname")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            json_role = inner
                .get("agent_role")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| Some(variant.clone()));
        }
    }

    let pid = parsed_parent?;
    let eff_nick = nickname
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(json_nick.as_deref());
    let eff_role = role
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(json_role.as_deref());

    let kind = match (eff_nick, eff_role) {
        (Some(n), Some(r)) => format!("{n} · {r}"),
        (Some(n), None) => n.to_owned(),
        (None, Some(r)) => r.to_owned(),
        (None, None) => "subagent".to_owned(),
    };
    Some((pid, depth, kind))
}

pub(crate) fn load_codex_enrichment_from_db(database: &Path) -> EnrichmentIndex {
    let db_meta = fs::metadata(database).ok();
    let db_len = db_meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let db_mtime = db_meta.and_then(|m| m.modified().ok());
    let wal_path = database.with_file_name(format!(
        "{}-wal",
        database
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state_5.sqlite")
    ));
    let wal_meta = fs::metadata(&wal_path).ok();
    let wal_len = wal_meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let wal_mtime = wal_meta.and_then(|m| m.modified().ok());

    if let Ok(guard) = enrichment_cache().read()
        && let Some(ref c) = *guard
        && c.db_path == database
        && c.db_len == db_len
        && c.db_mtime == db_mtime
        && c.wal_len == wal_len
        && c.wal_mtime == wal_mtime
    {
        return Arc::clone(&c.rows);
    }

    let Ok(conn) = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return EnrichmentIndex::default();
    };
    let _ = conn.busy_timeout(Duration::from_millis(500));
    let Ok(columns) = conn
        .prepare("PRAGMA table_info(threads)")
        .and_then(|mut s| {
            s.query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<HashSet<_>, _>>()
        })
    else {
        return EnrichmentIndex::default();
    };
    if !columns.contains("id") {
        return EnrichmentIndex::default();
    }

    let cwd_expr = optional_column(&columns, &["cwd"]);
    let created_ms = millis_expression(&columns, "created_at_ms", "created_at");
    let updated_ms = millis_expression(&columns, "updated_at_ms", "updated_at");
    let recency_ms = millis_expression(&columns, "recency_at_ms", "recency_at");
    let source_expr = match (
        columns.contains("thread_source"),
        columns.contains("source"),
    ) {
        (true, true) => {
            "CASE WHEN source LIKE '{%' THEN source ELSE COALESCE(NULLIF(source, ''), NULLIF(thread_source, ''), '') END"
        }
        (true, false) => "COALESCE(thread_source, '')",
        (false, true) => "COALESCE(source, '')",
        (false, false) => "''",
    };
    let parent_expr = optional_column(&columns, &["attached_thread_parent_id"]);
    let nick_expr = optional_column(&columns, &["agent_nickname"]);
    let role_expr = optional_column(&columns, &["agent_role"]);
    let model_expr = optional_column(&columns, &["model"]);
    let effort_expr = optional_column(&columns, &["reasoning_effort"]);
    let tokens_expr = optional_column(&columns, &["tokens_used"]);
    let rollout_expr = optional_column(&columns, &["rollout_path"]);
    let title_parts: Vec<String> = ["name", "title", "first_user_message", "preview"]
        .iter()
        .filter(|c| columns.contains(**c))
        .map(|c| format!("NULLIF(TRIM({c}), '')"))
        .collect();
    let title_expr = match title_parts.len() {
        0 => "NULL".to_owned(),
        1 => title_parts[0].clone(),
        _ => format!("COALESCE({})", title_parts.join(", ")),
    };
    let archived_expr = if columns.contains("archived") {
        "COALESCE(archived, 0)"
    } else {
        "0"
    };

    let root = database.parent().unwrap_or_else(|| Path::new("."));
    let session_titles = load_codex_session_index(root);
    let rollout_index = discover_codex_rollout_index(root);
    let history_counts = load_codex_history_counts(&root.join("thread_history_1.sqlite"));

    let sql = format!(
        "SELECT id, {cwd_expr}, {created_ms}, {updated_ms}, {recency_ms}, {source_expr}, \
         {parent_expr}, {nick_expr}, {role_expr}, {model_expr}, {effort_expr}, {tokens_expr}, \
         {rollout_expr}, {title_expr}, {archived_expr} FROM threads \
         ORDER BY COALESCE({recency_ms}, {updated_ms}, {created_ms}, 0) DESC LIMIT 5000"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return EnrichmentIndex::default();
    };

    let Ok(iter) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1).unwrap_or_default(),
            row.get::<_, Option<i64>>(2).unwrap_or_default(),
            row.get::<_, Option<i64>>(3).unwrap_or_default(),
            row.get::<_, Option<i64>>(4).unwrap_or_default(),
            row.get::<_, Option<String>>(5).unwrap_or_default(),
            row.get::<_, Option<String>>(6).unwrap_or_default(),
            row.get::<_, Option<String>>(7).unwrap_or_default(),
            row.get::<_, Option<String>>(8).unwrap_or_default(),
            row.get::<_, Option<String>>(9).unwrap_or_default(),
            row.get::<_, Option<String>>(10).unwrap_or_default(),
            row.get::<_, Option<i64>>(11).unwrap_or_default(),
            row.get::<_, Option<String>>(12).unwrap_or_default(),
            row.get::<_, Option<String>>(13).unwrap_or_default(),
            row.get::<_, i64>(14).unwrap_or(0) != 0,
        ))
    }) else {
        return EnrichmentIndex::default();
    };

    let mut out = HashMap::new();
    for row_res in iter {
        let Ok(r) = row_res else {
            return EnrichmentIndex::default();
        };
        let (
            id,
            cwd_opt,
            c_ms,
            u_ms,
            r_ms,
            src_opt,
            parent_opt,
            nick_opt,
            role_opt,
            model_opt,
            effort_opt,
            tok_opt,
            rollout_opt,
            raw_title_opt,
            archived,
        ) = r;
        let mut cwd = cwd_opt
            .as_deref()
            .map(strip_windows_verbatim)
            .unwrap_or_default();
        let mut last_ms = [r_ms, u_ms, c_ms]
            .into_iter()
            .flatten()
            .map(normalize_codex_timestamp_ms)
            .max()
            .unwrap_or(0);
        let db_tokens = tok_opt.unwrap_or(0).max(0) as u64;
        let sub_meta = parse_codex_subagent_meta(
            src_opt.as_deref().unwrap_or_default(),
            parent_opt.as_deref(),
            nick_opt.as_deref(),
            role_opt.as_deref(),
        );

        let indexed_title = session_titles.get(&id).cloned();
        let from_session_index = indexed_title.is_some();
        let mut title = indexed_title.or_else(|| {
            raw_title_opt
                .as_deref()
                .and_then(local_prompt_title)
                .or_else(|| {
                    raw_title_opt
                        .as_deref()
                        .and_then(|t| metadata_label(t, 160))
                        .filter(|t| {
                            !t.contains("AGENTS.md instructions")
                                && !t.starts_with("# Files mentioned")
                        })
                })
        });
        let mut model = model_opt.and_then(|m| metadata_label(&m, 96));
        let mut effort = effort_opt.and_then(|e| metadata_label(&e, 64));
        let mut r_uncached_in = 0_u64;
        let mut r_prompt = 0_u64;
        let mut r_out = 0_u64;
        let mut r_cr = 0_u64;
        let mut r_cw = 0_u64;
        let mut r_net = 0_u64;
        let mut r_reqs = 0_u64;
        let mut ctx_used = 0_u64;
        let mut ctx_win = 0_u64;

        if let Some(resolved_rp) =
            resolve_codex_rollout_path(root, rollout_opt.as_deref(), &id, &rollout_index)
            && !should_defer_large_zst_rollout(
                &resolved_rp,
                !cwd.is_empty(),
                model.is_some(),
                title.is_some(),
                db_tokens > 0,
                archived,
            )
            && let Some(sum) = read_codex_rollout_summary_cached(&resolved_rp)
        {
            if cwd.is_empty()
                && let Some(rcwd) = sum.cwd
            {
                cwd = rcwd;
            }
            if sum.last_event_at_ms > last_ms {
                last_ms = sum.last_event_at_ms;
            } else if last_ms == 0 && sum.last_activity_at_ms > 0 {
                last_ms = sum.last_activity_at_ms;
            }
            if title.is_none() {
                title = sum.title;
            }
            if sum.model.is_some() {
                model = sum.model;
            }
            if sum.reasoning_effort.is_some() {
                effort = sum.reasoning_effort;
            }
            r_uncached_in = sum.input_tokens;
            r_prompt = sum.prompt_tokens;
            r_out = sum.completion_tokens;
            r_cr = sum.cache_read_tokens;
            r_cw = sum.cache_write_tokens;
            r_net = sum.net_total_tokens;
            r_reqs = sum.request_count;
            ctx_used = sum.context_used_tokens;
            ctx_win = sum.context_window_tokens;
        }

        let base_reqs = history_counts.get(&id).copied().unwrap_or(1).max(1);
        let (in_tok, pt, ct, cr, cw, tt, reqs) = if r_prompt > 0 || r_out > 0 || r_cr > 0 {
            (
                r_uncached_in,
                r_prompt,
                r_out,
                r_cr,
                r_cw,
                r_net,
                r_reqs.max(base_reqs),
            )
        } else if db_tokens > 0 {
            (db_tokens, db_tokens, 0, 0, 0, db_tokens, base_reqs)
        } else {
            (0, 0, 0, 0, 0, 0, base_reqs)
        };

        out.insert(
            id,
            CodexEnrichmentRow {
                cwd,
                title,
                model,
                reasoning_effort: effort,
                last_activity_at_ms: last_ms,
                input_tokens: in_tok,
                prompt_tokens: pt,
                completion_tokens: ct,
                cache_read_tokens: cr,
                cache_write_tokens: cw,
                total_tokens: tt,
                context_used_tokens: ctx_used,
                context_window_tokens: ctx_win,
                request_count: reqs,
                archived,
                from_session_index,
                parent_id: sub_meta.as_ref().map(|(p, _, _)| p.clone()),
                subagent_depth: sub_meta.as_ref().map(|(_, d, _)| *d).unwrap_or(0),
                subagent_kind: sub_meta.map(|(_, _, k)| k),
            },
        );
    }

    super::codex_rollout::catalog_cache::flush();
    let out = Arc::new(out);
    if let Ok(mut guard) = enrichment_cache().write() {
        *guard = Some(CachedCodexIndex {
            db_path: database.to_path_buf(),
            db_len,
            db_mtime,
            wal_len,
            wal_mtime,
            rows: Arc::clone(&out),
        });
    }
    out
}

/// Enriches Codex `thread/list` items (from either `codex app-server` or `state_5.sqlite`)
/// with millisecond timestamps, stripped `\\?\` paths, real token/context metrics, and
/// folded multi-agent `subagents` trees matching Claude Desktop & Antigravity.
pub fn enrich_codex_thread_items(items: &mut Vec<Value>) {
    let index = discover_codex_state_database()
        .ok()
        .flatten()
        .map(|db| load_codex_enrichment_from_db(&db))
        .unwrap_or_default();
    enrich_codex_thread_items_with_index(items, &index);
}

pub(crate) fn enrich_codex_thread_items_with_index(
    items: &mut Vec<Value>,
    index: &HashMap<String, CodexEnrichmentRow>,
) {
    // Collect known Codex thread IDs (both in `items` and in `index`)
    let mut known_ids: HashSet<&str> = index.keys().map(String::as_str).collect();
    for item in items.iter() {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            known_ids.insert(id);
        }
    }

    // Build subagent entries grouped by ultimate root parent thread
    let mut subs_by_root: HashMap<String, Vec<CodexSubagentEntry>> = HashMap::new();
    let mut child_subagent_ids: HashSet<String> = HashSet::new();

    for (sid, row) in index {
        if let Some(ref pid) = row.parent_id
            && pid != sid
            && known_ids.contains(pid.as_str())
        {
            let mut root_id = pid.clone();
            let mut hops = 0_u8;
            while hops < 8 {
                if let Some(p_row) = index.get(&root_id)
                    && let Some(ref gp) = p_row.parent_id
                    && gp != &root_id
                    && known_ids.contains(gp.as_str())
                {
                    root_id = gp.clone();
                    hops += 1;
                } else {
                    break;
                }
            }
            child_subagent_ids.insert(sid.clone());
            subs_by_root
                .entry(root_id.clone())
                .or_default()
                .push(CodexSubagentEntry {
                    id: sid.clone(),
                    provider_session_id: sid.clone(),
                    kind: row
                        .subagent_kind
                        .clone()
                        .unwrap_or_else(|| "subagent".to_owned()),
                    description: row.title.clone().unwrap_or_default(),
                    parent: if pid == &root_id {
                        String::new()
                    } else {
                        pid.clone()
                    },
                    depth: row.subagent_depth.max(1),
                    execution_state: "idle".to_owned(),
                    is_running: false,
                    last_activity_at_ms: row.last_activity_at_ms,
                    model: row.model.clone(),
                    input_tokens: row.input_tokens,
                    prompt_tokens: row.prompt_tokens,
                    completion_tokens: row.completion_tokens,
                    cache_read_tokens: row.cache_read_tokens,
                    cache_write_tokens: row.cache_write_tokens,
                    total_tokens: row.total_tokens,
                    request_count: row.request_count,
                });
        }
    }

    // Also catch any subAgent items emitted directly by `codex app-server` not yet in index
    for item in items.iter() {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        if child_subagent_ids.contains(id) {
            continue;
        }
        let parent = item
            .get("parentThreadId")
            .or_else(|| item.get("attachedToThreadId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let src = item
            .get("source")
            .and_then(Value::as_str)
            .filter(|s| s.trim_start().starts_with('{'))
            .or_else(|| item.get("threadSource").and_then(Value::as_str))
            .or_else(|| item.get("source").and_then(Value::as_str))
            .unwrap_or_default();
        if let Some((pid, depth, kind)) = parse_codex_subagent_meta(
            src,
            parent,
            item.get("agentNickname").and_then(Value::as_str),
            item.get("agentRole").and_then(Value::as_str),
        ) && pid != id
            && known_ids.contains(pid.as_str())
        {
            child_subagent_ids.insert(id.to_owned());
            let raw_ts = item
                .get("last_activity_at_ms")
                .or_else(|| item.get("recencyAt"))
                .or_else(|| item.get("updatedAt"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let desc = item
                .get("name")
                .or_else(|| item.get("preview"))
                .and_then(Value::as_str)
                .and_then(local_prompt_title)
                .unwrap_or_default();
            subs_by_root
                .entry(pid)
                .or_default()
                .push(CodexSubagentEntry {
                    id: id.to_owned(),
                    provider_session_id: id.to_owned(),
                    kind,
                    description: desc,
                    parent: String::new(),
                    depth,
                    execution_state: "idle".to_owned(),
                    is_running: false,
                    last_activity_at_ms: normalize_codex_timestamp_ms(raw_ts),
                    model: item.get("model").and_then(Value::as_str).map(str::to_owned),
                    input_tokens: 0,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    total_tokens: 0,
                    request_count: 1,
                });
        }
    }

    let active_sub_roots = super::codex::mark_active_subagents_and_roots(items, &mut subs_by_root);
    // Remove child subagent rows from top-level items and enrich every root Codex thread
    items.retain(|item| {
        item.get("id")
            .and_then(Value::as_str)
            .is_none_or(|id| !child_subagent_ids.contains(id))
    });

    for item in items.iter_mut() {
        let is_codex = item
            .get("provider")
            .and_then(Value::as_str)
            .is_none_or(|p| p == "codex");
        if !is_codex {
            continue;
        }
        let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        if item.get("session_id").is_none() {
            item["session_id"] = json!(id);
        }
        if let Some(raw_cwd) = item.get("cwd").and_then(Value::as_str) {
            let clean = strip_windows_verbatim(raw_cwd);
            item["cwd"] = json!(clean);
            item["workspace_path"] = json!(clean);
        }

        if active_sub_roots.contains(&id) {
            item["status"] = json!({ "type": "active" });
        } else if matches!(
            item.pointer("/status/type").and_then(Value::as_str),
            Some("notLoaded" | "persisted")
        ) {
            item["status"] = json!({ "type": "idle" });
        }

        // Normalize timestamp to epoch milliseconds
        let raw_ts = item
            .get("last_activity_at_ms")
            .and_then(Value::as_i64)
            .filter(|&v| v > 0)
            .or_else(|| item.get("recencyAt").and_then(Value::as_i64))
            .or_else(|| item.get("updatedAt").and_then(Value::as_i64))
            .or_else(|| item.get("createdAt").and_then(Value::as_i64))
            .unwrap_or(0);
        let mut last_ms = normalize_codex_timestamp_ms(raw_ts);

        if let Some(row) = index.get(&id) {
            if row.last_activity_at_ms > last_ms {
                last_ms = row.last_activity_at_ms;
            }
            if item
                .get("cwd")
                .and_then(Value::as_str)
                .is_none_or(|s| s.is_empty())
                && !row.cwd.is_empty()
            {
                item["cwd"] = json!(row.cwd);
                item["workspace_path"] = json!(row.cwd);
            }
            if item
                .get("model")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty())
                && let Some(ref m) = row.model
            {
                item["model"] = json!(m);
            }
            if item.get("reasoningEffort").is_none()
                && let Some(ref eff) = row.reasoning_effort
            {
                item["reasoningEffort"] = json!(eff);
            }
            let existing_name = item
                .get("name")
                .or_else(|| item.get("title"))
                .and_then(Value::as_str)
                .filter(|s| {
                    !s.trim().is_empty()
                        && !s.contains("AGENTS.md instructions")
                        && !s.starts_with("# Files mentioned")
                });
            if (row.from_session_index || existing_name.is_none())
                && let Some(ref t) = row.title
            {
                item["title"] = json!(t);
                item["name"] = json!(t);
            }
            item["archived"] = json!(row.archived);
            if row.total_tokens > 0 || row.prompt_tokens > 0 || row.cache_read_tokens > 0 {
                item["input_tokens"] = json!(row.input_tokens);
                item["total_tokens"] = json!(row.total_tokens);
                item["prompt_tokens"] = json!(row.prompt_tokens);
                item["completion_tokens"] = json!(row.completion_tokens);
                item["cache_read_tokens"] = json!(row.cache_read_tokens);
                item["cache_write_tokens"] = json!(row.cache_write_tokens);
            }
            if row.context_used_tokens > 0 {
                item["context_used_tokens"] = json!(row.context_used_tokens);
            }
            if row.context_window_tokens > 0 {
                item["context_window_tokens"] = json!(row.context_window_tokens);
            }
            item["request_count"] = json!(row.request_count.max(1));
            item["calls"] = json!(row.request_count.max(1));
        } else {
            if item.get("request_count").is_none() {
                item["request_count"] = json!(1);
                item["calls"] = json!(1);
            }
            // Sanitize preview into clean title when index has no entry
            if item
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty())
                && let Some(prev) = item.get("preview").and_then(Value::as_str)
                && let Some(clean_t) = local_prompt_title(prev)
            {
                item["title"] = json!(clean_t);
                item["name"] = json!(clean_t);
            }
        }

        if let Some(mut subs) = subs_by_root.remove(&id) {
            subs.sort_by_key(|s| s.last_activity_at_ms);
            let mut sub_in: u64 = 0;
            let mut sub_pt: u64 = 0;
            let mut sub_ct: u64 = 0;
            let mut sub_cr: u64 = 0;
            let mut sub_cw: u64 = 0;
            let mut sub_tt: u64 = 0;
            let mut sub_reqs: u64 = 0;
            for sub in &subs {
                sub_in = sub_in.saturating_add(sub.input_tokens);
                sub_pt = sub_pt.saturating_add(sub.prompt_tokens);
                sub_ct = sub_ct.saturating_add(sub.completion_tokens);
                sub_cr = sub_cr.saturating_add(sub.cache_read_tokens);
                sub_cw = sub_cw.saturating_add(sub.cache_write_tokens);
                sub_tt = sub_tt.saturating_add(sub.total_tokens);
                sub_reqs = sub_reqs.saturating_add(sub.request_count);
                if sub.last_activity_at_ms > last_ms {
                    last_ms = sub.last_activity_at_ms;
                }
            }
            if sub_tt > 0 || sub_pt > 0 || sub_cr > 0 {
                for (key, delta) in [
                    ("input_tokens", sub_in),
                    ("prompt_tokens", sub_pt),
                    ("completion_tokens", sub_ct),
                    ("cache_read_tokens", sub_cr),
                    ("cache_write_tokens", sub_cw),
                    ("total_tokens", sub_tt),
                ] {
                    let base = item.get(key).and_then(Value::as_u64).unwrap_or(0);
                    item[key] = json!(base.saturating_add(delta));
                }
            }
            if sub_reqs > 0 {
                let base_reqs = item
                    .get("request_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(1);
                let merged_reqs = base_reqs.saturating_add(sub_reqs);
                item["request_count"] = json!(merged_reqs);
                item["calls"] = json!(merged_reqs);
            }
            item["subagents"] = json!(subs);
        }

        if last_ms > 0 {
            item["last_activity_at_ms"] = json!(last_ms);
        }
    }

    let _ = home_dir;
}
