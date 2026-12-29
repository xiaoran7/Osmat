use std::{
    borrow::Cow,
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
    time::UNIX_EPOCH,
};

use serde::Deserialize;
use serde_json::json;

use super::*;

pub fn collect_claude_transcripts(include_completed: bool) -> Result<String, CollectorError> {
    let config_dir = discover_claude_config_dir()?;
    collect_claude_transcripts_from(&config_dir, include_completed)
}

pub fn collect_claude_transcripts_from(
    config_dir: &Path,
    include_completed: bool,
) -> Result<String, CollectorError> {
    let projects_dir = config_dir.join("projects");
    if !projects_dir.is_dir() {
        return Ok("[]".to_owned());
    }

    let program = "Claude transcript store".to_owned();
    let mut entries = Vec::new();
    for project in fs::read_dir(&projects_dir).map_err(|source| CollectorError::Io {
        program: program.clone(),
        source,
    })? {
        let project = project.map_err(|source| CollectorError::Io {
            program: program.clone(),
            source,
        })?;
        if !project
            .file_type()
            .map_err(|source| CollectorError::Io {
                program: program.clone(),
                source,
            })?
            .is_dir()
        {
            continue;
        }
        let files = match fs::read_dir(project.path()) {
            Ok(files) => files,
            Err(_) => continue,
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|value| value.to_str()) != Some("jsonl")
                || !file.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            if let Some(entry) = read_claude_transcript_metadata(&path, &program)?
                && entry.has_output
            {
                entries.push(entry);
            }
        }
    }

    entries.sort_by_key(|entry| std::cmp::Reverse(entry.last_activity_at_ms));
    entries.truncate(if include_completed {
        CLAUDE_ALL_SESSION_LIMIT
    } else {
        CLAUDE_RECENT_SESSION_LIMIT
    });
    serde_json::to_string(
        &entries
            .into_iter()
            .map(|entry| {
                json!({
                    "sessionId": entry.session_id,
                    "cwd": entry.cwd,
                    "title": entry.title,
                    "kind": "transcript",
                    "state": "persisted",
                    "startedAt": entry.started_at_ms,
                    "lastActivityAt": entry.last_activity_at_ms
                })
            })
            .collect::<Vec<_>>(),
    )
    .map_err(|source| CollectorError::InvalidJson { program, source })
}

pub fn collect_claude_session_contexts_from(
    config_dir: &Path,
    limit: usize,
) -> Result<Vec<LocalSessionContext>, CollectorError> {
    let projects_dir = config_dir.join("projects");
    if !projects_dir.is_dir() {
        return Ok(Vec::new());
    }
    let program = "Claude transcript context".to_owned();
    let mut candidates = Vec::new();
    for project in fs::read_dir(&projects_dir).map_err(|source| CollectorError::Io {
        program: program.clone(),
        source,
    })? {
        let Ok(project) = project else { continue };
        if !project.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(files) = fs::read_dir(project.path()) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|value| value.to_str()) != Some("jsonl")
                || !file.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            let modified = file
                .metadata()
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis())
                .unwrap_or_default();
            candidates.push((modified, path));
        }
    }
    candidates.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
    candidates.truncate(limit);

    let mut contexts = Vec::with_capacity(candidates.len());
    for (_, path) in candidates {
        if let Some(context) = read_claude_session_context(&path, &program)? {
            contexts.push(context);
        }
    }
    Ok(contexts)
}

pub(crate) fn session_context_cache()
-> &'static RwLock<BoundedLruCache<PathBuf, (u64, u128, Option<LocalSessionContext>)>> {
    static CACHE: OnceLock<
        RwLock<BoundedLruCache<PathBuf, (u64, u128, Option<LocalSessionContext>)>>,
    > = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(BoundedLruCache::new(128)))
}

pub(crate) fn clear_claude_idle_caches() {
    if let Ok(mut guard) = session_context_cache().write() {
        guard.clear_and_shrink();
    }
    if let Ok(mut idx) = transcript_session_id_index().write() {
        *idx = std::collections::HashMap::new();
    }
}

pub(crate) fn discover_claude_config_dir() -> Result<PathBuf, CollectorError> {
    if let Some(path) = env::var_os("CLAUDE_CONFIG_DIR").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    home_dir()
        .map(|home| home.join(".claude"))
        .ok_or_else(|| CollectorError::Io {
            program: "Claude transcript store".to_owned(),
            source: std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "cannot resolve the current user's home directory",
            ),
        })
}

/// Non-invasive check for whether an external Claude Code / Claude Desktop session
/// appears to have an unfinished turn in its on-disk transcript.
pub fn is_claude_session_running(session_id: &str) -> bool {
    let target_id = session_id.strip_prefix("claude_").unwrap_or(session_id);
    if !validate_safe_session_id(target_id) {
        return false;
    }
    let path = cached_claude_session_path(target_id)
        .filter(|p| p.is_file())
        .or_else(|| {
            let target_file = format!("{target_id}.jsonl");
            let mut roots: Vec<PathBuf> = crate::usage_ledger::claude_transcript_roots()
                .into_iter()
                .map(|(r, _)| r)
                .collect();
            if let Ok(cfg) = discover_claude_config_dir()
                && !roots.iter().any(|r| r == &cfg)
            {
                roots.insert(0, cfg);
            }
            for root in roots {
                let projects = root.join("projects");
                let Ok(entries) = fs::read_dir(projects) else {
                    continue;
                };
                for proj in entries.flatten() {
                    if proj.file_type().is_ok_and(|k| k.is_dir()) {
                        let cand = proj.path().join(&target_file);
                        if cand.is_file() {
                            return Some(cand);
                        }
                    }
                }
            }
            None
        });
    let Some(path) = path else {
        return false;
    };
    is_claude_transcript_path_running(&path, target_id)
}

pub(crate) fn is_claude_transcript_path_running(path: &Path, target_id: &str) -> bool {
    let running =
        is_claude_jsonl_running(path) || super::claude_subagent::has_running_claude_subagent(path);
    #[cfg(windows)]
    let running = super::claude_liveness::reconcile_registered_writer(path, target_id, running);
    #[cfg(not(windows))]
    let _ = target_id;
    running
}

pub(crate) fn is_claude_jsonl_running(path: &Path) -> bool {
    use std::io::{Read as _, Seek as _, SeekFrom};

    let Ok(mut file) = fs::File::open(path) else {
        return true;
    };
    let Ok(meta) = file.metadata() else {
        return true;
    };
    let length = meta.len();
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let now_ms = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let recently_modified = modified_ms == 0
        || now_ms.saturating_sub(modified_ms) <= super::claude_subagent::CLAUDE_BG_MAX_STALE_MS;
    let mut tail = Vec::new();
    for limit in [32 * 1024, LOCAL_CONTEXT_TAIL_BYTES] {
        let start = length.saturating_sub(limit);
        if file.seek(SeekFrom::Start(start)).is_err() {
            return true;
        }
        tail.clear();
        if (&mut file)
            .take(length - start)
            .read_to_end(&mut tail)
            .is_err()
        {
            return true;
        }
        let running = claude_tail_running(&tail, start == 0);
        if running.is_some() || start == 0 {
            let active_bg = running == Some(false)
                && recently_modified
                && super::claude_subagent::claude_tail_has_active_background_task(
                    &tail,
                    start == 0,
                );
            if running == Some(false)
                && recently_modified
                && !active_bg
                && start > 0
                && limit < LOCAL_CONTEXT_TAIL_BYTES
            {
                continue;
            }
            return running.unwrap_or(false)
                || active_bg
                || !file.metadata().is_ok_and(|latest| {
                    latest.len() == length && latest.modified().ok() == meta.modified().ok()
                });
        }
    }
    true
}

fn claude_tail_running(tail: &[u8], starts_at_beginning: bool) -> Option<bool> {
    let mut lines = tail.rsplit(|byte| *byte == b'\n').peekable();
    while let Some(line) = lines.next() {
        if !starts_at_beginning && lines.peek().is_none() {
            break;
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<serde_json::Value>(line) else {
            return Some(true);
        };
        let kind = val
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if matches!(kind, "user" | "progress") {
            return Some(
                !val.pointer("/message/content")
                    .and_then(serde_json::Value::as_array)
                    .is_some_and(|blocks| {
                        blocks.iter().any(|block| {
                            block["type"] == "text"
                                && matches!(
                                    block["text"].as_str(),
                                    Some(
                                        "[Request interrupted by user]"
                                            | "[Request interrupted by user for tool use]"
                                    )
                                )
                        })
                    }),
            );
        }
        if kind == "assistant" {
            if val["isApiErrorMessage"].as_bool() == Some(true) {
                return Some(false);
            }
            let stop = val
                .pointer("/message/stop_reason")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if stop == "tool_use" {
                return Some(true);
            }
            if matches!(
                stop,
                "end_turn" | "stop_sequence" | "max_tokens" | "refusal"
            ) {
                return Some(false);
            }
            let has_tool_use = val
                .pointer("/message/content")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|b| {
                        b.get("type").and_then(serde_json::Value::as_str) == Some("tool_use")
                    })
                });
            return Some(has_tool_use || stop.is_empty());
        }
    }
    None
}

pub fn find_claude_session_info(
    session_id: &str,
) -> Result<Option<(PathBuf, Option<String>)>, CollectorError> {
    let target_id = session_id.strip_prefix("claude_").unwrap_or(session_id);
    if !validate_safe_session_id(target_id) {
        return Ok(None);
    }
    if let Some(cached_path) = cached_claude_session_path(target_id)
        && cached_path.is_file()
        && let Some(entry) =
            read_claude_transcript_metadata(&cached_path, "Claude transcript lookup")?
    {
        let cwd = PathBuf::from(entry.cwd);
        let cwd = dunce::canonicalize(&cwd).unwrap_or(cwd);
        return Ok(Some((cwd, entry.title)));
    }

    let config_dir = discover_claude_config_dir()?;
    let projects_dir = config_dir.join("projects");
    if !projects_dir.is_dir() {
        return Ok(None);
    }
    let program = "Claude transcript lookup".to_owned();
    let target_filename = format!("{}.jsonl", target_id);
    for project in fs::read_dir(&projects_dir).map_err(|source| CollectorError::Io {
        program: program.clone(),
        source,
    })? {
        let Ok(project) = project else { continue };
        if !project.file_type().is_ok_and(|k| k.is_dir()) {
            continue;
        }
        let candidate_file = project.path().join(&target_filename);
        if candidate_file.is_file()
            && let Some(entry) = read_claude_transcript_metadata(&candidate_file, &program)?
        {
            let cwd = PathBuf::from(entry.cwd);
            let cwd = dunce::canonicalize(&cwd).unwrap_or(cwd);
            return Ok(Some((cwd, entry.title.or(entry.prompt_title))));
        }
    }
    Ok(None)
}

#[derive(Default, Deserialize)]
struct ClaudeModelMessage<'a> {
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
}

#[derive(Default, Deserialize)]
struct ClaudeModelIdentity<'a> {
    #[serde(borrow, rename = "modelId")]
    model_id: Option<Cow<'a, str>>,
}

#[derive(Default, Deserialize)]
struct ClaudeModelAttachment<'a> {
    #[serde(borrow)]
    identity: Option<ClaudeModelIdentity<'a>>,
}

#[derive(Default, Deserialize)]
struct ClaudeModelLine<'a> {
    #[serde(borrow)]
    message: Option<ClaudeModelMessage<'a>>,
    #[serde(borrow)]
    attachment: Option<ClaudeModelAttachment<'a>>,
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
}

pub fn collect_claude_sessions_for_remote() -> Result<Vec<ClaudeRemoteSessionEntry>, CollectorError>
{
    let mut roots = crate::usage_ledger::claude_transcript_roots();
    if let Ok(cfg) = discover_claude_config_dir()
        && cfg.join("projects").is_dir()
        && !roots.iter().any(|(r, _)| r == &cfg)
    {
        roots.insert(0, (cfg, "claude_code"));
    }
    if roots.is_empty() {
        return Ok(Vec::new());
    }
    let program = "Claude transcript store".to_owned();
    let mut entries = Vec::new();
    let mut seen_paths = HashSet::new();
    let session_disk_cache =
        super::meta_disk_cache::load_meta_kind(super::meta_disk_cache::KIND_CLAUDE_SESSION);
    let subagent_disk_cache =
        super::meta_disk_cache::load_meta_kind(super::meta_disk_cache::KIND_CLAUDE_SUBAGENT);
    let mut session_dirty: Vec<(String, u64, i64, String)> = Vec::new();
    let mut subagent_dirty: Vec<(String, u64, i64, String)> = Vec::new();

    for (config_dir, default_agent) in roots {
        let projects_dir = config_dir.join("projects");
        let Ok(projects) = fs::read_dir(&projects_dir) else {
            continue;
        };
        for project in projects {
            let Ok(project) = project else { continue };
            if !project.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let Ok(files) = fs::read_dir(project.path()) else {
                continue;
            };
            let mut project_candidates = Vec::new();
            for file in files.flatten() {
                let path = file.path();
                if path.extension().and_then(|value| value.to_str()) != Some("jsonl")
                    || !file.file_type().is_ok_and(|kind| kind.is_file())
                    || !seen_paths.insert(path.clone())
                {
                    continue;
                }
                let entry_meta = file.metadata().ok();
                let Some((file_len, modified_i64)) =
                    super::meta_disk_cache::fast_file_mark(&path, entry_meta.as_ref())
                else {
                    continue;
                };
                project_candidates.push((modified_i64, file_len, path));
            }
            // Limit scanning to most recent files per project to prevent unbounded I/O
            project_candidates.sort_by_key(|(m, _, _)| std::cmp::Reverse(*m));
            project_candidates.truncate(2000);

            for (idx, (mut modified_i64, mut file_len, path)) in
                project_candidates.into_iter().enumerate()
            {
                // Refresh live NTFS handle mark on the top 4 most recent files per project
                // so a resumed session (>2h old dir entry) never hides open-handle appends.
                if idx < 4
                    && let Some((live_len, live_mod)) =
                        super::meta_disk_cache::fast_file_mark_with_live(&path, None, true)
                {
                    file_len = live_len;
                    modified_i64 = live_mod;
                }
                let path_key = path.to_string_lossy();
                let cached_entry = session_disk_cache
                    .get(path_key.as_ref())
                    .filter(|(c_len, c_mod, _)| *c_len == file_len && *c_mod == modified_i64)
                    .and_then(|(_, _, payload)| {
                        serde_json::from_str::<Option<ClaudeTranscriptEntry>>(payload).ok()
                    });
                let maybe_entry = match cached_entry {
                    Some(hit) => hit,
                    None => {
                        let parsed = read_claude_transcript_metadata(&path, &program)?;
                        if let Ok(serialized) = serde_json::to_string(&parsed) {
                            session_dirty.push((
                                path_key.into_owned(),
                                file_len,
                                modified_i64,
                                serialized,
                            ));
                        }
                        parsed
                    }
                };
                if let Some(entry) = maybe_entry
                    && entry.has_activity
                {
                    let subagents = collect_claude_subagents_with_disk_cache(
                        &path,
                        &subagent_disk_cache,
                        &mut subagent_dirty,
                    );
                    let mut input_tokens = entry.input_tokens;
                    let mut prompt_tokens = entry.prompt_tokens;
                    let mut completion_tokens = entry.completion_tokens;
                    let mut cache_read_tokens = entry.cache_read_tokens;
                    let mut cache_write_tokens = entry.cache_write_tokens;
                    let mut request_count = entry.request_count;
                    let mut last_activity_at_ms = entry.last_activity_at_ms.unwrap_or(0);
                    for sub in &subagents {
                        input_tokens = input_tokens.saturating_add(sub.input_tokens);
                        prompt_tokens = prompt_tokens.saturating_add(sub.prompt_tokens);
                        completion_tokens = completion_tokens.saturating_add(sub.completion_tokens);
                        cache_read_tokens = cache_read_tokens.saturating_add(sub.cache_read_tokens);
                        cache_write_tokens =
                            cache_write_tokens.saturating_add(sub.cache_write_tokens);
                        request_count = request_count.saturating_add(sub.request_count);
                        if sub.last_activity_at_ms > last_activity_at_ms {
                            last_activity_at_ms = sub.last_activity_at_ms;
                        }
                    }
                    let session_id = if subagents.is_empty() {
                        entry.session_id
                    } else {
                        claude_subagent_owner(&path, &entry.session_id).to_owned()
                    };
                    entries.push(ClaudeRemoteSessionEntry {
                        session_id,
                        cwd: entry.cwd,
                        title: entry.title.or(entry.prompt_title),
                        last_activity_at_ms,
                        model: entry.model,
                        input_tokens,
                        prompt_tokens,
                        completion_tokens,
                        cache_read_tokens,
                        cache_write_tokens,
                        context_used_tokens: entry.context_used_tokens,
                        context_window_tokens: entry.context_window_tokens,
                        request_count,
                        desktop: entry.desktop || default_agent == "claude_desktop",
                        subagents,
                    });
                }
            }
        }
    }
    super::meta_disk_cache::upsert_meta_batch(
        super::meta_disk_cache::KIND_CLAUDE_SESSION,
        &session_dirty,
    );
    super::meta_disk_cache::upsert_meta_batch(
        super::meta_disk_cache::KIND_CLAUDE_SUBAGENT,
        &subagent_dirty,
    );
    let stale_session_keys: Vec<String> = session_disk_cache
        .keys()
        .filter(|k| !seen_paths.contains(Path::new(k.as_str())))
        .cloned()
        .collect();
    if stale_session_keys.len() >= 32 {
        super::meta_disk_cache::delete_meta_keys(
            super::meta_disk_cache::KIND_CLAUDE_SESSION,
            &stale_session_keys,
        );
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.last_activity_at_ms));
    entries.truncate(5000);
    note_store_snapshot(STORE_CLAUDE, &entries);
    Ok(entries)
}

/// Inspects the Claude Code session transcript to find the model recorded for the session.
pub fn find_claude_session_model(session_id: &str) -> Option<String> {
    let home = home_dir()?;
    let raw_session_id = session_id.strip_prefix("claude_").unwrap_or(session_id);
    if !validate_safe_session_id(raw_session_id) {
        return None;
    }
    let path = crate::conversation::find_transcript_file(
        &home.join(".claude").join("projects"),
        raw_session_id,
        0,
    )?;
    find_claude_session_model_in_file(&path)
}

pub(crate) fn claude_subagent_owner<'a>(path: &'a Path, metadata_id: &'a str) -> &'a str {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|id| uuid::Uuid::try_parse(id).is_ok())
        .unwrap_or(metadata_id)
}

pub(crate) fn find_claude_session_model_in_file(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    for _ in 0..60 {
        let line = match read_spliced_line(&mut reader) {
            SplicedLine::Line { text, .. } => text,
            SplicedLine::Oversized { head, tail, .. } => {
                let header_slice = claude_message_header_slice(&head);
                let before_content = claude_head_before_content(&head);
                if let Some(model) = extract_first_quoted_json_field(header_slice, "model")
                    .filter(|m| m.trim() != "<synthetic>")
                    .or_else(|| {
                        extract_first_quoted_json_field(before_content, "model")
                            .filter(|m| m.trim() != "<synthetic>")
                    })
                    .or_else(|| {
                        extract_quoted_json_field(&tail, "model")
                            .filter(|m| m.trim() != "<synthetic>")
                    })
                {
                    let trimmed = model.trim();
                    if !trimmed.is_empty() && trimmed != "<synthetic>" {
                        return Some(trimmed.to_string());
                    }
                }
                continue;
            }
            SplicedLine::Eof | SplicedLine::Io(_) => break,
        };
        if let Ok(record) = serde_json::from_str::<ClaudeModelLine<'_>>(&line) {
            if let Some(model) = record.message.as_ref().and_then(|m| m.model.as_deref()) {
                let trimmed = model.trim();
                if !trimmed.is_empty() && trimmed != "<synthetic>" {
                    return Some(trimmed.to_string());
                }
            }
            if let Some(model) = record
                .attachment
                .as_ref()
                .and_then(|a| a.identity.as_ref())
                .and_then(|i| i.model_id.as_deref())
            {
                let trimmed = model.trim();
                if !trimmed.is_empty() {
                    let cleaned = trimmed.split('[').next().unwrap_or(trimmed).trim();
                    if !cleaned.is_empty() && cleaned != "<synthetic>" {
                        return Some(cleaned.to_string());
                    }
                }
            }
            if let Some(model) = record.model.as_deref() {
                let trimmed = model.trim();
                if !trimmed.is_empty() && trimmed != "<synthetic>" {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

fn transcript_session_id_index() -> &'static RwLock<std::collections::HashMap<String, PathBuf>> {
    static INDEX: OnceLock<RwLock<std::collections::HashMap<String, PathBuf>>> = OnceLock::new();
    INDEX.get_or_init(|| RwLock::new(std::collections::HashMap::new()))
}

pub(crate) fn record_claude_session_id_index(path: &Path, session_id: Option<&str>) {
    let Ok(mut idx) = transcript_session_id_index().write() else {
        return;
    };
    if idx.len() >= 16_000 {
        idx.clear();
    }
    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        idx.insert(stem.to_owned(), path.to_path_buf());
    }
    if let Some(sid) = session_id {
        idx.insert(
            sid.trim_start_matches("claude_").to_owned(),
            path.to_path_buf(),
        );
    }
}

pub(crate) fn cached_claude_session_path(raw_id: &str) -> Option<PathBuf> {
    let guard = transcript_metadata_cache().read().ok()?;
    if let Ok(idx) = transcript_session_id_index().read()
        && let Some(path) = idx.get(raw_id)
        && guard
            .get(path.as_path())
            .is_some_and(|s| s.matches_session_id(path, raw_id))
    {
        return Some(path.clone());
    }
    guard
        .iter()
        .find(|(path, state)| state.matches_session_id(path, raw_id))
        .map(|(path, _)| path.clone())
}

pub(crate) fn cached_claude_context_usage(raw_id: &str) -> Option<ContextUsage> {
    let guard = transcript_metadata_cache().read().ok()?;
    if let Ok(idx) = transcript_session_id_index().read()
        && let Some(path) = idx.get(raw_id)
        && let Some(state) = guard.get(path.as_path())
        && state.context_used_tokens > 0
        && state.matches_session_id(path, raw_id)
    {
        let window = state.resolved_context_window();
        return Some(ContextUsage {
            used: state.context_used_tokens,
            window: (window > 0).then_some(window),
        });
    }
    let (_, state) = guard.iter().find(|(path, state)| {
        state.context_used_tokens > 0 && state.matches_session_id(path, raw_id)
    })?;
    let window = state.resolved_context_window();
    Some(ContextUsage {
        used: state.context_used_tokens,
        window: (window > 0).then_some(window),
    })
}
