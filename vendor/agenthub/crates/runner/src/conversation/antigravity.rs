use std::collections::{HashMap, VecDeque};

use super::parser::{clean_message_text, compact_json, conversation_item, tool_call_label};
use super::*;

pub(crate) fn antigravity_planner_text(step: &Value) -> (Option<&str>, Option<&str>) {
    let planner = step.get("plannerResponse").unwrap_or(step);
    let thinking = [planner.get("thinking"), step.get("thinking")];
    let reply = [
        planner.get("response"),
        planner.get("modifiedResponse"),
        planner.get("content"),
        step.get("content"),
    ];
    fn first_text<const SIZE: usize>(values: [Option<&Value>; SIZE]) -> Option<&str> {
        values
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find(|text| !text.trim().is_empty())
    }
    (first_text(thinking), first_text(reply))
}

pub(crate) fn last_antigravity_disk_step(path: &Path) -> Option<u64> {
    let (records, _) = super::loader::read_transcript_windows(path, 256 * 1024);
    records
        .iter()
        .filter_map(|record| record.get("step_index")?.as_u64())
        .max()
}

pub(crate) fn has_running_background_task_in_transcript(path: &Path) -> bool {
    let (records, _) = super::loader::read_transcript_windows(path, 256 * 1024);
    if !is_antigravity_record_sequence(&records) {
        return false;
    }
    normalize_antigravity_records(&records).iter().any(|item| {
        item.get("kind").and_then(Value::as_str) == Some("tool")
            && item.get("status").and_then(Value::as_str) == Some("running")
            && item.get("background").and_then(Value::as_bool) == Some(true)
    })
}

fn decode_string_arg(val: Option<&Value>) -> Option<String> {
    let s = val?.as_str()?;
    let trimmed = s.trim();
    if trimmed.starts_with('"')
        && trimmed.ends_with('"')
        && let Ok(unquoted) = serde_json::from_str::<String>(trimmed)
    {
        return Some(unquoted);
    }
    Some(s.to_owned())
}

/// Cleans Antigravity user prompt wrappers (`<USER_REQUEST>`, `<ADDITIONAL_METADATA>`,
/// `<SYSTEM_MESSAGE>`, `<USER_SETTINGS_CHANGE>`).
pub(crate) fn clean_antigravity_user_text(raw: &str) -> String {
    let mut text = raw.to_owned();
    if let Some(start) = text.find("<USER_REQUEST>") {
        let after = start + "<USER_REQUEST>".len();
        if let Some(end_rel) = text[after..].find("</USER_REQUEST>") {
            text = text[after..after + end_rel].to_owned();
        }
    }
    for (open, close) in [
        ("<ADDITIONAL_METADATA>", "</ADDITIONAL_METADATA>"),
        ("<SYSTEM_MESSAGE>", "</SYSTEM_MESSAGE>"),
        ("<USER_SETTINGS_CHANGE>", "</USER_SETTINGS_CHANGE>"),
        ("<CONTEXT_SUMMARY>", "</CONTEXT_SUMMARY>"),
    ] {
        while let Some(start) = text.find(open) {
            if let Some(end) = text[start..].find(close) {
                text.replace_range(start..start + end + close.len(), "");
            } else {
                text.truncate(start);
                break;
            }
        }
    }
    clean_message_text(&text)
}

/// Strips Antigravity `Created At:` / `Completed At:` headers and trailing `<SYSTEM_MESSAGE>`
/// blocks from `GENERIC` tool outputs, returning `(clean_output, failed)`.
pub fn clean_antigravity_tool_output(raw: &str) -> (String, bool) {
    let mut body = raw.to_owned();
    while let Some(start) = body.find("<SYSTEM_MESSAGE>") {
        if let Some(end) = body[start..].find("</SYSTEM_MESSAGE>") {
            body.replace_range(start..start + end + "</SYSTEM_MESSAGE>".len(), "");
        } else {
            body.truncate(start);
            break;
        }
    }
    if let Some(pos) = body.find("\nThe following is a <SYSTEM_MESSAGE>") {
        body.truncate(pos);
    }

    let mut failed = false;
    let mut kept_lines = Vec::new();
    for (idx, line) in body.lines().enumerate() {
        let trimmed = line.trim();
        if idx < 4 && (trimmed.starts_with("Created At:") || trimmed.starts_with("Completed At:")) {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Command exited with code ") {
            let code_str = rest.trim_end_matches('.');
            if let Ok(code) = code_str.parse::<i32>()
                && code != 0
            {
                failed = true;
            }
        } else if trimmed.starts_with("Command failed to run:") || trimmed.starts_with("Error:") {
            failed = true;
        }
        kept_lines.push(line);
    }
    let cleaned = kept_lines.join("\n").trim().to_owned();
    (cleaned, failed)
}

/// Formats Antigravity tool call arguments, synthesizing standard unified diffs (`---`/`+++`/`@@`)
/// for `edit_file` and `write_file` so Web and Android diff viewers highlight additions and removals.
pub fn format_antigravity_tool_details(name: &str, args: Option<&Value>) -> String {
    let Some(args) = args else {
        return String::new();
    };
    match name {
        "edit_file" => {
            let path = decode_string_arg(args.get("Path").or_else(|| args.get("TargetFile")))
                .unwrap_or_else(|| "file".to_owned());
            let target = decode_string_arg(args.get("Target"));
            let replacement = decode_string_arg(args.get("Replacement"));
            if target.is_some() || replacement.is_some() {
                let old_s = target.unwrap_or_default();
                let new_s = replacement.unwrap_or_default();
                let old_lines: Vec<&str> = old_s.lines().collect();
                let new_lines: Vec<&str> = new_s.lines().collect();
                let mut diff = format!(
                    "--- a/{path}\n+++ b/{path}\n@@ -1,{} +1,{} @@\n",
                    old_lines.len().max(1),
                    new_lines.len().max(1)
                );
                for l in old_lines.into_iter().take(80) {
                    diff.push('-');
                    diff.push_str(l);
                    diff.push('\n');
                }
                for l in new_lines.into_iter().take(80) {
                    diff.push('+');
                    diff.push_str(l);
                    diff.push('\n');
                }
                return diff.trim_end().to_owned();
            }
        }
        "write_file" => {
            let path = decode_string_arg(args.get("Path").or_else(|| args.get("TargetFile")))
                .unwrap_or_else(|| "file".to_owned());
            if let Some(content) = decode_string_arg(args.get("Content")) {
                let lines: Vec<&str> = content.lines().collect();
                let shown = lines.len().min(80);
                let mut diff = format!("--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{shown} @@\n");
                for l in lines.into_iter().take(80) {
                    diff.push('+');
                    diff.push_str(l);
                    diff.push('\n');
                }
                return diff.trim_end().to_owned();
            }
        }
        "run_command" => {
            if let Some(cmd) =
                decode_string_arg(args.get("CommandLine").or_else(|| args.get("command")))
            {
                return cmd;
            }
        }
        _ => {}
    }
    compact_json(args)
}

/// Returns true when the JSON record sequence originates from an Antigravity `transcript*.jsonl`.
pub(crate) fn is_antigravity_record_sequence(records: &[Value]) -> bool {
    records.iter().take(12).any(|v| {
        matches!(
            v.get("type").and_then(Value::as_str),
            Some("USER_INPUT" | "PLANNER_RESPONSE" | "SYSTEM_MESSAGE" | "CHECKPOINT")
        )
    })
}

fn extract_background_task_id(text: &str) -> Option<String> {
    if let Some(pos) = text.find("with task id:") {
        let rest = text[pos + "with task id:".len()..].trim_start();
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')'))
            .unwrap_or(rest.len());
        let tid = rest[..end].trim();
        if !tid.is_empty() {
            return Some(tid.to_owned());
        }
    }
    if let Some(pos) = text.find("Task id \"") {
        let rest = &text[pos + "Task id \"".len()..];
        if let Some(end) = rest.find('"') {
            let tid = rest[..end].trim();
            if !tid.is_empty() {
                return Some(tid.to_owned());
            }
        }
    }
    None
}

/// Stateful normalizer for an Antigravity conversation's step list, pairing each
/// `PLANNER_RESPONSE` tool call with its subsequent `GENERIC` tool execution output
/// and preserving live background-task status until its completion `SYSTEM_MESSAGE`.
pub(crate) fn normalize_antigravity_records(records: &[Value]) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let mut pending_tools: VecDeque<usize> = VecDeque::new();
    let mut running_bg_tasks: HashMap<String, usize> = HashMap::new();

    for value in records {
        let Some(event_type) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        let source = value
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or_default();

        match event_type {
            "SYSTEM_MESSAGE" => {
                let raw = value
                    .get("content")
                    .or_else(|| value.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let finished = raw.contains("finished with result:");
                let canceled = raw.contains("was canceled");
                if (finished || canceled)
                    && let Some(tid) = extract_background_task_id(raw)
                {
                    let short = tid.rsplit('/').next().unwrap_or(&tid).to_owned();
                    let matched_idx = running_bg_tasks
                        .remove(&tid)
                        .or_else(|| running_bg_tasks.remove(&short));
                    running_bg_tasks.remove(&short);
                    if let Some(idx) = matched_idx
                        && idx < items.len()
                    {
                        let failed = canceled
                            || (raw.contains("Command exited with code ")
                                && !raw.contains("Command exited with code 0"));
                        items[idx]["status"] =
                            Value::String(if failed { "failed" } else { "completed" }.to_owned());
                        items[idx]["background"] = Value::Bool(false);
                    }
                }
            }
            "CHECKPOINT" => {
                pending_tools.clear();
                items.push(conversation_item(
                    "system",
                    "status",
                    "上下文检查点",
                    "已创建会话上下文检查点",
                    "completed",
                ));
            }
            "USER_INPUT" => {
                pending_tools.clear();
                let raw = value
                    .get("content")
                    .or_else(|| value.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let images = super::images::extract_antigravity_user_images(raw, value);
                let clean = clean_antigravity_user_text(raw);
                if !clean.is_empty() || !images.is_empty() {
                    let mut item = conversation_item("user", "message", "", &clean, "completed");
                    if !images.is_empty() {
                        item["images"] = Value::Array(images);
                    }
                    items.push(item);
                }
            }
            "PLANNER_RESPONSE" => {
                pending_tools.clear();
                if let Some(thinking) = value.get("thinking").and_then(Value::as_str) {
                    let clean = clean_message_text(thinking);
                    if !clean.is_empty() {
                        items.push(conversation_item(
                            "assistant",
                            "thinking",
                            "思考过程",
                            &clean,
                            "completed",
                        ));
                    }
                }
                if let Some(content) = value
                    .get("content")
                    .or_else(|| value.get("response"))
                    .and_then(Value::as_str)
                {
                    let clean = clean_message_text(content);
                    if !clean.is_empty() {
                        items.push(conversation_item(
                            "assistant",
                            "message",
                            "",
                            &clean,
                            "completed",
                        ));
                    }
                }
                if let Some(calls) = value.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let function = call.get("function").unwrap_or(call);
                        let name = call
                            .get("name")
                            .or_else(|| call.get("tool_name"))
                            .or_else(|| function.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("工具调用");
                        let is_non_empty_arg = |v: &Value| match v {
                            Value::Null => false,
                            Value::String(s) => !s.trim().is_empty(),
                            Value::Object(m) => !m.is_empty(),
                            _ => true,
                        };
                        let raw_args = [
                            call.get("args"),
                            call.get("parameters"),
                            call.get("input"),
                            call.get("argumentsJson"),
                            function.get("arguments"),
                        ]
                        .into_iter()
                        .flatten()
                        .find(|v| is_non_empty_arg(v));
                        let parsed_args = raw_args
                            .and_then(Value::as_str)
                            .and_then(|s| serde_json::from_str::<Value>(s).ok());
                        let args = parsed_args.as_ref().or(raw_args);
                        let label = tool_call_label(name, args);
                        let details = format_antigravity_tool_details(name, args);
                        let idx = items.len();
                        items.push(conversation_item(
                            "assistant",
                            "tool",
                            &label,
                            &details,
                            "completed",
                        ));
                        pending_tools.push_back(idx);
                    }
                }
            }
            "GENERIC" => {
                if source != "MODEL" {
                    continue;
                }
                let raw = value
                    .get("content")
                    .or_else(|| value.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let trimmed_raw = raw.trim_start();
                let (clean_out, failed) = clean_antigravity_tool_output(raw);
                let clean_trimmed = clean_out.trim_start();
                let starts_bg_marker = trimmed_raw
                    .starts_with("Tool is running as a background task")
                    || clean_trimmed.starts_with("Tool is running as a background task");
                let looks_like_tool_output =
                    trimmed_raw.starts_with("Created At:") || starts_bg_marker;
                let raw_status = value
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                // Only genuine async background tasks carry the Antigravity marker at the start
                // of the output (optionally after `Created At:`/`Completed At:` headers); normal
                // foreground tools (e.g. `read_file`) must never be tagged `background: true`.
                let is_bg_running = !failed && starts_bg_marker;
                let status_val = if failed || raw_status.eq_ignore_ascii_case("ERROR") {
                    "failed"
                } else if is_bg_running
                    || (raw_status.eq_ignore_ascii_case("RUNNING") && clean_out.is_empty())
                {
                    "running"
                } else {
                    "completed"
                };
                if let Some(tool_idx) = pending_tools.pop_front() {
                    if !clean_out.is_empty() {
                        let prev = items[tool_idx]["content"].as_str().unwrap_or_default();
                        let merged = if prev.is_empty() {
                            clean_out
                        } else {
                            format!("{prev}\n\n〔结果〕\n{clean_out}")
                        };
                        let mut rebuilt = conversation_item(
                            "assistant",
                            "tool",
                            items[tool_idx]["label"].as_str().unwrap_or("工具调用"),
                            &merged,
                            status_val,
                        );
                        if is_bg_running {
                            rebuilt["background"] = Value::Bool(true);
                        }
                        items[tool_idx] = rebuilt;
                    } else if status_val != "completed" {
                        items[tool_idx]["status"] = Value::String(status_val.to_owned());
                        if is_bg_running {
                            items[tool_idx]["background"] = Value::Bool(true);
                        }
                    }
                    if is_bg_running && let Some(tid) = extract_background_task_id(raw) {
                        let short = tid.rsplit('/').next().unwrap_or(&tid).to_owned();
                        running_bg_tasks.insert(tid, tool_idx);
                        running_bg_tasks.insert(short, tool_idx);
                    }
                } else if looks_like_tool_output {
                    if !clean_out.is_empty() {
                        items.push(conversation_item(
                            "system",
                            "tool",
                            "工具结果",
                            &clean_out,
                            status_val,
                        ));
                    }
                } else {
                    let clean_msg = clean_message_text(&clean_out);
                    if !clean_msg.is_empty() {
                        items.push(conversation_item(
                            "assistant",
                            "message",
                            "",
                            &clean_msg,
                            status_val,
                        ));
                    }
                }
            }
            _ => {}
        }
    }
    items
}

/// Single-step fallback normalizer for Antigravity records.
pub(crate) fn normalize_antigravity_step(value: &Value) -> Option<Vec<Value>> {
    let event_type = value.get("type").and_then(Value::as_str)?;
    if !matches!(
        event_type,
        "SYSTEM_MESSAGE" | "CHECKPOINT" | "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC"
    ) {
        return None;
    }
    Some(normalize_antigravity_records(std::slice::from_ref(value)))
}
