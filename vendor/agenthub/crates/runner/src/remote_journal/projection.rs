use super::*;

const MAX_PROJECTED_TEXT_BYTES: usize = 512 * 1024;
const MAX_PROJECTED_HISTORY_ITEM_BYTES: usize = 512 * 1024;
const MAX_PROJECTED_HISTORY_TOTAL_BYTES: usize = 3 * 1024 * 1024;
const MAX_PROJECTED_HISTORY_ITEMS: usize = 2000;
const MAX_PROJECTED_HISTORY_IMAGE_BYTES: usize = 900 * 1024;
const MAX_PROJECTED_USER_CONTENT_BYTES: usize = 65_536;
pub(crate) const MAX_PROJECTED_FRAME_BYTES: usize = 4 * 1024 * 1024;

fn bound_utf8_string(mut text: String, max_bytes: usize) -> String {
    if text.len() > max_bytes {
        crate::collectors::truncate_utf8_bytes(&mut text, max_bytes);
    }
    text
}

fn bound_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn json_escaped_byte_len(text: &str) -> usize {
    let mut len = 2usize; // surrounding quotes
    for byte in text.bytes() {
        len += match byte {
            b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
            0x00..=0x1f => 6, // \u00XX
            _ => 1,
        };
    }
    len
}

fn bound_utf8_json_escaped(mut text: String, max_escaped_bytes: usize) -> (String, bool) {
    if json_escaped_byte_len(&text) <= max_escaped_bytes {
        return (text, false);
    }
    let budget = max_escaped_bytes.saturating_sub(2);
    let mut acc = 0usize;
    let mut cut = 0usize;
    for (idx, ch) in text.char_indices() {
        let ch_json_len = if ch.is_ascii() {
            match ch as u8 {
                b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
                0x00..=0x1f => 6,
                _ => 1,
            }
        } else {
            ch.len_utf8()
        };
        if acc.saturating_add(ch_json_len) > budget {
            break;
        }
        acc += ch_json_len;
        cut = idx + ch.len_utf8();
    }
    text.truncate(cut);
    (text, true)
}

fn bound_json_strings(value: &mut Value, max_per_string: usize, remaining_bytes: &mut usize) {
    match value {
        Value::String(text) => {
            let cap = max_per_string.min(*remaining_bytes);
            if json_escaped_byte_len(text) > cap {
                let (bounded, _) = bound_utf8_json_escaped(std::mem::take(text), cap);
                *text = bounded;
            }
            *remaining_bytes = remaining_bytes.saturating_sub(json_escaped_byte_len(text));
        }
        Value::Array(items) => {
            for item in items {
                bound_json_strings(item, max_per_string, remaining_bytes);
            }
        }
        Value::Object(map) => {
            // Never truncate schema-validated image objects in place (which would corrupt
            // `media_type`/`data` and trigger Gateway `unsafe_provider_event`); drop `images` instead.
            map.remove("images");
            for (key, val) in map.iter_mut() {
                if matches!(key.as_str(), "type" | "kind" | "role" | "status" | "media_type") {
                    continue;
                }
                bound_json_strings(val, max_per_string, remaining_bytes);
            }
        }
        _ => {}
    }
}

fn enforce_projected_frame_cap(frame: &mut Value, max_bytes: usize) -> Result<()> {
    if serde_json::to_vec(frame)?.len() <= max_bytes {
        return Ok(());
    }
    let is_history =
        frame.pointer("/event/kind").and_then(Value::as_str) == Some("history/snapshot");
    // Strip oldest inline image previews first so frames shrink cleanly without
    // losing text turns or corrupting schema-validated `images` objects.
    let history_len = frame
        .pointer("/event/raw/params/items")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    for idx in 0..history_len {
        let removed = frame
            .pointer_mut("/event/raw/params/items")
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.get_mut(idx))
            .and_then(Value::as_object_mut)
            .is_some_and(|obj| obj.remove("images").is_some());
        if removed && serde_json::to_vec(frame)?.len() <= max_bytes {
            return Ok(());
        }
    }
    let removed_live = frame
        .pointer_mut("/event/raw/params/item")
        .and_then(Value::as_object_mut)
        .is_some_and(|obj| obj.remove("images").is_some());
    if removed_live && serde_json::to_vec(frame)?.len() <= max_bytes {
        return Ok(());
    }
    let mut trimmed_items = false;
    while serde_json::to_vec(frame)?.len() > max_bytes {
        let Some(items) = frame
            .pointer_mut("/event/raw/params/items")
            .and_then(Value::as_array_mut)
        else {
            break;
        };
        if items.len() <= 1 {
            break;
        }
        let drop_count = (items.len() / 4).max(1);
        items.drain(..drop_count);
        trimmed_items = true;
    }
    if trimmed_items
        && is_history
        && let Some(obj) = frame
            .pointer_mut("/event/raw/params")
            .and_then(Value::as_object_mut)
    {
        obj.insert("truncated".into(), json!(true));
    }
    let mut budget = max_bytes / 2;
    for _ in 0..8 {
        if serde_json::to_vec(frame)?.len() <= max_bytes {
            return Ok(());
        }
        if let Some(raw) = frame.pointer_mut("/event/raw") {
            let mut remaining = budget;
            bound_json_strings(raw, budget, &mut remaining);
            if is_history
                && let Some(params_obj) = raw.get_mut("params").and_then(Value::as_object_mut)
            {
                params_obj.insert("truncated".into(), json!(true));
            }
        } else {
            break;
        }
        budget /= 2;
    }
    if serde_json::to_vec(frame)?.len() > max_bytes
        && let Some(event_obj) = frame.get_mut("event").and_then(Value::as_object_mut)
    {
        if is_history {
            event_obj.insert(
                "raw".into(),
                json!({"params":{"items":[],"truncated":true}}),
            );
        } else {
            event_obj.remove("raw");
        }
    }
    Ok(())
}

pub(crate) fn projected_remote_receipt(receipt: &CommandReceipt) -> Value {
    let result = receipt.result.as_ref().and_then(|result| {
        let mut projected = serde_json::Map::new();
        if let Some(binding) = result.get("binding") {
            projected.insert("binding".into(), binding.clone());
        }
        if let Some(turn_id) = result.pointer("/turn/id").and_then(Value::as_str) {
            projected.insert("turn".into(), json!({"id":turn_id}));
        }
        for key in ["approval_id", "question_id", "response_sent", "detached", "ok", "interrupted", "already_completed", "stale_turn"] {
            if let Some(value) = result.get(key) {
                projected.insert(key.into(), value.clone());
            }
        }
        (!projected.is_empty()).then_some(Value::Object(projected))
    });
    let mut projected = json!({
        "client_cmd_id": receipt.client_cmd_id,
        "hub_session_id": receipt.hub_session_id,
        "status": receipt.status,
        "code": receipt.code,
        "result": result,
    });
    crate::privacy::sanitize_workspace_paths_in_json(&mut projected);
    projected
}

pub(crate) fn projected_remote_event(event: &crate::remote_host::HostEvent) -> Result<Value> {
    let mut projected = serde_json::to_value(event)?;
    if let Some(object) = projected.as_object_mut() {
        object.remove("raw");
        if let Some(raw) = projected_event_raw(event) {
            object.insert("raw".into(), raw);
        }
    }
    crate::privacy::sanitize_workspace_paths_in_json(&mut projected);
    let mut frame = json!({"type":"event","event":projected});
    enforce_projected_frame_cap(&mut frame, MAX_PROJECTED_FRAME_BYTES)?;
    Ok(frame)
}

/// One-line summary of a `codexErrorInfo` kind object, e.g.
/// `{"usageLimitReached":{"httpStatusCode":429}}`.
///
/// Only the small scalars that say what to do about the failure are kept, so an
/// internal detail object cannot ride along with them. Anything unrecognised is
/// forwarded as-is rather than guessed at.
pub(crate) fn codex_error_summary(detail: &Value) -> Value {
    const KEEP: [&str; 4] = ["httpStatusCode", "retryAfterSeconds", "code", "message"];
    let Some(object) = detail.as_object() else {
        return detail.clone();
    };
    let mut summary = serde_json::Map::new();
    for key in KEEP {
        if let Some(value) = object.get(key)
            && (value.is_string() || value.is_number() || value.is_boolean())
        {
            let bounded = value
                .as_str()
                .map(|text| {
                    text.chars()
                        .take(MAX_ERROR_MESSAGE_CHARS)
                        .collect::<String>()
                })
                .map(Value::String)
                .unwrap_or_else(|| value.clone());
            summary.insert(key.into(), bounded);
        }
    }
    if summary.is_empty() {
        return detail.clone();
    }
    Value::Object(summary)
}

pub(crate) fn extract_text_from_value(value: &Value) -> Option<String> {
    if let Some(s) = value.as_str() {
        return Some(s.to_string());
    }
    if let Some(arr) = value.as_array() {
        let parts: Vec<_> = arr
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .or_else(|| item["text"].as_str())
                    .or_else(|| item["output_text"].as_str())
            })
            .collect();
        return (!parts.is_empty()).then(|| parts.join("\n"));
    }
    None
}

pub(crate) fn projected_event_raw(event: &crate::remote_host::HostEvent) -> Option<Value> {
    let params = event.raw.get("params")?;
    match event.kind.as_str() {
        "history/snapshot" => params.get("items").and_then(Value::as_array).map(|items| {
            let mut text_budget = MAX_PROJECTED_HISTORY_TOTAL_BYTES
                .saturating_sub(MAX_PROJECTED_HISTORY_IMAGE_BYTES);
            let mut truncated = items.len() > MAX_PROJECTED_HISTORY_ITEMS;
            let start_idx = items.len().saturating_sub(MAX_PROJECTED_HISTORY_ITEMS);
            let window = &items[start_idx..];
            // Select newest-to-oldest so large histories always retain the latest turns and images.
            let mut kept_rev: Vec<(usize, Value)> = Vec::with_capacity(window.len());
            for (win_idx, item) in window.iter().enumerate().rev() {
                if text_budget < 64 {
                    truncated = true;
                    break;
                }
                let mut out = serde_json::Map::new();
                let mut meta_bytes = 32usize;
                for (key, max_chars) in [
                    ("role", 64usize),
                    ("kind", 64),
                    ("label", 1024),
                    ("status", 128),
                ] {
                    if let Some(value) = item.get(key).and_then(Value::as_str) {
                        let clipped = bound_chars(value, max_chars);
                        let (bounded_meta, was_cut) =
                            bound_utf8_json_escaped(clipped, max_chars.max(1024));
                        if was_cut || bounded_meta.len() < value.len() {
                            truncated = true;
                        }
                        meta_bytes = meta_bytes
                            .saturating_add(key.len() + 4 + json_escaped_byte_len(&bounded_meta));
                        out.insert(key.into(), json!(bounded_meta));
                    }
                }
                if let Some(duration) = item.get("duration_ms").and_then(Value::as_u64) {
                    out.insert("duration_ms".into(), json!(duration));
                    meta_bytes += 35;
                }
                if let Some(turn_id) = item["turn_id"]
                    .as_str()
                    .and_then(|id| uuid::Uuid::parse_str(id).ok())
                {
                    out.insert("turn_id".into(), json!(turn_id));
                    meta_bytes += 50;
                }
                if let Some(phase @ ("commentary" | "final_answer")) = item["phase"].as_str() {
                    out.insert("phase".into(), json!(phase));
                    meta_bytes += phase.len() + 12;
                }
                text_budget = text_budget.saturating_sub(meta_bytes);
                let raw_text = item
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| item.get("content").and_then(extract_text_from_value))
                    .unwrap_or_default();
                let cap = MAX_PROJECTED_HISTORY_ITEM_BYTES.min(text_budget);
                let (text, text_cut) = bound_utf8_json_escaped(raw_text, cap);
                if text_cut {
                    truncated = true;
                }
                text_budget = text_budget.saturating_sub(json_escaped_byte_len(&text));
                out.insert("text".into(), json!(text));
                if item.get("background").and_then(Value::as_bool) == Some(true) {
                    out.insert("background".into(), Value::Bool(true));
                }
                kept_rev.push((win_idx, Value::Object(out)));
            }
            kept_rev.reverse();
            let mut image_budget = MAX_PROJECTED_HISTORY_IMAGE_BYTES;
            for (win_idx, out_val) in kept_rev.iter_mut().rev() {
                if image_budget < 256 {
                    break;
                }
                let imgs = crate::conversation::images::sanitize_wire_images(
                    window[*win_idx].get("images"),
                    &mut image_budget,
                );
                if !imgs.is_empty()
                    && let Some(obj) = out_val.as_object_mut()
                {
                    obj.insert("images".into(), Value::Array(imgs));
                }
            }
            let normalized: Vec<Value> = kept_rev.into_iter().map(|(_, v)| v).collect();
            if truncated {
                json!({"params":{"items": normalized, "truncated": true}})
            } else {
                json!({"params":{"items": normalized}})
            }
        }),
        "turn/started" => params
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .map(|id| json!({"params":{"turn":{"id":bound_chars(id, 256)}}})),
        "thread/availableCommands/updated" => params
            .get("commands")
            .map(|commands| json!({"params": {"commands": commands}})),
        "turn/completed" => params
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .map(|id| {
                let mut turn = serde_json::Map::new();
                turn.insert("id".into(), json!(bound_chars(id, 256)));
                if let Some(duration) = params.pointer("/turn/durationMs").and_then(Value::as_u64) {
                    turn.insert("durationMs".into(), json!(duration));
                }
                if let Some(status) = params
                    .pointer("/turn/status")
                    .and_then(Value::as_str)
                    .or_else(|| params.pointer("/turn/status/type").and_then(Value::as_str))
                {
                    turn.insert("status".into(), json!(bound_chars(status, 256)));
                }
                let error_msg = params.pointer("/turn/error").and_then(|v| {
                    v.as_str()
                        .or_else(|| v.get("message").and_then(Value::as_str))
                });
                if let Some(message) = error_msg {
                    let scrubbed = crate::privacy::redact_paths_inside_text(message);
                    let bounded = scrubbed
                        .chars()
                        .take(MAX_ERROR_MESSAGE_CHARS)
                        .collect::<String>();
                    if !bounded.trim().is_empty() {
                        turn.insert("error".into(), json!(bounded));
                    }
                }
                json!({"params":{"turn": Value::Object(turn)}})
            }),
        // How full the context window is. Clients get one canonical pair so a
        // Codex camelCase report and a normalised Claude/ACP report read the
        // same; the capacity stays optional because a provider may state
        // consumption without stating the window.
        "turn/plan/updated" => {
            let plan = params.get("plan").and_then(Value::as_array)?;
            let mut projected = Vec::with_capacity(plan.len().min(64));
            for entry in plan.iter().take(64) {
                let Some(step) = entry
                    .get("step")
                    .or_else(|| entry.get("title"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let status = entry
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("pending");
                projected.push(json!({
                    "step": bound_chars(step, 512),
                    "status": bound_chars(status, 32),
                }));
            }
            (!projected.is_empty()).then(|| json!({"params":{"plan": projected}}))
        }
        "thread/tokenUsage/updated" => {
            let usage = params.get("tokenUsage")?;
            let positive =
                |value: Option<&Value>| value.and_then(Value::as_u64).filter(|number| *number > 0);
            let last = usage.get("last").or_else(|| usage.get("last_token_usage"));
            let used = positive(usage.get("used"))
                .or_else(|| last.and_then(|last| positive(last.get("inputTokens"))))
                .or_else(|| last.and_then(|last| positive(last.get("input_tokens"))))
                .or_else(|| positive(usage.get("inputTokens")))
                .or_else(|| positive(usage.get("input_tokens")))?;
            let window = positive(usage.get("window"))
                .or_else(|| positive(usage.get("modelContextWindow")))
                .or_else(|| positive(usage.get("model_context_window")))
                .or_else(|| positive(usage.get("context_window_tokens")))
                .or_else(|| positive(params.get("model_context_window")));
            let mut projected = json!({"params":{"tokenUsage":{"used":used}}});
            if let Some(window) = window {
                projected["params"]["tokenUsage"]["window"] = json!(window);
            }
            Some(projected)
        }
        "item/agentMessage/delta"
        | "item/reasoning/delta"
        | "item/reasoning/textDelta"
        | "item/reasoning/summaryTextDelta"
        | "item/commandExecution/outputDelta"
        | "item/fileChange/outputDelta" => {
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .map(|s| bound_chars(s, 256))
                .filter(|s| !s.is_empty())?;
            let delta = bound_utf8_string(
                params.get("delta").and_then(Value::as_str)?.to_string(),
                MAX_PROJECTED_TEXT_BYTES,
            );
            let mut projected_params = json!({"itemId": item_id, "delta": delta});
            if let Some(turn_id) = params
                .get("turnId")
                .and_then(Value::as_str)
                .map(|s| bound_chars(s, 256))
                .filter(|s| !s.is_empty())
            {
                projected_params["turnId"] = json!(turn_id);
            }
            Some(json!({"params": projected_params}))
        }
        // A turn that died must say why. Without this the remote console shows
        // "执行出错" with no cause, and the only way to learn the real reason is
        // to walk back to the machine. Only the already allowlisted, bounded
        // fields are projected; the message is then scrubbed token by token so
        // an absolute path inside the prose does not take the whole explanation
        // down with it.
        "error" => {
            let error = params.get("error")?;
            let mut projected_error = serde_json::Map::new();
            if let Some(message) = error.get("message").and_then(Value::as_str) {
                let scrubbed = crate::privacy::redact_paths_inside_text(message);
                let bounded = scrubbed
                    .chars()
                    .take(MAX_ERROR_MESSAGE_CHARS)
                    .collect::<String>();
                projected_error.insert("message".into(), json!(bounded));
            }
            // `codexErrorInfo` is an object keyed by kind (`{"usageLimitReached":{...}}`),
            // not a string, so it is projected as its kind plus whatever the kind
            // object can say in one line. An unknown shape keeps its own shape
            // rather than being guessed at.
            if let Some(info) = error.get("codexErrorInfo") {
                match info {
                    Value::Object(kinds) => {
                        let mut projected_info = serde_json::Map::new();
                        for (kind, detail) in kinds {
                            projected_info.insert(kind.clone(), json!(codex_error_summary(detail)));
                        }
                        if !projected_info.is_empty() {
                            projected_error
                                .insert("codexErrorInfo".into(), Value::Object(projected_info));
                        }
                    }
                    Value::String(text) => {
                        projected_error.insert("codexErrorInfo".into(), json!(text));
                    }
                    _ => {}
                }
            }
            if let Some(value) = error.get("type").and_then(Value::as_str) {
                projected_error.insert("type".into(), json!(bound_chars(value, 256)));
            }
            // An error object with nothing a human can act on is not a cause;
            // dropping it keeps the console from rendering an empty banner.
            if projected_error.is_empty() {
                return None;
            }
            let mut projected_params = serde_json::Map::new();
            projected_params.insert("error".into(), Value::Object(projected_error));
            if let Some(turn_id) = params.get("turnId").and_then(Value::as_str) {
                projected_params.insert("turnId".into(), json!(bound_chars(turn_id, 256)));
            }
            // `willRetry: true` means the provider is still working on it, so the
            // console must not present this as the turn's final outcome.
            if let Some(will_retry) = params.get("willRetry").and_then(Value::as_bool) {
                projected_params.insert("willRetry".into(), json!(will_retry));
            }
            Some(json!({"params": Value::Object(projected_params)}))
        }

        // A tool that has started but has no result yet. Without this the
        // remote console cannot show a live "执行中" row; it only learns about
        // the operation once it finishes. Only the fields a client renders
        // are projected, and no provider payload is copied wholesale.
        "item/started" => {
            let item = params.get("item")?;
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(|s| bound_chars(s, 256))
                .filter(|s| !s.is_empty())?;
            let item_type = item.get("type").and_then(Value::as_str)?;
            if !matches!(
                item_type,
                "commandExecution"
                    | "fileChange"
                    | "reasoning"
                    | "thinking"
                    | "toolCall"
                    | "mcpToolCall"
            ) {
                return None;
            }
            let mut started = json!({"id": id, "type": item_type});
            for (key, max_chars) in [
                ("command", 4096usize),
                ("commandLine", 4096),
                ("toolName", 256),
                ("tool", 256),
                ("server", 256),
                ("name", 256),
                ("path", 1024),
                ("description", 512),
                ("status", 256),
                ("text", 65536),
            ] {
                if let Some(value) = item.get(key).and_then(Value::as_str) {
                    started[key] = json!(bound_chars(value, max_chars));
                }
            }
            if started.get("command").is_none()
                && let Some(parts) = item.get("command").and_then(Value::as_array)
            {
                let joined = parts
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ");
                if !joined.is_empty() {
                    started["command"] = json!(bound_chars(&joined, 4096));
                }
            }
            if let Some(bg) = item.get("background").and_then(Value::as_bool) {
                started["background"] = json!(bg);
            }
            if let Some(text) = item
                .get("output")
                .or_else(|| item.get("aggregatedOutput"))
                .and_then(extract_text_from_value)
                .filter(|s| !s.is_empty())
            {
                started["output"] = json!(bound_utf8_string(text, 4096));
            }
            if matches!(item_type, "toolCall" | "mcpToolCall")
                && let Some(value) = item.get("input").and_then(Value::as_str)
            {
                started["input"] = json!(bound_chars(value, 4096));
            }
            Some(json!({"params":{"item": started}}))
        }
        "item/completed" => {
            let item = params.get("item")?;
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(|s| bound_chars(s, 256))?;
            match item.get("type").and_then(Value::as_str)? {
                "userMessage" => {
                    let mut user_item = json!({"id": id, "type": "userMessage"});
                    if let Some(content) = item.get("content") {
                        let mut bounded_content = content.clone();
                        let mut remaining = MAX_PROJECTED_USER_CONTENT_BYTES.saturating_sub(4096);
                        bound_json_strings(&mut bounded_content, 32 * 1024, &mut remaining);
                        if serde_json::to_string(&bounded_content)
                            .is_ok_and(|s| s.len() <= MAX_PROJECTED_USER_CONTENT_BYTES)
                        {
                            user_item["content"] = bounded_content;
                        }
                    }
                    let text = item
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| item.get("content").and_then(extract_text_from_value));
                    if let Some(text) = text {
                        user_item["text"] =
                            json!(bound_utf8_string(text, MAX_PROJECTED_TEXT_BYTES));
                    }
                    let mut img_budget = crate::conversation::images::LIVE_IMAGE_BUDGET;
                    let imgs = crate::conversation::images::sanitize_wire_images(
                        item.get("images"),
                        &mut img_budget,
                    );
                    if !imgs.is_empty() {
                        user_item["images"] = Value::Array(imgs);
                    }
                    let mut out_params = serde_json::Map::new();
                    if let Some(tid) = params
                        .get("turnId")
                        .or_else(|| params.get("turn_id"))
                        .and_then(Value::as_str)
                    {
                        out_params.insert("turnId".into(), json!(bound_chars(tid, 256)));
                    }
                    out_params.insert("item".into(), user_item);
                    Some(json!({"params": Value::Object(out_params)}))
                }
                "agentMessage" => {
                    let raw_text = item
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| item.get("content").and_then(extract_text_from_value))
                        .unwrap_or_default();
                    let cleaned_text = if let Some((_, _, body)) =
                        crate::conversation::codex::parse_codex_collab_envelope(&raw_text)
                    {
                        if body.trim().is_empty()
                            || crate::conversation::codex::is_opaque_encrypted_or_secret_payload(
                                &body,
                            )
                        {
                            return None;
                        }
                        body
                    } else if crate::conversation::codex::is_opaque_encrypted_or_secret_payload(
                        &raw_text,
                    ) {
                        return None;
                    } else {
                        raw_text
                    };
                    let text = bound_utf8_string(cleaned_text, MAX_PROJECTED_TEXT_BYTES);
                    let mut answer = json!({"item":{
                        "id": id,
                        "type": "agentMessage",
                        "text": text
                    }});
                    if let Some(phase @ ("commentary" | "final_answer")) = item["phase"].as_str() {
                        answer["item"]["phase"] = json!(phase);
                    }
                    if let Some(turn_id) = params.get("turnId").and_then(Value::as_str) {
                        answer["turnId"] = json!(bound_chars(turn_id, 256));
                    }
                    Some(json!({"params": answer}))
                }
                "commandExecution" => {
                    let mut cmd_item = json!({"id": id, "type": "commandExecution"});
                    if let Some(cmd) = item.get("command") {
                        let cmd_text = cmd.as_str().map(str::to_string).or_else(|| {
                            cmd.as_array().map(|parts| {
                                parts
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                        });
                        if let Some(text) = cmd_text.filter(|s| !s.is_empty()) {
                            cmd_item["command"] = json!(bound_chars(&text, 65_536));
                        }
                    }
                    if let Some(output) =
                        item.get("output").or_else(|| item.get("aggregatedOutput"))
                    {
                        if let Some(text) = extract_text_from_value(output) {
                            cmd_item["output"] =
                                json!(bound_utf8_string(text, MAX_PROJECTED_TEXT_BYTES));
                        }
                    }
                    if let Some(status) = item.get("status").and_then(Value::as_str) {
                        cmd_item["status"] = json!(bound_chars(status, 256));
                    }
                    if let Some(tool_name) = item
                        .get("toolName")
                        .or_else(|| item.get("tool_name"))
                        .and_then(Value::as_str)
                    {
                        cmd_item["toolName"] = json!(bound_chars(tool_name, 256));
                    }
                    if let Some(desc) = item.get("description").and_then(Value::as_str) {
                        cmd_item["description"] = json!(bound_chars(desc, 512));
                    }
                    if let Some(bg) = item.get("background").and_then(Value::as_bool) {
                        cmd_item["background"] = json!(bg);
                    }
                    if let Some(exit_code) = item.get("exitCode").and_then(Value::as_i64) {
                        cmd_item["exitCode"] = json!(exit_code);
                    }
                    Some(json!({"params":{"item": cmd_item}}))
                }
                item_type @ ("thinking" | "reasoning") => {
                    let text = bound_utf8_string(
                        item.get("text")
                            .or_else(|| item.get("thought"))
                            .or_else(|| item.get("thinking"))
                            .or_else(|| item.get("summary"))
                            .and_then(extract_text_from_value)
                            .unwrap_or_default(),
                        MAX_PROJECTED_TEXT_BYTES,
                    );
                    Some(json!({"params":{"item": {
                        "id": id,
                        "type": item_type,
                        "text": text
                    }}}))
                }
                "fileChange" => {
                    let mut file_item = json!({"id": id, "type": "fileChange"});
                    for (key, max_chars) in [("path", 1024usize), ("name", 256), ("description", 512), ("status", 256)] {
                        if let Some(value) = item.get(key).and_then(Value::as_str) {
                            file_item[key] = json!(bound_chars(value, max_chars));
                        }
                    }
                    if let Some(bg) = item.get("background").and_then(Value::as_bool) {
                        file_item["background"] = json!(bg);
                    }
                    for key in ["diff", "patch", "output"] {
                        if let Some(text) = item.get(key).and_then(extract_text_from_value) {
                            file_item[key] =
                                json!(bound_utf8_string(text, MAX_PROJECTED_TEXT_BYTES));
                        }
                    }
                    Some(json!({"params":{"item": file_item}}))
                }
                item_type @ ("toolCall" | "mcpToolCall") => {
                    let mut tool_item = json!({"id": id, "type": item_type});
                    for (key, max_chars) in [("name", 256usize), ("tool", 256), ("server", 256), ("description", 512), ("status", 256), ("input", 65_536)] {
                        if let Some(value) = item.get(key).and_then(Value::as_str) {
                            tool_item[key] = json!(bound_chars(value, max_chars));
                        }
                    }
                    if let Some(bg) = item.get("background").and_then(Value::as_bool) {
                        tool_item["background"] = json!(bg);
                    }
                    if let Some(text) = item
                        .get("output")
                        .or_else(|| item.get("aggregatedOutput"))
                        .and_then(extract_text_from_value)
                    {
                        tool_item["output"] =
                            json!(bound_utf8_string(text, MAX_PROJECTED_TEXT_BYTES));
                    }
                    Some(json!({"params":{"item": tool_item}}))
                }
                _ => None,
            }
        }
        _ => None,
    }
}
