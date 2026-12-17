use super::*;

pub(crate) const MAX_DIFF_JSON_BYTES: usize = 65_536;
const MAX_CLAUDE_TOOL_OUTPUT_BYTES: usize = 65_536;
const MAX_CLAUDE_TOOL_INPUT_CHARS: usize = 4_096;

pub(crate) fn redact_bounded_claude(text: &str, max_bytes: usize) -> String {
    let mut cleaned = crate::privacy::redact_paths_inside_text(text);
    crate::collectors::truncate_utf8_bytes(&mut cleaned, max_bytes);
    cleaned
}

pub(crate) fn classify_claude_tool(
    name: &str,
    input: &Value,
) -> (&'static str, Option<String>, Option<String>, Option<String>) {
    let command = input
        .get("command")
        .or_else(|| input.get("cmd"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_bounded_claude(s, 4096));
    let path = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .or_else(|| input.get("notebook_path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_bounded_claude(s, 1024));
    let input_summary = if input.is_null() {
        None
    } else {
        let raw = serde_json::to_string(input).unwrap_or_default();
        if raw.is_empty() || raw == "{}" {
            None
        } else {
            let mut cleaned = crate::privacy::redact_paths_inside_text(&raw);
            if cleaned.chars().count() > MAX_CLAUDE_TOOL_INPUT_CHARS {
                cleaned = cleaned.chars().take(MAX_CLAUDE_TOOL_INPUT_CHARS).collect();
            }
            Some(cleaned)
        }
    };
    match name {
        "Bash" | "BashTool" => ("commandExecution", command, None, input_summary),
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" | "fileChange" => {
            ("fileChange", None, path, input_summary)
        }
        _ => ("toolCall", None, None, input_summary),
    }
}

pub(crate) fn extract_claude_tool_result_text(content: Option<&Value>) -> Option<String> {
    let val = content?;
    let raw = match val {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .or_else(|| item.get("text").and_then(Value::as_str))
                    .or_else(|| item.get("content").and_then(Value::as_str))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => map
            .get("text")
            .or_else(|| map.get("content"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| serde_json::to_string(val).unwrap_or_default()),
        _ => String::new(),
    };
    if raw.trim().is_empty() {
        None
    } else {
        Some(redact_bounded_claude(&raw, MAX_CLAUDE_TOOL_OUTPUT_BYTES))
    }
}

pub(crate) fn build_claude_tool_item(
    tool: &ClaudePendingTool,
    status: &str,
    output: Option<&str>,
) -> Value {
    let mut item = json!({
        "id": tool.id,
        "type": tool.item_type,
        "status": status,
    });
    if let Some(ref desc) = tool.description {
        item["description"] = json!(desc);
    }
    if tool.background && status == "running" {
        item["background"] = json!(true);
    }
    match tool.item_type.as_str() {
        "commandExecution" => {
            if let Some(ref cmd) = tool.command {
                item["command"] = json!(cmd);
            }
            if !tool.name.is_empty() {
                item["toolName"] = json!(tool.name);
            }
            if let Some(out) = output {
                item["output"] = json!(out);
            }
        }
        "fileChange" => {
            if let Some(ref path) = tool.path {
                item["path"] = json!(path);
            }
            if !tool.name.is_empty() {
                item["name"] = json!(tool.name);
            }
            if let Some(out) = output {
                item["output"] = json!(out);
            }
        }
        _ => {
            if !tool.name.is_empty() {
                item["name"] = json!(tool.name);
                item["tool"] = json!(tool.name);
            }
            if let Some(ref inp) = tool.input {
                item["input"] = json!(inp);
            }
            if let Some(out) = output {
                item["output"] = json!(out);
            }
        }
    }
    item
}

pub(crate) fn flush_claude_pending_tools(
    pending_tools: &mut HashMap<String, Vec<ClaudePendingTool>>,
    session_id: &str,
    failed: bool,
    messages: &mut Vec<Value>,
) {
    let Some(tools) = pending_tools.remove(session_id) else {
        return;
    };
    let status = if failed { "failed" } else { "completed" };
    for tool in tools {
        if !failed && tool.background {
            continue;
        }
        let item = build_claude_tool_item(&tool, status, None);
        messages.push(json!({
            "method": "item/completed",
            "params": {
                "threadId": session_id,
                "turnId": tool.turn_id,
                "itemId": tool.id,
                "item": item
            }
        }));
    }
}

pub(crate) fn serialize_bounded_json_diff(
    mut obj: serde_json::Map<String, Value>,
    max_bytes: usize,
) -> String {
    for _ in 0..16 {
        let encoded = Value::Object(obj.clone()).to_string();
        if encoded.len() <= max_bytes {
            return encoded;
        }
        let excess = encoded.len() - max_bytes;
        let longest_key = obj
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.len())))
            .max_by_key(|(_, len)| *len)
            .map(|(k, _)| k);
        let Some(key) = longest_key else {
            break;
        };
        if let Some(Value::String(s)) = obj.get_mut(&key) {
            if s.is_empty() {
                break;
            }
            let shrink = (excess / 2).max(1).min(s.len());
            let target = s.len().saturating_sub(shrink);
            crate::collectors::truncate_utf8_bytes(s, target);
        }
    }
    for value in obj.values_mut() {
        if let Value::String(s) = value {
            s.clear();
        }
    }
    Value::Object(obj).to_string()
}
#[derive(Debug, Clone)]
pub(crate) struct ClaudeBgTask {
    pub(crate) tool: ClaudePendingTool,
    pub(crate) task_id: Option<String>,
}

pub(crate) fn claude_segmented_item_id(prefix: &str, turn_id: &str, seq: u32) -> String {
    if seq == 0 {
        format!("{prefix}:{turn_id}")
    } else {
        format!("{prefix}:{turn_id}:{seq}")
    }
}

pub(crate) fn has_active_claude_bg_tools(
    bg_map: &HashMap<String, Vec<ClaudeBgTask>>,
    session_id: &str,
    orig_session_id: &str,
) -> bool {
    bg_map.get(session_id).is_some_and(|v| !v.is_empty())
        || (session_id != orig_session_id
            && bg_map.get(orig_session_id).is_some_and(|v| !v.is_empty()))
}

pub(crate) fn record_claude_bg_launch(
    bg_map: &mut HashMap<String, Vec<ClaudeBgTask>>,
    session_id: &str,
    tool: ClaudePendingTool,
    output: Option<&str>,
) {
    let task_id = output.and_then(crate::conversation::claude::extract_claude_bg_task_id);
    let list = bg_map.entry(session_id.to_string()).or_default();
    if let Some(existing) = list.iter_mut().find(|entry| entry.tool.id == tool.id) {
        existing.tool = tool;
        if task_id.is_some() {
            existing.task_id = task_id;
        }
    } else {
        list.push(ClaudeBgTask { tool, task_id });
    }
}

pub(crate) fn parse_claude_system_task_event(
    msg: &Value,
) -> Option<(Option<String>, bool, Option<String>)> {
    let subtype = msg.get("subtype").and_then(Value::as_str).unwrap_or("");
    if !matches!(
        subtype,
        "task_notification"
            | "task_completed"
            | "task_failed"
            | "task_stopped"
            | "background_task_completed"
    ) {
        return None;
    }
    let summary = msg
        .get("summary")
        .or_else(|| msg.get("message"))
        .or_else(|| msg.get("output"))
        .or_else(|| msg.get("result"))
        .and_then(Value::as_str)
        .map(|s| redact_bounded_claude(s, MAX_CLAUDE_TOOL_OUTPUT_BYTES));
    let task_id = msg
        .get("task_id")
        .or_else(|| msg.get("taskId"))
        .or_else(|| msg.get("agent_id"))
        .or_else(|| msg.get("agentId"))
        .or_else(|| msg.get("shell_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            summary
                .as_deref()
                .and_then(crate::conversation::claude::extract_claude_bg_task_id)
        });
    let raw_status = msg
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or(subtype)
        .to_ascii_lowercase();
    let failed = msg
        .get("is_error")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || raw_status.contains("fail")
        || raw_status.contains("error")
        || raw_status.contains("kill")
        || raw_status.contains("cancel")
        || raw_status.contains("timeout");
    Some((task_id, failed, summary))
}

pub(crate) fn handle_claude_task_completion(
    bg_map: &mut HashMap<String, Vec<ClaudeBgTask>>,
    active_turns: &HashMap<String, String>,
    session_id: &str,
    orig_session_id: &str,
    task_id: Option<&str>,
    failed: bool,
    summary: Option<&str>,
    messages: &mut Vec<Value>,
) -> bool {
    let key = if bg_map.get(session_id).is_some_and(|v| !v.is_empty()) {
        session_id.to_string()
    } else if session_id != orig_session_id
        && bg_map.get(orig_session_id).is_some_and(|v| !v.is_empty())
    {
        orig_session_id.to_string()
    } else {
        return false;
    };
    let Some(list) = bg_map.get_mut(&key) else {
        return false;
    };
    let pos = task_id
        .and_then(|tid| {
            list.iter()
                .position(|entry| entry.task_id.as_deref() == Some(tid) || entry.tool.id == tid)
        })
        .or_else(|| (list.len() == 1).then_some(0));
    let Some(idx) = pos else {
        return false;
    };
    let mut completed = list.remove(idx);
    if list.is_empty() {
        bg_map.remove(&key);
    }
    completed.tool.background = false;
    let status = if failed { "failed" } else { "completed" };
    let mut item = build_claude_tool_item(&completed.tool, status, summary);
    item["background"] = json!(false);
    messages.push(json!({
        "method": "item/completed",
        "params": {
            "threadId": session_id,
            "turnId": completed.tool.turn_id,
            "itemId": completed.tool.id,
            "item": item
        }
    }));
    if !active_turns.contains_key(session_id)
        && !active_turns.contains_key(orig_session_id)
        && !has_active_claude_bg_tools(bg_map, session_id, orig_session_id)
    {
        messages.push(json!({
            "method": "thread/status/changed",
            "params": { "threadId": session_id, "status": { "type": "idle" } }
        }));
    }
    true
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn maybe_close_claude_bg_on_tool_result(
    bg_map: &mut HashMap<String, Vec<ClaudeBgTask>>,
    active_turns: &HashMap<String, String>,
    session_id: &str,
    orig_session_id: &str,
    tool: &ClaudePendingTool,
    is_err: bool,
    output: Option<&str>,
    messages: &mut Vec<Value>,
) {
    let is_stop_tool = matches!(
        tool.name.as_str(),
        "TaskStop" | "KillShell" | "StopTask" | "kill_shell"
    );
    let is_poll_tool = matches!(
        tool.name.as_str(),
        "TaskOutput" | "BashOutput" | "task_output" | "bash_output"
    );
    let out_str = output.unwrap_or("");
    let lower = out_str.to_ascii_lowercase();
    let reports_terminal = (is_stop_tool && !is_err)
        || (is_poll_tool
            && (lower.contains("status: completed")
                || lower.contains("\"status\":\"completed\"")
                || lower.contains("status: failed")
                || lower.contains("\"status\":\"failed\"")
                || lower.contains("process exited with code")));
    if !reports_terminal {
        return;
    }
    let tid = crate::conversation::claude::extract_claude_bg_task_id(out_str).or_else(|| {
        tool.input
            .as_deref()
            .and_then(crate::conversation::claude::extract_claude_bg_task_id)
    });
    let failed = is_err || lower.contains("failed") || lower.contains("killed");
    handle_claude_task_completion(
        bg_map,
        active_turns,
        session_id,
        orig_session_id,
        tid.as_deref(),
        failed,
        output,
        messages,
    );
}

pub(crate) fn flush_claude_bg_tools_on_exit(
    bg_map: &mut HashMap<String, Vec<ClaudeBgTask>>,
    session_id: &str,
    messages: &mut Vec<Value>,
) -> bool {
    let Some(tasks) = bg_map.remove(session_id) else {
        return false;
    };
    if tasks.is_empty() {
        return false;
    }
    for mut task in tasks {
        task.tool.background = false;
        let mut item = build_claude_tool_item(&task.tool, "failed", None);
        item["background"] = json!(false);
        messages.push(json!({
            "method": "item/completed",
            "params": {
                "threadId": session_id,
                "turnId": task.tool.turn_id,
                "itemId": task.tool.id,
                "item": item
            }
        }));
    }
    true
}

pub(crate) fn build_claude_approval_event(
    req_id: &str,
    session_id: &str,
    active_turn_id: &str,
    tool_name_str: &str,
    req: &Value,
    input: &Value,
) -> Value {
    let is_file = matches!(
        tool_name_str,
        "Edit" | "Write" | "NotebookEdit" | "fileChange"
    );
    let file_path = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .or_else(|| input.get("notebook_path"))
        .and_then(Value::as_str);
    let command = input
        .get("command")
        .or_else(|| input.get("cmd"))
        .and_then(Value::as_str);
    let reason = req
        .get("description")
        .or_else(|| req.get("reason"))
        .and_then(Value::as_str);

    if is_file {
        let diff = if let (Some(old_str), Some(new_str)) = (
            input.get("old_string").and_then(Value::as_str),
            input.get("new_string").and_then(Value::as_str),
        ) {
            let mut sanitized_old = crate::privacy::redact_paths_inside_text(old_str);
            let mut sanitized_new = crate::privacy::redact_paths_inside_text(new_str);
            crate::collectors::truncate_utf8_bytes(&mut sanitized_old, 24_000);
            crate::collectors::truncate_utf8_bytes(&mut sanitized_new, 24_000);
            let mut obj = serde_json::Map::new();
            obj.insert("old_string".into(), Value::String(sanitized_old));
            obj.insert("new_string".into(), Value::String(sanitized_new));
            Some(serialize_bounded_json_diff(obj, MAX_DIFF_JSON_BYTES))
        } else if let Some(content) = input.get("content").and_then(Value::as_str) {
            let mut sanitized = crate::privacy::redact_paths_inside_text(content);
            crate::collectors::truncate_utf8_bytes(&mut sanitized, 48_000);
            let mut obj = serde_json::Map::new();
            obj.insert("new_string".into(), Value::String(sanitized));
            Some(serialize_bounded_json_diff(obj, MAX_DIFF_JSON_BYTES))
        } else if let Some(new_source) = input.get("new_source").and_then(Value::as_str) {
            let mut sanitized = crate::privacy::redact_paths_inside_text(new_source);
            crate::collectors::truncate_utf8_bytes(&mut sanitized, 48_000);
            let mut obj = serde_json::Map::new();
            obj.insert("new_string".into(), Value::String(sanitized));
            Some(serialize_bounded_json_diff(obj, MAX_DIFF_JSON_BYTES))
        } else if let Some(raw_diff) = input
            .get("diff")
            .or_else(|| input.get("patch"))
            .and_then(Value::as_str)
        {
            let mut sanitized = crate::privacy::redact_paths_inside_text(raw_diff);
            crate::collectors::truncate_utf8_bytes(&mut sanitized, 65536);
            Some(sanitized)
        } else {
            None
        };

        json!({
            "id": format!("claude_req_{}", req_id),
            "method": "item/fileChange/requestApproval",
            "params": {
                "threadId": session_id,
                "turnId": active_turn_id,
                "requestId": req_id,
                "toolName": tool_name_str,
                "filePath": file_path,
                "diff": diff,
                "reason": reason,
                "availableDecisions": ["accept", "decline"]
            }
        })
    } else {
        let cmd_preview = command.unwrap_or(tool_name_str);
        json!({
            "id": format!("claude_req_{}", req_id),
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": session_id,
                "turnId": active_turn_id,
                "requestId": req_id,
                "toolName": tool_name_str,
                "command": cmd_preview,
                "reason": reason,
                "availableDecisions": ["accept", "decline"]
            }
        })
    }
}
/// Checks on-disk running state for read-only mirrored Claude/Codex sessions and
/// produces a `thread/status/changed` event with an updated binding on transition.
pub(crate) fn maybe_emit_mirror_status_event(
    generation: &str,
    hub_id: &str,
    binding: &SessionBinding,
    provider: &crate::domain::AgentType,
    primary_path: &Path,
    last_running: &mut Option<bool>,
) -> Option<HostEvent> {
    let live_running = match provider {
        crate::domain::AgentType::ClaudeCode | crate::domain::AgentType::ClaudeDesktop => {
            let raw_id = binding
                .provider_session_id
                .strip_prefix("claude_")
                .unwrap_or(&binding.provider_session_id);
            crate::collectors::claude::is_claude_transcript_path_running(primary_path, raw_id)
        }
        crate::domain::AgentType::Codex => {
            crate::collectors::codex_rollout::codex_rollout_running_state(primary_path)?
        }
        _ => return None,
    };
    let prev_running = last_running.unwrap_or(binding.execution_state == ExecutionState::Running);
    let should_emit = live_running != prev_running
        || (live_running && binding.execution_state != ExecutionState::Running);
    *last_running = Some(live_running);
    if !should_emit {
        return None;
    }
    let mut updated_binding = binding.clone();
    updated_binding.execution_state = if live_running {
        ExecutionState::Running
    } else {
        ExecutionState::Idle
    };
    let status_type = if live_running { "active" } else { "idle" };
    Some(HostEvent {
        event_id: uuid::Uuid::new_v4().to_string(),
        host_generation: generation.to_owned(),
        binding: Some(updated_binding),
        hub_session_id: Some(hub_id.to_owned()),
        provider_session_id: Some(binding.provider_session_id.clone()),
        kind: "thread/status/changed".to_owned(),
        raw: json!({
            "method": "thread/status/changed",
            "params": {
                "threadId": binding.provider_session_id,
                "status": { "type": status_type }
            }
        }),
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    })
}
