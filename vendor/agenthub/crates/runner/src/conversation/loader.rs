use super::*;

/// Loads a bounded conversation preview for one session, or an empty list when
/// no transcript exists. Never returns tool payloads beyond what the provider
/// already wrote into its own local transcript on this machine.
pub fn load_session_conversation(
    home: &Path,
    agent_type: AgentType,
    session_id: &str,
) -> Vec<Value> {
    load_session_conversation_with_workspace(home, agent_type, session_id, None)
}

pub type TranscriptFileFingerprint = (PathBuf, u64, Option<SystemTime>);

/// Returns `true` when every tracked transcript file still exists with the
/// exact same `(len, mtime)` on disk.
pub fn transcript_fingerprints_unchanged(fingerprints: &[TranscriptFileFingerprint]) -> bool {
    !fingerprints.is_empty()
        && fingerprints.iter().all(|(path, c_len, c_mtime)| {
            let Some(meta) = fs::metadata(path).ok() else {
                return false;
            };
            meta.len() == *c_len && meta.modified().ok() == *c_mtime
        })
}

/// Checks whether a session's on-disk transcript changed relative to caller-held
/// `known_fingerprints`.
///
/// Checking `known_fingerprints` directly via `fs::metadata` avoids relying on
/// the 10-second `conversation_cache()` TTL, so idle sessions perform zero disk
/// reads and zero JSON parses indefinitely.
pub fn load_session_conversation_if_changed(
    home: &Path,
    agent_type: AgentType,
    session_id: &str,
    workspace: Option<&Path>,
    known_fingerprints: &[TranscriptFileFingerprint],
) -> Option<(Vec<TranscriptFileFingerprint>, Vec<Value>)> {
    if validate_session_id(session_id).is_err() {
        return None;
    }
    if transcript_fingerprints_unchanged(known_fingerprints)
        && !(agent_type == AgentType::Codex
            && has_new_codex_segment(home, session_id, known_fingerprints))
    {
        return None;
    }

    Some(load_session_conversation_inner(
        home, agent_type, session_id, workspace,
    ))
}

/// Loads a bounded conversation preview for one session with optional workspace path
/// to allow fast O(1) transcript lookup without recursive directory scans.
pub fn load_session_conversation_with_workspace(
    home: &Path,
    agent_type: AgentType,
    session_id: &str,
    workspace: Option<&Path>,
) -> Vec<Value> {
    load_session_conversation_inner(home, agent_type, session_id, workspace).1
}

fn load_session_conversation_inner(
    home: &Path,
    agent_type: AgentType,
    session_id: &str,
    workspace: Option<&Path>,
) -> (Vec<TranscriptFileFingerprint>, Vec<Value>) {
    if validate_session_id(session_id).is_err() {
        return (Vec::new(), Vec::new());
    }
    // Remote sessions often arrive prefixed with provider namespaces (e.g. claude_<uuid>, antigravity_<id>, grok_<id>).
    // Strip provider-specific prefixes so on-disk transcript matching finds the raw file name / UUID.
    let raw_session_id = session_id
        .strip_prefix("claude_")
        .or_else(|| session_id.strip_prefix("antigravity_"))
        .unwrap_or(session_id);

    if let AgentType::Plugin(ref plugin_id) = agent_type {
        return (
            Vec::new(),
            crate::plugins::load_plugin_conversation(plugin_id, session_id, workspace),
        );
    }

    let cache_key = (
        home.to_path_buf(),
        agent_type.clone(),
        session_id.to_string(),
    );
    let mut can_try_incremental: Option<(PathBuf, u64, Option<SystemTime>)> = None;
    if let Ok(guard) = conversation_cache().read()
        && let Some(entry) = guard.get(&cache_key)
        && !entry.fingerprints.is_empty()
        && !(agent_type == AgentType::Codex
            && has_new_codex_segment(home, raw_session_id, &entry.fingerprints))
    {
        if entry.fingerprints.len() == 1 {
            let (p, c_len, c_mtime) = &entry.fingerprints[0];
            let meta = fs::metadata(p).ok();
            let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let mtime = meta.and_then(|m| m.modified().ok());
            if len == *c_len && mtime == *c_mtime {
                return (entry.fingerprints.clone(), entry.messages.as_ref().clone());
            }
            if entry.incremental.is_some() && len > *c_len && len <= MAX_CONVERSATION_BYTES {
                can_try_incremental = Some((p.clone(), len, mtime));
            }
        } else if entry.fingerprints.iter().all(|(p, c_len, c_mtime)| {
            let meta = fs::metadata(p).ok();
            let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let mtime = meta.and_then(|m| m.modified().ok());
            len == *c_len && mtime == *c_mtime
        }) {
            return (entry.fingerprints.clone(), entry.messages.as_ref().clone());
        }
    }
    if let Some((inc_path, new_len, new_mtime)) = can_try_incremental
        && let Ok(mut guard) = conversation_cache().write()
        && let Some(entry) = guard.get_mut(&cache_key)
        && let Some(ref mut inc_state) = entry.incremental
        && let Some(updated) = super::incremental::try_advance_incremental(
            inc_state,
            &inc_path,
            new_len,
            raw_session_id,
            session_id,
        )
    {
        let fresh_fps = vec![(inc_path, new_len, new_mtime)];
        entry.fingerprints = fresh_fps.clone();
        let shared = std::sync::Arc::new(updated);
        entry.messages = std::sync::Arc::clone(&shared);
        let items = std::sync::Arc::try_unwrap(shared).unwrap_or_else(|arc| arc.as_ref().clone());
        return (fresh_fps, items);
    }

    let mut paths = Vec::new();
    match agent_type {
        AgentType::Codex => {
            let codex_root = home.join(".codex");
            let fresh_index = ensure_codex_path_index(&codex_root);
            let mut index_matched_root = false;
            if let Ok(guard) = codex_path_index().read()
                && let Some((_, _, ref cached_root, ref index)) = *guard
                && cached_root == &codex_root
            {
                index_matched_root = true;
                if let Some(matched) = index.by_id.get(raw_session_id) {
                    for p in matched {
                        if p.is_file() {
                            paths.push(p.clone());
                        }
                    }
                }
                if paths.is_empty() {
                    for (name, p) in &index.list {
                        if codex_rollout_matches_session_id(name, raw_session_id) && p.is_file() {
                            paths.push(p.clone());
                        }
                    }
                }
            }
            if paths.is_empty()
                && (!index_matched_root || (!fresh_index && !is_watched_codex_root(&codex_root)))
            {
                let sessions_dir = codex_root.join("sessions");
                let archived_dir = codex_root.join("archived_sessions");
                if sessions_dir.is_dir() {
                    collect_provider_transcripts(&sessions_dir, raw_session_id, 0, &mut paths);
                }
                if archived_dir.is_dir() {
                    collect_provider_transcripts(&archived_dir, raw_session_id, 0, &mut paths);
                }
                if !paths.is_empty()
                    && let Ok(mut guard) = codex_path_index().write()
                    && let Some((_, _, ref cached_root, ref mut index)) = *guard
                    && cached_root == &codex_root
                {
                    for p in &paths {
                        index.insert_path(p.clone());
                    }
                }
            }
            if paths.is_empty() {
                // Only scan direct jsonl files in codex_root without recursively traversing subdirectories
                if let Ok(entries) = fs::read_dir(&codex_root) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.is_file()
                            && path.extension().and_then(|v| v.to_str()) == Some("jsonl")
                        {
                            let name = path
                                .file_name()
                                .and_then(|v| v.to_str())
                                .unwrap_or_default();
                            if codex_rollout_matches_session_id(name, raw_session_id) {
                                paths.push(path);
                            }
                        }
                    }
                }
            }
        }
        AgentType::ClaudeCode | AgentType::ClaudeDesktop => {
            if let Some((parent_id, sub_id)) =
                crate::collectors::parse_claude_subagent_session_id(session_id)
            {
                let projects_root = home.join(".claude").join("projects");
                if let Some((sub_path, _)) = crate::collectors::find_claude_subagent_transcript_path(
                    &projects_root,
                    workspace,
                    parent_id,
                    sub_id,
                ) {
                    paths.push(sub_path);
                }
            } else {
                if let Some(ws) = workspace {
                    if let Some(direct) = find_claude_workspace_transcript(home, ws, raw_session_id)
                    {
                        paths.push(direct);
                    }
                }
                if paths.is_empty() {
                    let projects_root = home.join(".claude").join("projects");
                    let fresh_index = ensure_claude_path_index(&projects_root);
                    let mut found = false;
                    let mut index_matched_root = false;
                    if let Ok(guard) = claude_path_index().read() {
                        if let Some((_, _, ref cached_root, ref map)) = *guard {
                            if cached_root == &projects_root {
                                index_matched_root = true;
                                if let Some(p) = map.get(raw_session_id)
                                    && p.is_file()
                                {
                                    paths.push(p.clone());
                                    found = true;
                                }
                            }
                        }
                    }
                    if !found && (!fresh_index || !index_matched_root) {
                        collect_transcript_files(&projects_root, raw_session_id, 0, &mut paths);
                        if let Some(first) = paths.first() {
                            if let Ok(mut guard) = claude_path_index().write() {
                                if let Some((_, _, ref cached_root, ref mut map)) = *guard {
                                    if cached_root == &projects_root {
                                        map.insert(raw_session_id.to_string(), first.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        _ => paths.extend(find_agent_transcript(home, &agent_type, raw_session_id)),
    }
    paths.sort();
    paths.dedup();

    let fingerprints: Vec<(PathBuf, u64, Option<SystemTime>)> = paths
        .iter()
        .map(|p| {
            let meta = fs::metadata(p).ok();
            let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let mtime = meta.and_then(|m| m.modified().ok());
            (p.clone(), len, mtime)
        })
        .collect();

    if let Ok(guard) = conversation_cache().read()
        && let Some(entry) = guard.get(&cache_key)
        && entry.fingerprints == fingerprints
    {
        return (fingerprints, entry.messages.as_ref().clone());
    }
    let mut sources: Vec<_> = fingerprints.iter().collect();
    let mut omitted = sources.len() > 8;
    if omitted {
        sources.drain(4..sources.len() - 4);
    }
    let multi_source = sources.len() > 1;
    let file_budget = transcript_file_budget(&sources);
    let mut records = Vec::new();
    let mut seen = HashMap::<String, usize>::new();
    let mut seen_uuids = std::collections::HashSet::<String>::new();
    let child = matches!(agent_type, AgentType::ClaudeCode | AgentType::ClaudeDesktop)
        && crate::collectors::parse_claude_subagent_session_id(session_id).is_some();
    for (source, &(path, _, _)) in sources.iter().enumerate() {
        let (values, partial) = read_transcript_windows(path, file_budget);
        omitted |= partial;
        let Some(start) = transcript_start(&values, raw_session_id, session_id) else {
            continue;
        };
        for value in values.into_iter().skip(start) {
            if !child && value.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            // Claude Code resume replay re-appends prior transcript entries verbatim with the same uuid.
            if let Some(uuid) = value
                .get("uuid")
                .and_then(Value::as_str)
                .filter(|u| !u.is_empty())
                && !seen_uuids.insert(uuid.to_owned())
            {
                continue;
            }
            if multi_source {
                let key = serde_json::to_string(&value).unwrap_or_default();
                if seen.get(&key).is_some_and(|previous| *previous != source) {
                    continue;
                }
                seen.insert(key, source);
            }
            records.push(value);
        }
    }
    // Untimestamped records retain source order rather than invented chronology.
    if records
        .iter()
        .all(|v| v.get("timestamp").and_then(Value::as_str).is_some())
    {
        records.sort_by(|a, b| a["timestamp"].as_str().cmp(&b["timestamp"].as_str()));
    }
    let all_have_timestamps = records
        .iter()
        .all(|v| v.get("timestamp").and_then(Value::as_str).is_some());
    let last_timestamp = if all_have_timestamps {
        records
            .last()
            .and_then(|v| v.get("timestamp").and_then(Value::as_str))
            .map(str::to_owned)
    } else {
        None
    };
    if super::antigravity::is_antigravity_record_sequence(&records) {
        let items = super::antigravity::normalize_antigravity_records(&records);
        let output = budget_conversation(items, omitted);
        if let Ok(mut guard) = conversation_cache().write() {
            guard.insert(
                cache_key,
                CachedConversationEntry {
                    fingerprints: fingerprints.clone(),
                    messages: std::sync::Arc::new(output.clone()),
                    incremental: None,
                },
            );
        }
        return (fingerprints, output);
    }

    let mut items = Vec::new();
    let mut item_sizes = Vec::new();
    let mut claude_trackers = super::claude::ClaudeTranscriptTrackers::default();
    let mut codex_call_map = HashMap::<String, usize>::new();
    let mut codex_final = None;
    let mut codex_turn = None;
    for value in &records {
        super::incremental::process_record_into_items(
            value,
            &mut claude_trackers,
            &mut codex_call_map,
            &mut codex_final,
            &mut codex_turn,
            &mut items,
            &mut item_sizes,
        );
    }
    let output = super::incremental::budget_conversation_with_sizes(&items, &item_sizes, omitted);
    let incremental = if fingerprints.len() == 1
        && !records.is_empty()
        && !omitted
        && fingerprints[0].1 <= MAX_CONVERSATION_BYTES
        && !fingerprints[0]
            .0
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".zst"))
    {
        super::incremental::read_head_sample(&fingerprints[0].0).map(|head_sample| {
            super::incremental::IncrementalTranscriptState {
                path: fingerprints[0].0.clone(),
                offset: fingerprints[0].1,
                head_sample,
                all_have_timestamps,
                last_timestamp,
                omitted,
                items,
                item_sizes,
                claude_trackers,
                codex_call_map,
                codex_final,
                codex_turn,
                seen_uuids,
            }
        })
    } else {
        None
    };
    if let Ok(mut guard) = conversation_cache().write() {
        guard.insert(
            cache_key,
            CachedConversationEntry {
                fingerprints: fingerprints.clone(),
                messages: std::sync::Arc::new(output.clone()),
                incremental,
            },
        );
    }
    (fingerprints, output)
}

fn transcript_start(values: &[Value], raw_id: &str, session_id: &str) -> Option<usize> {
    let mut expected_parent = None;
    let mut inherited = false;
    let mut first_turn = None;
    for (index, record) in values.iter().enumerate() {
        if record["type"] != "session_meta" {
            expected_parent = None;
            if inherited
                && first_turn.is_none()
                && record["payload"]["type"] == "task_started"
                && record
                    .pointer("/payload/turn_attribution/parent_turn_id")
                    .and_then(Value::as_str)
                    .is_some()
            {
                first_turn = Some(index);
            }
            continue;
        }
        let meta = &record["payload"];
        let Some(id) = meta["id"].as_str() else {
            continue;
        };
        if id != raw_id && id != session_id {
            if Some(id) != expected_parent {
                return None;
            }
            inherited = true;
        }
        expected_parent = meta
            .pointer("/source/subagent/thread_spawn/parent_thread_id")
            .and_then(Value::as_str)
            .filter(|parent| meta["forked_from_id"].as_str() == Some(*parent));
    }
    if inherited { first_turn } else { Some(0) }
}

// Charge small files first so unused space benefits earlier and later segments
// equally. A compressed file's on-disk length cannot bound the decoded bytes.
fn transcript_file_budget(sources: &[&TranscriptFileFingerprint]) -> u64 {
    if sources.len() <= 1 {
        return MAX_CONVERSATION_BYTES;
    }
    let mut lengths: Vec<_> = sources
        .iter()
        .map(|(path, len, _)| {
            if path.extension().is_some_and(|ext| ext == "zst") {
                u64::MAX
            } else {
                *len
            }
        })
        .collect();
    lengths.sort_unstable();
    let mut remaining = MAX_CONVERSATION_BYTES;
    for (i, len) in lengths.into_iter().enumerate() {
        let share = remaining / (sources.len() - i) as u64;
        if len >= share {
            return share;
        }
        remaining -= len;
    }
    MAX_CONVERSATION_BYTES
}

/// Reads the bounded head/tail windows of one transcript and returns the parsed
/// records. Lines are parsed exactly once here: callers reuse these values
/// instead of re-parsing the same JSONL text.
pub(crate) fn parse_window_bytes(bytes: &[u8], values: &mut Vec<Value>, invalid: &mut bool) {
    if bytes.is_empty() {
        return;
    }
    // Zero-copy UTF-8 fast path when the chunk is plain UTF-8 without BOM or UTF-16 NUL bytes.
    let maybe_utf8 = (!bytes.starts_with(&[0xff, 0xfe])
        && !bytes.starts_with(&[0xfe, 0xff])
        && !bytes.iter().take(64).any(|&b| b == 0))
    .then(|| std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes)).ok())
    .flatten();
    if let Some(text) = maybe_utf8 {
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || super::incremental::should_skip_raw_transcript_line(trimmed) {
                continue;
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(value) => values.push(value),
                Err(_) => *invalid = true,
            }
        }
        return;
    }
    let text = decode_local_text(bytes);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || super::incremental::should_skip_raw_transcript_line(trimmed) {
            continue;
        }
        match serde_json::from_str::<Value>(trimmed) {
            Ok(value) => values.push(value),
            Err(_) => *invalid = true,
        }
    }
}

fn read_zst_transcript_windows(path: &Path, budget: u64) -> (Vec<Value>, bool) {
    let Ok(file) = fs::File::open(path) else {
        return (Vec::new(), true);
    };
    let Ok(mut decoder) = zstd::stream::Decoder::new(std::io::BufReader::new(file)) else {
        return (Vec::new(), true);
    };
    let head_cap = (budget / 4).max(16 * 1024) as usize;
    let tail_cap = (budget as usize).saturating_sub(head_cap).max(32 * 1024);
    let mut head = Vec::with_capacity(head_cap.min(256 * 1024));
    let mut tail = std::collections::VecDeque::<u8>::new();
    let mut buf = [0u8; 32 * 1024];
    let mut total_read: u64 = 0;
    let mut overflowed = false;
    loop {
        let n = match decoder.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return (Vec::new(), true),
        };
        total_read = total_read.saturating_add(n as u64);
        let chunk = &buf[..n];
        if head.len() < head_cap {
            let take = (head_cap - head.len()).min(n);
            head.extend_from_slice(&chunk[..take]);
            if take < n {
                overflowed = true;
                for &b in &chunk[take..] {
                    if tail.len() >= tail_cap {
                        tail.pop_front();
                    }
                    tail.push_back(b);
                }
            }
        } else {
            overflowed = true;
            for &b in chunk {
                if tail.len() >= tail_cap {
                    tail.pop_front();
                }
                tail.push_back(b);
            }
        }
        if total_read > MAX_CONVERSATION_BYTES.saturating_mul(2) {
            overflowed = true;
            break;
        }
    }
    if overflowed {
        if let Some(end) = head.iter().rposition(|b| *b == b'\n') {
            head.truncate(end + 1);
        } else {
            head.clear();
        }
    }
    let mut invalid = overflowed;
    let mut values = Vec::new();
    parse_window_bytes(&head, &mut values, &mut invalid);
    drop(head);
    if !tail.is_empty() {
        let tail_vec: Vec<u8> = tail.into_iter().collect();
        if let Some(start) = tail_vec.iter().position(|b| *b == b'\n') {
            parse_window_bytes(&tail_vec[start + 1..], &mut values, &mut invalid);
        } else {
            parse_window_bytes(&tail_vec, &mut values, &mut invalid);
        }
    }
    (values, invalid)
}

pub(crate) fn read_transcript_windows(path: &Path, budget: u64) -> (Vec<Value>, bool) {
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".zst"))
    {
        return read_zst_transcript_windows(path, budget);
    }
    let Ok(mut file) = fs::File::open(path) else {
        return (Vec::new(), true);
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let partial = len > budget;
    let head_len = if partial { budget / 4 } else { len };
    let mut head = Vec::with_capacity((head_len as usize).min(256 * 1024));
    if (&mut file).take(head_len).read_to_end(&mut head).is_err() {
        return (Vec::new(), true);
    }
    if partial {
        if let Some(end) = head.iter().rposition(|b| *b == b'\n') {
            head.truncate(end + 1);
        } else {
            head.clear();
        }
    }
    let mut invalid = partial;
    let mut values = Vec::new();
    // Parse head then free its buffer before allocating/reading the tail window.
    parse_window_bytes(&head, &mut values, &mut invalid);
    drop(head);

    if partial {
        let tail_len = budget - head_len;
        if file
            .seek(SeekFrom::Start(len.saturating_sub(tail_len)))
            .is_ok()
        {
            let mut tail = Vec::with_capacity((tail_len as usize).min(256 * 1024));
            if file.take(tail_len).read_to_end(&mut tail).is_ok()
                && let Some(start) = tail.iter().position(|b| *b == b'\n')
            {
                parse_window_bytes(&tail[start + 1..], &mut values, &mut invalid);
            }
        }
    }
    (values, invalid)
}

pub(crate) fn budget_conversation(items: Vec<Value>, omitted: bool) -> Vec<Value> {
    let items = deduplicate_consecutive_user_messages(items);
    let mut selected = std::collections::BTreeSet::new();
    let mut bytes = 2usize;
    let budget = MAX_CONVERSATION_RESPONSE_BYTES - 2048;
    let message = |item: &Value| {
        item["kind"] == "message" && (item["role"] == "user" || item["role"] == "assistant")
    };
    // Protect opening/latest natural-language turns before allocating tool output.
    let mut order = Vec::new();
    order.extend(items.iter().position(message));
    order.extend(items.iter().position(|i| message(i) && i["role"] == "user"));
    order.extend(
        items
            .iter()
            .rposition(|i| message(i) && i["role"] == "assistant"),
    );
    order.extend(
        items
            .iter()
            .rposition(|i| message(i) && i["role"] == "user"),
    );
    order.extend((0..items.len()).rev().filter(|i| message(&items[*i])));
    order.extend((0..items.len()).rev());
    for i in order {
        if selected.contains(&i) {
            continue;
        }
        let size = super::incremental::json_serialized_len_without_images(&items[i]) + 1;
        if selected.len() < MAX_CONVERSATION_MESSAGES - 1 && bytes + size <= budget {
            selected.insert(i);
            bytes += size;
        }
    }
    let truncated = selected.len() < items.len() || omitted;
    let mut output: Vec<Value> = selected.into_iter().map(|i| items[i].clone()).collect();
    super::incremental::trim_conversation_images_to_budget(&mut output, bytes);
    if truncated {
        output.insert(output.len().min(1), conversation_item("system", "status", "历史记录折叠", "当前为有界会话预览，部分记录未载入或已省略；展示已读取的开场与最新对话，原始历史未修改。", "completed"));
    }
    output
}
