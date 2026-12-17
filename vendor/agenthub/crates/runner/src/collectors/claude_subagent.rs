use std::{
    borrow::Cow,
    fs,
    io::BufReader,
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
    time::UNIX_EPOCH,
};

use serde::Deserialize;

use super::*;

/// The most agents one conversation lists. A workflow run writes one file per
/// agent, and a session can outgrow any cap; the cap keeps the newest work.
const MAX_SUBAGENTS: usize = 500;

/// The subagents a conversation spawned, from the folder beside its own
/// transcript: `<session>/subagents/agent-<id>.jsonl`, and a workflow's agents
/// at `<session>/subagents/workflows/<run>/agent-*.jsonl` (the run's
/// `journal.jsonl` is not a transcript). Each one's `.meta.json` says what it
/// was for; its own lines carry the usage, and `sessionId` stays the parent's,
/// so it is never listed as a conversation of its own.
#[cfg(test)]
pub(crate) fn collect_claude_subagents(session_file: &Path) -> Vec<ClaudeSubagentEntry> {
    let empty = super::meta_disk_cache::CachedMetaMap::new();
    let mut dirty = Vec::new();
    collect_claude_subagents_with_disk_cache(session_file, &empty, &mut dirty)
}

pub(crate) fn collect_claude_subagents_with_disk_cache(
    session_file: &Path,
    disk_cache: &super::meta_disk_cache::CachedMetaMap,
    dirty: &mut Vec<(String, u64, i64, String)>,
) -> Vec<ClaudeSubagentEntry> {
    let Some(stem) = session_file.file_stem().and_then(|value| value.to_str()) else {
        return Vec::new();
    };
    let Some(project) = session_file.parent() else {
        return Vec::new();
    };
    let subagents = project.join(stem).join("subagents");
    if !subagents.is_dir() {
        return Vec::new();
    }
    let mut files: Vec<(u64, i64, (u64, i64), PathBuf)> = Vec::new();
    let collect_dir = |dir: &Path, out: &mut Vec<(u64, i64, (u64, i64), PathBuf)>| {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut raw_jsonl: Vec<(PathBuf, Option<fs::Metadata>)> = Vec::new();
        let mut meta_marks: std::collections::HashMap<String, (u64, i64)> =
            std::collections::HashMap::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|v| v.to_str()) else {
                continue;
            };
            if let Some(stem) = name.strip_suffix(".meta.json") {
                if stem.starts_with("agent-")
                    && let Some(mark) = super::meta_disk_cache::fast_file_mark(
                        &path,
                        entry.metadata().ok().as_ref(),
                    )
                {
                    meta_marks.insert(stem.to_owned(), mark);
                }
            } else if name.starts_with("agent-")
                && path.extension().and_then(|v| v.to_str()) == Some("jsonl")
            {
                raw_jsonl.push((path, entry.metadata().ok()));
            }
        }
        for (path, meta) in raw_jsonl {
            let stem = path
                .file_stem()
                .and_then(|v| v.to_str())
                .unwrap_or_default();
            let meta_mark = meta_marks.get(stem).copied().unwrap_or((0, 0));
            push_subagent_file(&path, meta.as_ref(), meta_mark, out);
        }
    };
    collect_dir(&subagents, &mut files);
    if let Ok(runs) = fs::read_dir(subagents.join("workflows")) {
        for run in runs.flatten() {
            collect_dir(&run.path(), &mut files);
        }
    }
    files.sort_by_key(|(_, modified, _, _)| std::cmp::Reverse(*modified));
    files.truncate(MAX_SUBAGENTS);
    let now_ms = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    files
        .into_iter()
        .filter_map(|(len, modified, meta_mark, path)| {
            let mut entry = read_claude_subagent_with_disk_cache(
                &path, len, modified, meta_mark, disk_cache, dirty,
            )?;
            if modified > 0 && now_ms.saturating_sub(modified) <= CLAUDE_BG_MAX_STALE_MS {
                entry.is_running = super::claude::is_claude_jsonl_running(&path);
            }
            Some(entry)
        })
        .collect()
}

fn push_subagent_file(
    path: &Path,
    entry_meta: Option<&fs::Metadata>,
    meta_mark: (u64, i64),
    files: &mut Vec<(u64, i64, (u64, i64), PathBuf)>,
) {
    let Some((len, modified)) = super::meta_disk_cache::fast_file_mark(path, entry_meta) else {
        return;
    };
    files.push((len, modified, meta_mark, path.to_path_buf()));
}

#[derive(serde::Serialize, serde::Deserialize)]
struct CachedSubagentDisk {
    meta_mark: (u64, i64),
    entry: Option<ClaudeSubagentEntry>,
}

/// One subagent's read, memoised on the file's size and last write: a finished
/// agent's transcript never changes again, and the console asks for the list
/// every few seconds. A file still being written is read again each time.
type SubagentCacheMap =
    BoundedLruCache<PathBuf, (u64, i64, (u64, i64), Option<ClaudeSubagentEntry>)>;

pub(crate) fn subagent_cache() -> &'static RwLock<SubagentCacheMap> {
    static CACHE: OnceLock<RwLock<SubagentCacheMap>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(BoundedLruCache::new(512)))
}

/// Drops memoised subagent reads belonging to any of the deleted `roots`.
pub(crate) fn forget_subagents_under(roots: &[PathBuf]) {
    if roots.is_empty() {
        return;
    }
    if let Ok(mut guard) = subagent_cache().write() {
        guard.retain(|cached_path| !roots.iter().any(|root| cached_path.starts_with(root)));
    }
}

#[cfg(test)]
pub(crate) fn read_claude_subagent_cached(path: &Path) -> Option<ClaudeSubagentEntry> {
    let (len, modified) = crate::usage_ledger::live_file_mark(path)?;
    let meta_path = path.with_extension("meta.json");
    let meta_mark = super::meta_disk_cache::fast_file_mark(&meta_path, None).unwrap_or((0, 0));
    let empty = super::meta_disk_cache::CachedMetaMap::new();
    let mut dirty = Vec::new();
    read_claude_subagent_with_disk_cache(path, len, modified, meta_mark, &empty, &mut dirty)
}

fn read_claude_subagent_with_disk_cache(
    path: &Path,
    len: u64,
    modified: i64,
    meta_mark: (u64, i64),
    disk_cache: &super::meta_disk_cache::CachedMetaMap,
    dirty: &mut Vec<(String, u64, i64, String)>,
) -> Option<ClaudeSubagentEntry> {
    let path_key = path.to_string_lossy();
    if let Some((c_len, c_mod, payload)) = disk_cache.get(path_key.as_ref())
        && *c_len == len
        && *c_mod == modified
        && let Ok(cached) = serde_json::from_str::<CachedSubagentDisk>(payload)
        && cached.meta_mark == meta_mark
    {
        return cached.entry;
    }
    if let Ok(guard) = subagent_cache().read()
        && let Some((cached_len, cached_modified, cached_meta_mark, entry)) = guard.get(path)
        && *cached_len == len
        && *cached_modified == modified
        && *cached_meta_mark == meta_mark
    {
        let disk_val = CachedSubagentDisk {
            meta_mark,
            entry: entry.clone(),
        };
        if let Ok(serialized) = serde_json::to_string(&disk_val) {
            dirty.push((path_key.into_owned(), len, modified, serialized));
        }
        return entry.clone();
    }
    let entry = read_claude_subagent(path);
    let disk_val = CachedSubagentDisk {
        meta_mark,
        entry: entry.clone(),
    };
    if let Ok(serialized) = serde_json::to_string(&disk_val) {
        dirty.push((path_key.into_owned(), len, modified, serialized));
    }
    if let Ok(mut guard) = subagent_cache().write() {
        guard.insert(
            path.to_path_buf(),
            (len, modified, meta_mark, entry.clone()),
        );
    }
    entry
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentMeta<'a> {
    #[serde(borrow)]
    agent_type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    description: Option<Cow<'a, str>>,
    #[serde(borrow)]
    parent_agent_id: Option<Cow<'a, str>>,
    spawn_depth: Option<u64>,
}

#[derive(Default, Deserialize)]
struct SubagentMessageOwned {
    id: Option<String>,
    model: Option<String>,
    usage: Option<ClaudeUsageFields>,
}

#[derive(Default, Deserialize)]
struct SubagentLineOwned {
    #[serde(rename = "type")]
    record_type: Option<String>,
    message: Option<SubagentMessageOwned>,
}

/// One subagent's transcript: its meta file's own words, and the usage of
/// its calls, which a sidechain line still records.
pub(crate) fn read_claude_subagent(path: &Path) -> Option<ClaudeSubagentEntry> {
    let id = path
        .file_stem()
        .and_then(|value| value.to_str())
        .and_then(|name| name.strip_prefix("agent-"))
        .filter(|id| !id.is_empty())?
        .to_owned();
    let meta_path = path.with_file_name(format!("agent-{id}.meta.json"));
    let meta_text = fs::read_to_string(&meta_path).ok();
    let meta = meta_text
        .as_deref()
        .and_then(|text| serde_json::from_str::<SubagentMeta<'_>>(text).ok())
        .unwrap_or_default();
    let clean_meta = |value: Option<Cow<'_, str>>| {
        value
            .as_deref()
            .filter(|v| !v.is_empty())
            .and_then(|v| metadata_label(v, MAX_CONFIG_VALUE_CHARS))
            .unwrap_or_default()
    };
    let depth = meta.spawn_depth.unwrap_or(1).clamp(1, 16) as u32;
    let kind = clean_meta(meta.agent_type);
    let description = clean_meta(meta.description);
    let parent = clean_meta(meta.parent_agent_id);

    let file = fs::File::open(path).ok()?;
    let last_activity_at_ms = file
        .metadata()
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    let mut reader = BufReader::with_capacity(8 * 1024, file);
    let mut scratch = Vec::with_capacity(8 * 1024);
    let mut model: Option<String> = None;
    let mut usage_acc = BoundedMessageUsage::default();
    while let Ok(Some(parsed_res)) = super::meta_disk_cache::read_jsonl_line_owned::<
        SubagentLineOwned,
        _,
    >(&mut reader, &mut scratch, MAX_PROTOCOL_LINE_BYTES)
    {
        let Ok(record) = parsed_res else {
            continue;
        };
        if record.record_type.as_deref() != Some("assistant") {
            continue;
        }
        let Some(msg) = record.message.as_ref() else {
            continue;
        };
        let Some(usage) = msg.usage.as_ref() else {
            continue;
        };
        let input = usage.input_tokens.unwrap_or(0);
        let output = usage.output_tokens.unwrap_or(0);
        let cache_read = usage.cache_read_input_tokens.unwrap_or(0);
        let cache_write = usage.effective_cache_write();
        if let Some(id) = msg.id.as_deref().filter(|id| !id.is_empty()) {
            usage_acc.record(id, (input, output, cache_read, cache_write));
        } else {
            let fallback = format!("line-{}", usage_acc.request_count);
            usage_acc.record(&fallback, (input, output, cache_read, cache_write));
        }
        if model.is_none() {
            model = msg
                .model
                .as_deref()
                .filter(|m| !m.is_empty() && *m != "<synthetic>")
                .and_then(|v| metadata_label(v, MAX_CONFIG_VALUE_CHARS));
        }
    }
    if usage_acc.request_count == 0 {
        return None;
    }
    let (input_tokens, prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens) =
        usage_acc.detailed_totals();
    Some(ClaudeSubagentEntry {
        id,
        kind,
        description,
        parent,
        depth,
        last_activity_at_ms,
        model,
        input_tokens,
        prompt_tokens,
        completion_tokens,
        cache_read_tokens,
        cache_write_tokens,
        request_count: usage_acc.request_count,
        is_running: false,
    })
}
/// Max age (30 min) for inferring that an unfinished background task or subagent
/// without a live process registration is still running, preventing stale crashed
/// historical transcripts from sticking in `running`.
pub(crate) const CLAUDE_BG_MAX_STALE_MS: i64 = 30 * 60 * 1_000;

/// Checks whether any recently updated subagent transcript beside `session_file`
/// (`<session>/subagents/agent-*.jsonl` or `workflows/<run>/agent-*.jsonl`) still
/// has an unfinished turn.
pub(crate) fn has_running_claude_subagent(session_file: &Path) -> bool {
    let Some(stem) = session_file.file_stem().and_then(|v| v.to_str()) else {
        return false;
    };
    let Some(project) = session_file.parent() else {
        return false;
    };
    let subagents = project.join(stem).join("subagents");
    if !subagents.is_dir() {
        return false;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut files: Vec<(i64, PathBuf)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&subagents) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path.file_name().and_then(|v| v.to_str()).unwrap_or("");
            if name.starts_with("agent-")
                && path.extension().and_then(|v| v.to_str()) == Some("jsonl")
                && let Some((_, modified)) =
                    super::meta_disk_cache::fast_file_mark(&path, entry.metadata().ok().as_ref())
            {
                files.push((modified, path));
            }
        }
    }
    if let Ok(runs) = fs::read_dir(subagents.join("workflows")) {
        for run in runs.flatten() {
            let Ok(agents) = fs::read_dir(run.path()) else {
                continue;
            };
            for agent in agents.flatten() {
                let path = agent.path();
                let name = path.file_name().and_then(|v| v.to_str()).unwrap_or("");
                if name.starts_with("agent-")
                    && path.extension().and_then(|v| v.to_str()) == Some("jsonl")
                    && let Some((_, modified)) = super::meta_disk_cache::fast_file_mark(
                        &path,
                        agent.metadata().ok().as_ref(),
                    )
                {
                    files.push((modified, path));
                }
            }
        }
    }
    files.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
    for (modified_ms, path) in files.into_iter().take(16) {
        if now_ms.saturating_sub(modified_ms) > CLAUDE_BG_MAX_STALE_MS {
            break;
        }
        if super::claude::is_claude_jsonl_running(&path) {
            return true;
        }
    }
    false
}

/// Scans a Claude JSONL tail buffer in chronological order to determine whether any
/// background shell or async subagent launched in the window has not yet received
/// its completion `<task-notification>` (or interruption/stop).
pub(crate) fn claude_tail_has_active_background_task(
    tail: &[u8],
    starts_at_beginning: bool,
) -> bool {
    let mut lines = tail.split(|byte| *byte == b'\n');
    if !starts_at_beginning {
        let _ = lines.next();
    }
    let mut open_bg: Vec<(String, Option<String>)> = Vec::new();
    for line in lines {
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<serde_json::Value>(line) else {
            continue;
        };
        let kind = val
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if kind == "assistant" {
            if let Some(blocks) = val
                .pointer("/message/content")
                .and_then(serde_json::Value::as_array)
            {
                for block in blocks {
                    if block.get("type").and_then(serde_json::Value::as_str) == Some("tool_use")
                        && block
                            .pointer("/input/run_in_background")
                            .and_then(serde_json::Value::as_bool)
                            == Some(true)
                    {
                        let id = block
                            .get("id")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        if !id.is_empty() && !open_bg.iter().any(|(tid, _)| tid == &id) {
                            open_bg.push((id, None));
                        }
                    }
                }
            }
            continue;
        }
        if kind == "system" {
            let subtype = val
                .get("subtype")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if matches!(
                subtype,
                "task_notification"
                    | "task_completed"
                    | "task_failed"
                    | "task_stopped"
                    | "background_task_completed"
            ) {
                let tid = val
                    .get("task_id")
                    .or_else(|| val.get("taskId"))
                    .or_else(|| val.get("agent_id"))
                    .or_else(|| val.get("shell_id"))
                    .and_then(serde_json::Value::as_str);
                close_open_bg_entry(&mut open_bg, tid);
            }
            continue;
        }
        if kind != "user" {
            continue;
        }
        if val
            .pointer("/message/content")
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
            })
        {
            open_bg.clear();
            continue;
        }
        if let Some(notif) = crate::conversation::claude::claude_task_notification_text(&val)
            && let Some((task_id, _, _)) =
                crate::conversation::claude::extract_claude_task_notification(&notif)
        {
            close_open_bg_entry(&mut open_bg, task_id.as_deref());
            continue;
        }
        if let Some(blocks) = val
            .pointer("/message/content")
            .and_then(serde_json::Value::as_array)
        {
            for block in blocks {
                if block.get("type").and_then(serde_json::Value::as_str) != Some("tool_result") {
                    continue;
                }
                let tool_use_id = block
                    .get("tool_use_id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                let failed = block
                    .get("is_error")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                let text = block
                    .get("content")
                    .or_else(|| block.get("output"))
                    .map(crate::conversation::parser::extract_local_text)
                    .unwrap_or_default();
                if failed {
                    open_bg.retain(|(id, _)| id != tool_use_id);
                    continue;
                }
                if let Some(entry) = open_bg.iter_mut().find(|(id, _)| id == tool_use_id) {
                    if let Some(tid) = crate::conversation::claude::extract_claude_bg_task_id(&text)
                    {
                        entry.1 = Some(tid);
                    }
                    continue;
                }
                if crate::conversation::claude::looks_like_claude_bg_output(&text) {
                    let tid = crate::conversation::claude::extract_claude_bg_task_id(&text);
                    open_bg.push((tool_use_id.to_owned(), tid));
                    continue;
                }
                let lower = text.to_ascii_lowercase();
                if (lower.contains("stopped")
                    || lower.contains("killed")
                    || lower.contains("status: completed")
                    || lower.contains("\"status\":\"completed\"")
                    || lower.contains("process exited with code"))
                    && let Some(tid) = crate::conversation::claude::extract_claude_bg_task_id(&text)
                {
                    close_open_bg_entry(&mut open_bg, Some(&tid));
                }
            }
        }
    }
    !open_bg.is_empty()
}

fn close_open_bg_entry(open_bg: &mut Vec<(String, Option<String>)>, task_id: Option<&str>) {
    if let Some(tid) = task_id {
        let before = open_bg.len();
        open_bg.retain(|(use_id, bg_id)| use_id != tid && bg_id.as_deref() != Some(tid));
        if open_bg.len() < before {
            return;
        }
    }
    if open_bg.len() == 1 {
        open_bg.clear();
    }
}

/// Prefix for read-only Claude subagent preview session IDs:
/// `claude_sub_<parent_session_id>__<subagent_id>`.
pub const CLAUDE_SUBAGENT_PREFIX: &str = "claude_sub_";

pub fn claude_subagent_session_id(parent_raw_id: &str, sub_id: &str) -> String {
    let parent = parent_raw_id
        .strip_prefix("claude_")
        .unwrap_or(parent_raw_id);
    format!("{CLAUDE_SUBAGENT_PREFIX}{parent}__{sub_id}")
}

pub fn parse_claude_subagent_session_id(session_id: &str) -> Option<(&str, &str)> {
    let rest = session_id.strip_prefix(CLAUDE_SUBAGENT_PREFIX)?;
    let (parent_id, sub_id) = rest.split_once("__")?;
    if parent_id.is_empty()
        || sub_id.is_empty()
        || sub_id.contains("__")
        || !validate_safe_session_id(parent_id)
        || !validate_safe_session_id(sub_id)
    {
        return None;
    }
    Some((parent_id, sub_id))
}

fn find_subagent_file_under_parent_dir(
    parent_subagents_dir: &Path,
    sub_id: &str,
) -> Option<PathBuf> {
    if !parent_subagents_dir.is_dir() {
        return None;
    }
    let filename = format!("agent-{sub_id}.jsonl");
    let direct = parent_subagents_dir.join(&filename);
    if direct.is_file() {
        return Some(direct);
    }
    let workflows = parent_subagents_dir.join("workflows");
    if let Ok(runs) = fs::read_dir(&workflows) {
        for run in runs.flatten() {
            let candidate = run.path().join(&filename);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Locates `<project>/<parent_id>/subagents/(workflows/<run>/)?agent-<sub_id>.jsonl`
/// and optionally the parent `<project>/<parent_id>.jsonl`.
pub fn find_claude_subagent_transcript_path(
    projects_dir: &Path,
    workspace: Option<&Path>,
    parent_id: &str,
    sub_id: &str,
) -> Option<(PathBuf, Option<PathBuf>)> {
    if !validate_safe_session_id(parent_id) || !validate_safe_session_id(sub_id) {
        return None;
    }
    if let Some(ws) = workspace {
        let proj = projects_dir.join(crate::conversation::sanitize_claude_project_dir(ws));
        if let Some(sub_file) =
            find_subagent_file_under_parent_dir(&proj.join(parent_id).join("subagents"), sub_id)
        {
            let parent_file = proj.join(format!("{parent_id}.jsonl"));
            return Some((sub_file, parent_file.is_file().then_some(parent_file)));
        }
    }
    if let Ok(entries) = fs::read_dir(projects_dir) {
        for entry in entries.flatten() {
            let proj = entry.path();
            if !proj.is_dir() {
                continue;
            }
            if let Some(sub_file) =
                find_subagent_file_under_parent_dir(&proj.join(parent_id).join("subagents"), sub_id)
            {
                let parent_file = proj.join(format!("{parent_id}.jsonl"));
                return Some((sub_file, parent_file.is_file().then_some(parent_file)));
            }
        }
    }
    None
}

/// Resolves `(cwd, title, is_running)` for a `claude_sub_<parent>__<sub_id>` preview request.
pub fn find_claude_subagent_session_info(
    session_id: &str,
    param_cwd: Option<&Path>,
) -> Result<Option<(PathBuf, Option<String>, bool)>, CollectorError> {
    let Some((parent_id, sub_id)) = parse_claude_subagent_session_id(session_id) else {
        return Ok(None);
    };
    let config_dir = discover_claude_config_dir()?;
    let projects_dir = config_dir.join("projects");
    if !projects_dir.is_dir() {
        return Ok(None);
    }
    let Some((sub_file, parent_file)) =
        find_claude_subagent_transcript_path(&projects_dir, param_cwd, parent_id, sub_id)
    else {
        return Ok(None);
    };
    let parent_cwd = parent_file
        .as_deref()
        .and_then(|p| {
            read_claude_transcript_metadata(p, "Claude subagent parent")
                .ok()
                .flatten()
        })
        .map(|m| PathBuf::from(m.cwd))
        .filter(|p| !p.as_os_str().is_empty() && *p != Path::new("."))
        .or_else(|| {
            param_cwd
                .filter(|p| !p.as_os_str().is_empty() && *p != Path::new("."))
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd = dunce::canonicalize(&parent_cwd).unwrap_or(parent_cwd);
    let meta = read_claude_subagent(&sub_file);
    let title = meta.as_ref().and_then(|m| {
        if !m.description.is_empty() {
            Some(m.description.clone())
        } else if !m.kind.is_empty() {
            Some(m.kind.clone())
        } else {
            None
        }
    });
    let is_running = super::claude::is_claude_jsonl_running(&sub_file);
    Ok(Some((cwd, title, is_running)))
}
