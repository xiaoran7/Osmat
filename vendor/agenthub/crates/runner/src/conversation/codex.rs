use super::parser::{clean_message_text, compact_json, conversation_item, extract_local_text};
use super::*;

pub(crate) const REDACTED_COLLAB_PLACEHOLDER: &str = "（加密协作载荷）";

pub(crate) fn compaction_candidate(record: &Value) -> Option<String> {
    let payload = &record["payload"];
    if record["type"] != "response_item"
        || payload["type"] != "message"
        || payload["role"] != "assistant"
        || payload["phase"] != "final_answer"
    {
        return None;
    }
    let mut text = extract_local_text(&payload["content"]);
    if text.trim_end().ends_with("</oai-mem-citation>")
        && let Some(start) = text.rfind("<oai-mem-citation>")
    {
        text.truncate(start);
    }
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn is_fernet_token_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.len() >= 60
        && trimmed.starts_with("gAAAAAB")
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'='))
}

fn is_collab_secret_placeholder_line(line: &str) -> bool {
    let trimmed = line.trim();
    let Some(inner) = trimmed
        .strip_prefix("{{SECRET_")
        .and_then(|s| s.strip_suffix("}}"))
    else {
        return false;
    };
    !inner.is_empty()
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Returns `true` when `raw` has at least one non-empty line and every non-empty
/// line is an opaque OpenAI/Fernet collaboration token (`gAAAAAB...`) or `{{SECRET_...}}` marker.
pub(crate) fn is_opaque_encrypted_or_secret_payload(raw: &str) -> bool {
    let mut saw_non_empty = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        saw_non_empty = true;
        if !is_fernet_token_line(trimmed) && !is_collab_secret_placeholder_line(trimmed) {
            return false;
        }
    }
    saw_non_empty
}

pub(crate) fn clean_collab_agent_label(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("/root/")
        .or_else(|| trimmed.strip_prefix("/root"))
        .unwrap_or(trimmed)
        .trim_matches('/');
    if stripped.is_empty() {
        "子代理".to_owned()
    } else {
        stripped.to_owned()
    }
}

/// Parses Codex multi-agent collaboration envelope headers:
/// `Message Type: <KIND> / Task name: ... / Sender: ... / Payload: <BODY>`.
pub(crate) fn parse_codex_collab_envelope(raw: &str) -> Option<(String, Option<String>, String)> {
    let trimmed = raw.trim_start();
    let first_line = trimmed.lines().next()?;
    let msg_type = first_line.strip_prefix("Message Type:")?.trim();
    if msg_type.is_empty() {
        return None;
    }
    let payload_marker = "\nPayload:";
    let marker_pos = trimmed.find(payload_marker)?;
    let header_block = &trimmed[..marker_pos];
    let body = trimmed[marker_pos + payload_marker.len()..]
        .trim_start_matches(['\r', '\n'])
        .to_owned();
    let mut sender: Option<String> = None;
    for line in header_block.lines().skip(1) {
        if let Some(val) = line.strip_prefix("Sender:") {
            let s = val.trim();
            if !s.is_empty() {
                sender = Some(s.to_owned());
            }
        }
    }
    Some((msg_type.to_owned(), sender, body))
}

fn redact_opaque_json_fields(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if let Value::String(s) = v
                    && matches!(
                        k.as_str(),
                        "message" | "prompt" | "payload" | "input" | "text"
                    )
                    && is_opaque_encrypted_or_secret_payload(s)
                {
                    *s = REDACTED_COLLAB_PLACEHOLDER.to_owned();
                } else {
                    redact_opaque_json_fields(v);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                redact_opaque_json_fields(item);
            }
        }
        _ => {}
    }
}

/// Handles Codex multi-agent collaboration `agent_message` rollout items so opaque
/// encrypted blobs (`gAAAAAB...`, `encrypted_content`) and `{{SECRET_...}}` markers
/// are never rendered as assistant bubbles, and readable subagent reports are folded
/// cleanly without leaking `/root/...` pseudo-paths into the path redactor.
pub(crate) fn normalize_codex_collab_agent_message(value: &Value) -> Option<Vec<Value>> {
    let event_type = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let payload = value.get("payload").unwrap_or(value);
    let payload_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    let is_response_agent_msg = event_type == "response_item" && payload_type == "agent_message";
    let raw_text = payload
        .get("content")
        .or_else(|| payload.get("message"))
        .map(extract_local_text)
        .unwrap_or_default();
    let parsed_envelope = parse_codex_collab_envelope(&raw_text);

    if !is_response_agent_msg && parsed_envelope.is_none() {
        return None;
    }

    let (msg_kind, env_sender, body) = match parsed_envelope {
        Some((kind, sender, body)) => (kind, sender, body),
        None => ("MESSAGE".to_owned(), None, raw_text),
    };

    if body.trim().is_empty() || is_opaque_encrypted_or_secret_payload(&body) {
        return Some(Vec::new());
    }
    let clean_body = clean_message_text(&body);
    if clean_body.is_empty() || is_opaque_encrypted_or_secret_payload(&clean_body) {
        return Some(Vec::new());
    }

    let author_raw = payload
        .get("author")
        .and_then(Value::as_str)
        .or(env_sender.as_deref())
        .unwrap_or_default();
    let agent_name = clean_collab_agent_label(author_raw);
    let label = if msg_kind.eq_ignore_ascii_case("FINAL_ANSWER") {
        format!("子代理回报 · {agent_name}")
    } else {
        format!("子代理消息 · {agent_name}")
    };
    Some(vec![conversation_item(
        "assistant",
        "tool",
        &label,
        &clean_body,
        "completed",
    )])
}

/// Extracts reasoning summary or text from a Codex rollout `"reasoning"` payload.
pub(crate) fn extract_codex_reasoning_item(payload: &Value) -> Option<Value> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(summary) = payload.get("summary").and_then(Value::as_array) {
        for entry in summary {
            let t = extract_local_text(entry);
            if !t.trim().is_empty() {
                parts.push(t.trim().to_owned());
            }
        }
    }
    if parts.is_empty()
        && let Some(content) = payload.get("content").and_then(Value::as_array)
    {
        for entry in content {
            let t = extract_local_text(entry);
            if !t.trim().is_empty() {
                parts.push(t.trim().to_owned());
            }
        }
    }
    if parts.is_empty()
        && let Some(text) = payload.get("text").and_then(Value::as_str)
        && !text.trim().is_empty()
    {
        parts.push(text.trim().to_owned());
    }
    let joined = clean_message_text(&parts.join("\n\n"));
    (!joined.is_empty())
        .then(|| conversation_item("assistant", "thinking", "思考过程", &joined, "completed"))
}

/// Converts a Codex `apply_patch` body (`*** Begin Patch` / `*** Update File: ...`)
/// into standard unified diff headers (`--- a/...`, `+++ b/...`) so Web & Android
/// diff viewers highlight +/- hunks cleanly.
pub fn format_codex_apply_patch(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.contains("*** Begin Patch")
        && !trimmed.starts_with("*** Update File:")
        && !trimmed.starts_with("*** Add File:")
    {
        return None;
    }
    let mut out = String::with_capacity(trimmed.len() + 64);
    for line in trimmed.lines() {
        if line.starts_with("*** Begin Patch") || line.starts_with("*** End Patch") {
            continue;
        }
        if let Some(path) = line.strip_prefix("*** Update File:") {
            let p = path.trim();
            out.push_str(&format!("--- a/{p}\n+++ b/{p}\n"));
        } else if let Some(path) = line.strip_prefix("*** Add File:") {
            let p = path.trim();
            out.push_str(&format!("--- /dev/null\n+++ b/{p}\n@@ -0,0 +1 @@\n"));
        } else if let Some(path) = line.strip_prefix("*** Delete File:") {
            let p = path.trim();
            out.push_str(&format!("--- a/{p}\n+++ /dev/null\n@@ -1 +0,0 @@\n"));
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    let result = out.trim().to_owned();
    (!result.is_empty()).then_some(result)
}

/// Formats Codex `function_call` / `custom_tool_call` details, extracting `cmd` or `apply_patch` diffs.
pub(crate) fn format_codex_tool_payload(payload: &Value) -> (Option<String>, String) {
    let name = payload
        .get("name")
        .or_else(|| payload.get("command"))
        .and_then(Value::as_str);
    let raw_input = payload
        .get("arguments")
        .or_else(|| payload.get("input"))
        .or_else(|| payload.get("aggregatedOutput"))
        .or_else(|| payload.get("aggregated_output"))
        .or_else(|| payload.get("changes"));

    let mut patch_title: Option<String> = None;
    if let Some(raw_val) = raw_input {
        if let Some(s) = raw_val.as_str() {
            if let Some(diff) = format_codex_apply_patch(s) {
                patch_title = diff
                    .lines()
                    .find_map(|l| l.strip_prefix("+++ b/"))
                    .map(|p| format!("apply_patch: {p}"));
                return (patch_title, diff);
            }
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                if let Some(patch_s) = parsed
                    .get("patch")
                    .or_else(|| parsed.get("input"))
                    .and_then(Value::as_str)
                    && let Some(diff) = format_codex_apply_patch(patch_s)
                {
                    patch_title = diff
                        .lines()
                        .find_map(|l| l.strip_prefix("+++ b/"))
                        .map(|p| format!("apply_patch: {p}"));
                    return (patch_title, diff);
                }
                if let Some(cmd) = parsed
                    .get("cmd")
                    .or_else(|| parsed.get("command"))
                    .and_then(Value::as_str)
                {
                    return (None, cmd.to_owned());
                }
                let mut scrubbed = parsed;
                redact_opaque_json_fields(&mut scrubbed);
                return (None, compact_json(&scrubbed));
            }
        }
        let mut scrubbed = raw_val.clone();
        redact_opaque_json_fields(&mut scrubbed);
        return (patch_title, compact_json(&scrubbed));
    }
    let _ = name;
    (None, String::new())
}

/// Pairs Codex `function_call` / `custom_tool_call` (`call_id`) with subsequent
/// `function_call_output` / `custom_tool_call_output` (`call_id`) across normalized records.
pub(crate) fn merge_codex_call_outputs(
    call_id_to_item_idx: &mut HashMap<String, usize>,
    record: &Value,
    items: &mut Vec<Value>,
    normalized: Vec<Value>,
) {
    let payload = record.get("payload").unwrap_or(record);
    let payload_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let call_id = payload
        .get("call_id")
        .or_else(|| payload.get("callId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if matches!(payload_type, "function_call" | "custom_tool_call") {
        let start_idx = items.len();
        items.extend(normalized);
        if let Some(cid) = call_id
            && items.len() > start_idx
        {
            call_id_to_item_idx.insert(cid.to_owned(), start_idx);
        }
        return;
    }

    if matches!(
        payload_type,
        "function_call_output" | "custom_tool_call_output"
    ) && let Some(cid) = call_id
        && let Some(&tool_idx) = call_id_to_item_idx.get(cid)
        && tool_idx < items.len()
    {
        let out_text = payload
            .get("output")
            .or_else(|| payload.get("content"))
            .map(extract_local_text)
            .unwrap_or_default();
        let trimmed = out_text.trim();
        if !trimmed.is_empty() {
            let prev = items[tool_idx]["content"].as_str().unwrap_or_default();
            let merged = if prev.is_empty() {
                trimmed.to_owned()
            } else {
                format!("{prev}\n\n〔结果〕\n{trimmed}")
            };
            let failed = trimmed.contains("Process exited with code ")
                && !trimmed.contains("Process exited with code 0");
            let is_bg_running = trimmed.contains("Process running with session ID ")
                && !trimmed.contains("Process exited with code ");
            let status = if failed {
                "failed"
            } else if is_bg_running {
                "running"
            } else {
                "completed"
            };
            let mut rebuilt = conversation_item(
                "assistant",
                "tool",
                items[tool_idx]["label"].as_str().unwrap_or("工具调用"),
                &merged,
                status,
            );
            if is_bg_running {
                rebuilt["background"] = Value::Bool(true);
            }
            items[tool_idx] = rebuilt;
            if trimmed.contains("Process exited with code ")
                && let Some(digits) = extract_codex_bg_session_id(
                    items[tool_idx]["content"].as_str().unwrap_or_default(),
                )
            {
                let needle = format!("session ID {digits}");
                for earlier in items[..tool_idx].iter_mut().rev() {
                    if earlier.get("background").and_then(Value::as_bool) == Some(true)
                        && earlier.get("status").and_then(Value::as_str) == Some("running")
                        && earlier
                            .get("content")
                            .and_then(Value::as_str)
                            .is_some_and(|c| c.contains(&needle))
                    {
                        earlier["status"] =
                            Value::String(if failed { "failed" } else { "completed" }.to_owned());
                        earlier["background"] = Value::Bool(false);
                    }
                }
            }
            // Also track Codex multi-agent `spawn_agent` calls as background until paired completion.
            let label_str = items[tool_idx]["label"].as_str().unwrap_or_default();
            if !failed && label_str.starts_with("spawn_agent") && !trimmed.contains("\"error\"") {
                items[tool_idx]["status"] = Value::String("running".to_owned());
                items[tool_idx]["background"] = Value::Bool(true);
            } else if label_str.starts_with("wait_agent")
                || label_str.starts_with("wait:")
                || label_str == "wait"
            {
                close_codex_spawned_agents(&mut items[..tool_idx], trimmed, failed, true);
            } else if label_str.starts_with("close_agent") {
                let close_hint = items[tool_idx]["content"]
                    .as_str()
                    .unwrap_or(trimmed)
                    .to_owned();
                close_codex_spawned_agents(&mut items[..tool_idx], &close_hint, failed, false);
            }
        }
        return;
    }

    if payload_type == "agent_message" {
        let sender = payload
            .get("author")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let is_final = normalized.iter().any(|it| {
            it.get("label")
                .and_then(Value::as_str)
                .is_some_and(|l| l.starts_with("子代理回报"))
        });
        if is_final {
            let clean_sender = clean_collab_agent_label(sender);
            close_codex_spawned_agents(items, &clean_sender, false, false);
        }
    } else if matches!(payload_type, "task_complete" | "turn_aborted") {
        close_codex_spawned_agents(items, "", payload_type == "turn_aborted", true);
    }

    items.extend(normalized);
}

/// Extracts numeric `session_id` / `session ID` from a Codex `exec_command` / `write_stdin` string.
pub(crate) fn extract_codex_bg_session_id(text: &str) -> Option<String> {
    for marker in ["session_id", "sessionId", "session ID "] {
        if let Some(pos) = text.find(marker) {
            let digits: String = text[pos + marker.len()..]
                .chars()
                .skip_while(|c| !c.is_ascii_digit())
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if !digits.is_empty() {
                return Some(digits);
            }
        }
    }
    None
}

fn close_codex_spawned_agents(
    earlier: &mut [Value],
    hint: &str,
    failed: bool,
    close_all_on_unmatched: bool,
) {
    let final_status = if failed { "failed" } else { "completed" };
    let hint_trimmed = hint.trim();
    let hint_lower = hint_trimmed.to_ascii_lowercase();
    let mut matched_any = false;
    let mut open_indices: Vec<usize> = Vec::new();
    for (idx, item) in earlier.iter_mut().enumerate().rev() {
        if item.get("background").and_then(Value::as_bool) != Some(true)
            || item.get("status").and_then(Value::as_str) != Some("running")
        {
            continue;
        }
        let is_spawn = item
            .get("label")
            .and_then(Value::as_str)
            .is_some_and(|l| l.starts_with("spawn_agent"));
        if !is_spawn {
            continue;
        }
        let content = item.get("content").and_then(Value::as_str).unwrap_or("");
        let id_match = !hint_trimmed.is_empty()
            && crate::conversation::claude::extract_claude_bg_task_id(content)
                .is_some_and(|aid| hint_trimmed.contains(&aid));
        let text_match = !hint_lower.is_empty()
            && hint_lower.len() >= 3
            && content.to_ascii_lowercase().contains(&hint_lower);
        if id_match || text_match {
            item["status"] = Value::String(final_status.to_owned());
            item["background"] = Value::Bool(false);
            matched_any = true;
        } else {
            open_indices.push(idx);
        }
    }
    if !matched_any && (close_all_on_unmatched || open_indices.len() == 1) {
        for idx in open_indices {
            earlier[idx]["status"] = Value::String(final_status.to_owned());
            earlier[idx]["background"] = Value::Bool(false);
        }
    }
}
