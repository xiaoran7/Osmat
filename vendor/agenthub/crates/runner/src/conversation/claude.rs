use super::*;

#[derive(Default)]
pub(crate) struct ClaudeTranscriptTrackers {
    /// Maps Claude `tool_use.id` -> `(tool_name, item_idx in items)`.
    pub(crate) tool_map: HashMap<String, (String, usize)>,
    /// Maps background `task_id` / `agent_id` / `tool_use_id` -> `item_idx in items`.
    pub(crate) bg_tasks: HashMap<String, usize>,
}

/// Returns true when a Claude `tool_result` body indicates a background shell or async subagent launch.
pub(crate) fn looks_like_claude_bg_output(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("command running in background")
        || lower.contains("running in the background")
        || lower.contains("running in background")
        || lower.contains("async agent launched")
        || lower.contains("background task started")
}

/// Extracts a background task/shell/agent identifier from Claude tool output or `<task-notification>` text.
pub(crate) fn extract_claude_bg_task_id(text: &str) -> Option<String> {
    for tag in ["task-id", "agent-id", "shell-id"] {
        if let Some(id) = super::parser::xml_tag(text, tag) {
            let trimmed = id.trim();
            if is_valid_bg_id(trimmed) {
                return Some(trimmed.to_owned());
            }
        }
    }
    let lower = text.to_ascii_lowercase();
    let markers = [
        "with id:",
        "task_id\":",
        "taskid\":",
        "shell_id\":",
        "shellid\":",
        "agent_id\":",
        "agentid\":",
        "task_id:",
        "taskid:",
        "shell_id:",
        "shellid:",
        "agent_id:",
        "agentid:",
        "task_id=",
        "shell_id=",
        "agent_id=",
        "id:",
    ];
    let lower_bytes = lower.as_bytes();
    for marker in markers {
        let mut search_from = 0usize;
        while let Some(rel) = lower[search_from..].find(marker) {
            let abs_pos = search_from + rel;
            let pos = abs_pos + marker.len();
            let boundary_ok = abs_pos == 0
                || !(lower_bytes[abs_pos - 1].is_ascii_alphanumeric()
                    || lower_bytes[abs_pos - 1] == b'_');
            if boundary_ok && let Some(tok) = take_id_token(&text[pos..]) {
                return Some(tok);
            }
            search_from = pos;
        }
    }
    None
}

fn is_valid_bg_id(token: &str) -> bool {
    let len = token.len();
    (2..=64).contains(&len)
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        && !matches!(
            token.to_ascii_lowercase().as_str(),
            "true"
                | "false"
                | "null"
                | "none"
                | "ok"
                | "error"
                | "running"
                | "completed"
                | "failed"
        )
}

fn take_id_token(slice: &str) -> Option<String> {
    let trimmed = slice.trim_start_matches(|c: char| {
        c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ':' | '=')
    });
    let token: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .collect();
    is_valid_bg_id(&token).then_some(token)
}

/// Extracts `(task_id, normalized_status, summary)` from a `<task-notification>` payload.
pub(crate) fn extract_claude_task_notification(
    text: &str,
) -> Option<(Option<String>, &'static str, String)> {
    if !text.contains("<task-notification>") {
        return None;
    }
    let task_id = extract_claude_bg_task_id(text);
    let raw_status = super::parser::xml_tag(text, "status").unwrap_or_default();
    let status = match raw_status.trim().to_ascii_lowercase().as_str() {
        "failed" | "error" | "killed" | "cancelled" | "canceled" | "timeout" | "aborted" => {
            "failed"
        }
        _ => "completed",
    };
    let summary = super::parser::xml_tag(text, "summary")
        .or_else(|| super::parser::xml_tag(text, "result"))
        .unwrap_or_else(|| "后台任务状态已更新".to_owned());
    Some((task_id, status, summary))
}

/// Extracts plain text from either string or array `message.content` when it holds `<task-notification>`.
pub(crate) fn claude_task_notification_text(value: &Value) -> Option<String> {
    let content = value
        .pointer("/message/content")
        .or_else(|| value.get("content"))?;
    if let Some(s) = content.as_str() {
        return s.contains("<task-notification>").then(|| s.to_owned());
    }
    if let Some(arr) = content.as_array() {
        for block in arr {
            if block.get("type").and_then(Value::as_str) == Some("text")
                && let Some(t) = block.get("text").and_then(Value::as_str)
                && t.contains("<task-notification>")
            {
                return Some(t.to_owned());
            }
        }
    }
    None
}

fn close_bg_task_at(
    trackers: &mut ClaudeTranscriptTrackers,
    items: &mut [Value],
    item_sizes: &mut [usize],
    idx: usize,
    final_status: &str,
    note: Option<&str>,
) {
    if idx >= items.len() {
        return;
    }
    items[idx]["status"] = Value::String(final_status.to_owned());
    items[idx]["background"] = Value::Bool(false);
    if let Some(extra) = note.map(str::trim).filter(|s| !s.is_empty()) {
        let prev = items[idx]["content"].as_str().unwrap_or_default();
        if !prev.contains(extra) {
            let merged = super::parser::clamp_conversation_content(
                &if prev.is_empty() {
                    extra.to_owned()
                } else {
                    format!("{prev}\n\n〔结果〕\n{extra}")
                },
                3_500,
            );
            items[idx]["content"] = Value::String(merged.clone());
            items[idx]["text"] = Value::String(merged);
        }
    }
    if idx < item_sizes.len() {
        item_sizes[idx] = super::incremental::json_serialized_len(&items[idx]) + 1;
    }
    trackers.bg_tasks.retain(|_, v| *v != idx);
}

fn resolve_bg_task_index(
    trackers: &ClaudeTranscriptTrackers,
    items: &[Value],
    task_id: Option<&str>,
) -> Option<usize> {
    if let Some(tid) = task_id {
        if let Some(&idx) = trackers.bg_tasks.get(tid)
            && idx < items.len()
        {
            return Some(idx);
        }
        if let Some(idx) = items.iter().rposition(|it| {
            it.get("background").and_then(Value::as_bool) == Some(true)
                && it.get("status").and_then(Value::as_str) == Some("running")
                && it
                    .get("content")
                    .and_then(Value::as_str)
                    .is_some_and(|c| c.contains(tid))
        }) {
            return Some(idx);
        }
    }
    // Fallback: if exactly one background task is currently open, pair with it.
    let mut running_indices = items.iter().enumerate().filter_map(|(i, it)| {
        (it.get("background").and_then(Value::as_bool) == Some(true)
            && it.get("status").and_then(Value::as_str) == Some("running"))
        .then_some(i)
    });
    let first = running_indices.next()?;
    running_indices.next().is_none().then_some(first)
}

/// Applies Claude-specific cross-line `tool_use` / `tool_result` / `<task-notification>`
/// state pairing into `items` before standard Codex/generic append.
/// Returns `normalized` with already-merged background `tool_result` cards filtered out.
pub(crate) fn apply_claude_record_state(
    trackers: &mut ClaudeTranscriptTrackers,
    value: &Value,
    items: &mut [Value],
    item_sizes: &mut [usize],
    mut normalized: Vec<Value>,
) -> Vec<Value> {
    // 1. Pair `<task-notification>` completion/failure back to its launched background tool.
    if let Some(notif_text) = claude_task_notification_text(value)
        && let Some((task_id, final_status, summary)) =
            extract_claude_task_notification(&notif_text)
        && let Some(idx) = resolve_bg_task_index(trackers, items, task_id.as_deref())
    {
        close_bg_task_at(
            trackers,
            items,
            item_sizes,
            idx,
            final_status,
            Some(&summary),
        );
        return normalized;
    }

    // 2. Pair cross-line `tool_result` blocks for background launch / stop / error.
    let Some(blocks) = value.pointer("/message/content").and_then(Value::as_array) else {
        return normalized;
    };
    let mut inline_tool_ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut visible_results: Vec<(&Value, String)> = Vec::new();
    let mut empty_results: Vec<&Value> = Vec::new();
    for b in blocks {
        let btype = b.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(
            btype,
            "tool_use" | "tool_call" | "function_call" | "custom_tool_call"
        ) {
            if let Some(id) = b.get("id").and_then(Value::as_str) {
                inline_tool_ids.insert(id);
            }
            continue;
        }
        if !matches!(
            btype,
            "tool_result" | "function_call_output" | "custom_tool_call_output"
        ) {
            continue;
        }
        let tid = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
        if !tid.is_empty() && inline_tool_ids.contains(tid) {
            continue;
        }
        let details = b
            .get("content")
            .or_else(|| b.get("output"))
            .map(super::parser::extract_local_text)
            .unwrap_or_default();
        if details.trim().is_empty() {
            empty_results.push(b);
        } else {
            visible_results.push((b, details));
        }
    }
    for b in empty_results {
        let tool_use_id = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
        let failed = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
        if let Some((tool_name, tool_idx)) = trackers.tool_map.get(tool_use_id).cloned() {
            let already_bg = tool_idx < items.len()
                && items[tool_idx].get("background").and_then(Value::as_bool) == Some(true);
            if failed && already_bg {
                close_bg_task_at(trackers, items, item_sizes, tool_idx, "failed", None);
            } else if !failed
                && matches!(
                    tool_name.as_str(),
                    "TaskStop" | "KillShell" | "StopTask" | "kill_shell"
                )
            {
                let ref_id = items
                    .get(tool_idx)
                    .and_then(|it| it.get("content").and_then(Value::as_str))
                    .and_then(extract_claude_bg_task_id);
                if let Some(target_idx) = resolve_bg_task_index(trackers, items, ref_id.as_deref())
                {
                    close_bg_task_at(trackers, items, item_sizes, target_idx, "completed", None);
                }
            }
        }
    }
    if visible_results.is_empty() {
        return normalized;
    }

    let mut result_cursor = 0usize;
    let mut keep = Vec::with_capacity(normalized.len());
    for mut item in normalized.drain(..) {
        if item["role"] == "system" && item["kind"] == "tool" {
            let entry = visible_results.get(result_cursor);
            result_cursor += 1;
            if let Some((b, details)) = entry {
                let tool_use_id = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
                let failed = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                let trimmed = details.trim();
                let mapped = trackers.tool_map.get(tool_use_id).cloned();

                if let Some((tool_name, tool_idx)) = mapped {
                    item["label"] = Value::String(format!("{tool_name} · 结果"));
                    let is_stop_tool = matches!(
                        tool_name.as_str(),
                        "TaskStop" | "KillShell" | "StopTask" | "kill_shell"
                    );
                    let is_poll_tool = matches!(
                        tool_name.as_str(),
                        "TaskOutput" | "BashOutput" | "task_output" | "bash_output"
                    );
                    let already_bg = tool_idx < items.len()
                        && items[tool_idx].get("background").and_then(Value::as_bool) == Some(true);
                    let bg_launched = !failed
                        && !is_stop_tool
                        && !is_poll_tool
                        && (already_bg || looks_like_claude_bg_output(trimmed));

                    if bg_launched && tool_idx < items.len() {
                        items[tool_idx]["status"] = Value::String("running".to_owned());
                        items[tool_idx]["background"] = Value::Bool(true);
                        if !trimmed.is_empty() {
                            let prev = items[tool_idx]["content"].as_str().unwrap_or_default();
                            let merged = super::parser::clamp_conversation_content(
                                &if prev.is_empty() {
                                    trimmed.to_owned()
                                } else {
                                    format!("{prev}\n\n〔结果〕\n{trimmed}")
                                },
                                3_500,
                            );
                            items[tool_idx]["content"] = Value::String(merged.clone());
                            items[tool_idx]["text"] = Value::String(merged);
                        }
                        if tool_idx < item_sizes.len() {
                            item_sizes[tool_idx] =
                                super::incremental::json_serialized_len(&items[tool_idx]) + 1;
                        }
                        if !tool_use_id.is_empty() {
                            trackers.bg_tasks.insert(tool_use_id.to_owned(), tool_idx);
                        }
                        if let Some(tid) = extract_claude_bg_task_id(trimmed) {
                            trackers.bg_tasks.insert(tid, tool_idx);
                        }
                        // Folded into the running background tool item; omit duplicate result card.
                        continue;
                    }

                    if failed && already_bg && tool_idx < items.len() {
                        close_bg_task_at(
                            trackers,
                            items,
                            item_sizes,
                            tool_idx,
                            "failed",
                            (!trimmed.is_empty()).then_some(trimmed),
                        );
                        continue;
                    }

                    // If TaskStop/KillShell succeeded or TaskOutput reports completion for a tracked task_id, close it.
                    let lower = trimmed.to_ascii_lowercase();
                    let reports_terminal = (is_stop_tool && !failed)
                        || (is_poll_tool
                            && (lower.contains("status: completed")
                                || lower.contains("\"status\":\"completed\"")
                                || lower.contains("status: failed")
                                || lower.contains("\"status\":\"failed\"")
                                || lower.contains("process exited with code")));
                    if reports_terminal {
                        let ref_id = extract_claude_bg_task_id(trimmed).or_else(|| {
                            items
                                .get(tool_idx)
                                .and_then(|it| it.get("content").and_then(Value::as_str))
                                .and_then(extract_claude_bg_task_id)
                        });
                        if let Some(target_idx) =
                            resolve_bg_task_index(trackers, items, ref_id.as_deref())
                        {
                            let terminal_status =
                                if failed || lower.contains("failed") || lower.contains("killed") {
                                    "failed"
                                } else {
                                    "completed"
                                };
                            close_bg_task_at(
                                trackers,
                                items,
                                item_sizes,
                                target_idx,
                                terminal_status,
                                None,
                            );
                        }
                    }
                }
            }
        }
        keep.push(item);
    }
    keep
}

/// Records newly appended Claude `tool_use` items into `trackers` so subsequent
/// `tool_result` and `<task-notification>` records can pair back to their item indices.
pub(crate) fn record_appended_claude_tools(
    trackers: &mut ClaudeTranscriptTrackers,
    value: &Value,
    items: &[Value],
    before_len: usize,
) {
    let Some(blocks) = value.pointer("/message/content").and_then(Value::as_array) else {
        return;
    };
    let tool_uses: Vec<(&str, &str)> = blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
        .filter_map(|b| Some((b.get("id")?.as_str()?, b.get("name")?.as_str()?)))
        .collect();
    if tool_uses.is_empty() {
        return;
    }
    let mut use_cursor = 0usize;
    for (offset, item) in items[before_len..].iter().enumerate() {
        if item["role"] == "assistant" && item["kind"] == "tool" {
            if let Some(&(id, name)) = tool_uses.get(use_cursor) {
                let idx = before_len + offset;
                trackers
                    .tool_map
                    .insert(id.to_owned(), (name.to_owned(), idx));
                if item.get("background").and_then(Value::as_bool) == Some(true) {
                    trackers.bg_tasks.insert(id.to_owned(), idx);
                }
                use_cursor += 1;
            }
        }
    }
}

/// Merges an inline `tool_result` block inside the same content array as its `tool_use`
/// (preserving background launch state), or appends an unpaired result card.
pub(crate) fn apply_inline_block_tool_result(
    block: &Value,
    pending_tools: &HashMap<String, usize>,
    items: &mut Vec<Value>,
) {
    let details = block
        .get("content")
        .or_else(|| block.get("output"))
        .map(super::parser::extract_local_text)
        .unwrap_or_default();
    let failed = block
        .get("is_error")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let matched = block
        .get("tool_use_id")
        .and_then(Value::as_str)
        .and_then(|id| pending_tools.get(id).copied());
    if let Some(index) = matched {
        let bg_running = !failed
            && (items[index].get("background").and_then(Value::as_bool) == Some(true)
                || looks_like_claude_bg_output(&details));
        if !details.trim().is_empty() {
            let merged = super::parser::clamp_conversation_content(
                &format!(
                    "{}\n\n〔结果〕\n{}",
                    items[index]["content"].as_str().unwrap_or_default(),
                    details.trim()
                ),
                3_500,
            );
            items[index]["content"] = Value::String(merged.clone());
            items[index]["text"] = Value::String(merged);
        }
        if failed {
            items[index]["status"] = Value::String("failed".to_owned());
            items[index]["background"] = Value::Bool(false);
        } else if bg_running {
            items[index]["status"] = Value::String("running".to_owned());
            items[index]["background"] = Value::Bool(true);
        }
    } else if !details.trim().is_empty() {
        items.push(conversation_item(
            "system",
            "tool",
            "工具结果",
            &details,
            if failed { "failed" } else { "completed" },
        ));
    }
}
