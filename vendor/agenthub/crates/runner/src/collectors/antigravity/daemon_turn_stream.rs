use std::{
    borrow::Cow,
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

use serde_json::{Value, json};

use super::daemon_turn::{
    MAX_DAEMON_TOOL_PAYLOAD_BYTES, is_daemon_tool_result_step, is_terminal_step_status, push_event,
    set_tool_item_input,
};
use crate::conversation::antigravity::{
    clean_antigravity_tool_output, format_antigravity_tool_details,
};

pub(crate) struct PendingDaemonTool {
    pub id: String,
    pub item_type: String,
    pub name: String,
    pub input: Option<String>,
    pub description: Option<String>,
    pub path: Option<String>,
    pub is_daemon: bool,
}

fn extract_arg_bool(args: Option<&Value>, keys: &[&str]) -> bool {
    let Some(args) = args else {
        return false;
    };
    let parsed_obj = args
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let obj = parsed_obj.as_ref().unwrap_or(args);
    keys.iter()
        .any(|k| obj.get(*k).and_then(Value::as_bool) == Some(true))
}

fn extract_arg_str(args: Option<&Value>, keys: &[&str]) -> Option<String> {
    let args = args?;
    let parsed_obj = args
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let obj = parsed_obj.as_ref().unwrap_or(args);
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_str) {
            let trimmed = val.trim().trim_matches('"');
            if !trimmed.is_empty() {
                let mut clean = crate::privacy::redact_paths_inside_text(trimmed);
                crate::collectors::truncate_utf8_bytes(&mut clean, 240);
                return Some(clean);
            }
        }
    }
    None
}

fn extract_arg_basename(args: Option<&Value>, keys: &[&str]) -> Option<String> {
    let args = args?;
    let parsed_obj = args
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let obj = parsed_obj.as_ref().unwrap_or(args);
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_str) {
            let trimmed = val.trim().trim_matches('"').trim_end_matches(['/', '\\']);
            if !trimmed.is_empty() {
                let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
                if !base.is_empty() && base != "[local_path_redacted]" {
                    let mut clean = base.to_owned();
                    crate::collectors::truncate_utf8_bytes(&mut clean, 180);
                    return Some(clean);
                }
            }
        }
    }
    None
}

fn resolve_tool_call_args(tc: &Value) -> Option<Cow<'_, Value>> {
    let is_non_empty = |v: &Value| match v {
        Value::Null => false,
        Value::String(s) => !s.trim().is_empty(),
        Value::Object(m) => !m.is_empty(),
        _ => true,
    };
    let raw = [
        tc.get("args"),
        tc.get("parameters"),
        tc.get("arguments"),
        tc.get("argumentsJson"),
        tc.pointer("/function/arguments"),
    ]
    .into_iter()
    .flatten()
    .find(|v| is_non_empty(v))?;
    if let Some(s) = raw.as_str()
        && let Ok(parsed) = serde_json::from_str::<Value>(s)
    {
        return Some(Cow::Owned(parsed));
    }
    Some(Cow::Borrowed(raw))
}

/// Tracks incremental byte cursors for in-progress Antigravity daemon steps so
/// `PLANNER_RESPONSE` thoughts, tool starts, and assistant replies stream live
/// on every poll tick rather than waiting for step completion.
#[derive(Default)]
pub(crate) struct StepStreamState {
    pub pending_tool_ids: VecDeque<PendingDaemonTool>,
    pub emitted_waiting: HashMap<u64, String>,
    thinking_sent: HashMap<u64, usize>,
    reply_sent: HashMap<u64, usize>,
    tools_started: HashSet<(u64, usize)>,
    completed_steps: HashSet<u64>,
    background_tools: HashMap<u64, PendingDaemonTool>,
}

impl StepStreamState {
    pub(crate) fn completed_count(&self) -> usize {
        self.completed_steps.len()
    }

    pub(crate) fn has_active_non_daemon_background_tools(&self) -> bool {
        self.background_tools.values().any(|tool| !tool.is_daemon)
    }
}

pub(crate) fn extract_plan_entries_from_args(
    tool_name: &str,
    args: Option<&Value>,
) -> Option<Vec<Value>> {
    let raw_args = args?;
    let parsed_obj = raw_args
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let args = parsed_obj.as_ref().unwrap_or(raw_args);
    let key = match tool_name.to_ascii_lowercase().as_str() {
        "update_steps" => "steps",
        "todowrite" | "todo_write" => "todos",
        "update_plan" => "plan",
        _ => return None,
    };
    let raw_list = args.get(key)?;
    let parsed_arr: Vec<Value> = if let Some(arr) = raw_list.as_array() {
        arr.clone()
    } else {
        let s = raw_list.as_str()?;
        serde_json::from_str::<Vec<Value>>(s).ok()?
    };
    let mut plan = Vec::new();
    for entry in parsed_arr {
        let title = entry
            .get("title")
            .or_else(|| entry.get("step"))
            .or_else(|| entry.get("content"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(title) = title else { continue };
        let status = match entry
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending")
            .to_ascii_lowercase()
            .as_str()
        {
            "done" | "completed" => "completed",
            "in_progress" | "inprogress" | "running" => "in_progress",
            "failed" | "error" => "failed",
            "skipped" => "skipped",
            _ => "pending",
        };
        plan.push(json!({ "step": title, "status": status }));
    }
    (!plan.is_empty()).then_some(plan)
}

fn next_delta_slice<'a>(full: &'a str, sent_bytes: &mut usize) -> Option<&'a str> {
    if full.is_empty() {
        return None;
    }
    let mut cursor = (*sent_bytes).min(full.len());
    while cursor > 0 && !full.is_char_boundary(cursor) {
        cursor -= 1;
    }
    if full.len() <= cursor {
        *sent_bytes = full.len();
        return None;
    }
    let slice = &full[cursor..];
    *sent_bytes = full.len();
    Some(slice)
}

pub(crate) fn flush_emitted_waiting(
    session_id: &str,
    state: &mut StepStreamState,
    events_queue: &Arc<Mutex<VecDeque<Value>>>,
) {
    for (_, req_id) in state.emitted_waiting.drain() {
        push_event(
            events_queue,
            json!({
                "method": "serverRequest/resolved",
                "params": {
                    "threadId": session_id,
                    "requestId": req_id
                }
            }),
        );
    }
}

pub(crate) fn flush_pending_tool_calls(
    session_id: &str,
    turn_id: &str,
    pending_tool_ids: &mut VecDeque<PendingDaemonTool>,
    failed: bool,
    events_queue: &Arc<Mutex<VecDeque<Value>>>,
) {
    let st_str = if failed { "failed" } else { "completed" };
    while let Some(tool) = pending_tool_ids.pop_front() {
        let mut item_json = json!({
            "id": tool.id,
            "type": tool.item_type,
            "name": tool.name,
            "tool": tool.name,
            "status": st_str,
            "output": "",
            "aggregatedOutput": "",
        });
        if let Some(desc) = tool.description {
            item_json["description"] = json!(desc);
        }
        if let Some(p) = tool.path {
            item_json["path"] = json!(p);
        }
        if let Some(inp) = tool.input {
            set_tool_item_input(&mut item_json, &tool.item_type, &inp);
        }
        push_event(
            events_queue,
            json!({
                "method": "item/completed",
                "params": {
                    "threadId": session_id,
                    "turnId": turn_id,
                    "itemId": tool.id,
                    "item": item_json
                }
            }),
        );
    }
}

pub(crate) fn emit_step_events(
    session_id: &str,
    cascade_id: &str,
    turn_id: &str,
    step_idx: u64,
    step: &Value,
    state: &mut StepStreamState,
    events_queue: &Arc<Mutex<VecDeque<Value>>>,
) {
    if state.completed_steps.contains(&step_idx) {
        return;
    }
    let step_type = step.get("type").and_then(Value::as_str).unwrap_or_default();
    let status = step
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();

    // Surface waiting approvals / user questions to Remote Console & Mobile, and clear
    // them immediately when the step moves out of WAITING (e.g. answered on Desktop).
    if status.contains("WAITING") {
        if !state.emitted_waiting.contains_key(&step_idx)
            && let Some(req_id) = super::daemon_actions::emit_waiting_interaction(
                session_id,
                cascade_id,
                turn_id,
                step_idx,
                step,
                events_queue,
            )
        {
            state.emitted_waiting.insert(step_idx, req_id);
        }
    } else if let Some(req_id) = state.emitted_waiting.remove(&step_idx) {
        push_event(
            events_queue,
            json!({
                "method": "serverRequest/resolved",
                "params": {
                    "threadId": session_id,
                    "requestId": req_id
                }
            }),
        );
    }

    let terminal = is_terminal_step_status(status);

    if step_type.ends_with("PLANNER_RESPONSE") {
        let pr = step.get("plannerResponse").unwrap_or(step);
        let (raw_thinking, raw_reply) =
            crate::conversation::antigravity::antigravity_planner_text(step);

        if let Some(thinking) = raw_thinking {
            let think_id = format!("agy_think_{step_idx}");
            let sent = state.thinking_sent.entry(step_idx).or_insert(0);
            if let Some(delta) = next_delta_slice(thinking, sent) {
                push_event(
                    events_queue,
                    json!({
                        "method": "item/reasoning/delta",
                        "params": {
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": think_id,
                            "delta": delta
                        }
                    }),
                );
            }
        }

        if let Some(reply) = raw_reply {
            let msg_id = format!("agy_msg_{step_idx}");
            let sent = state.reply_sent.entry(step_idx).or_insert(0);
            if let Some(delta) = next_delta_slice(reply, sent) {
                push_event(
                    events_queue,
                    json!({
                        "method": "item/agentMessage/delta",
                        "params": {
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": msg_id,
                            "delta": delta
                        }
                    }),
                );
            }
        }

        if let Some(calls) = pr
            .get("toolCalls")
            .or_else(|| pr.get("tool_calls"))
            .or_else(|| step.get("tool_calls"))
            .and_then(Value::as_array)
        {
            for (c_idx, tc) in calls.iter().enumerate() {
                if !state.tools_started.insert((step_idx, c_idx)) {
                    continue;
                }
                let name = tc
                    .get("name")
                    .or_else(|| tc.get("toolName"))
                    .or_else(|| tc.pointer("/function/name"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                let resolved_args = resolve_tool_call_args(tc);
                let args = resolved_args.as_deref();
                let formatted = format_antigravity_tool_details(name, args);
                let tool_id = format!("agy_tool_{step_idx}_{c_idx}");
                let item_type = if matches!(name, "edit_file" | "write_file") {
                    "fileChange"
                } else if name == "run_command" {
                    "commandExecution"
                } else {
                    "toolCall"
                };
                let tool_desc = extract_arg_str(
                    args,
                    &[
                        "toolSummary",
                        "focus",
                        "Description",
                        "description",
                        "Role",
                        "query",
                        "Query",
                        "pattern",
                    ],
                );
                let tool_path = extract_arg_basename(
                    args,
                    &["Path", "TargetFile", "AbsolutePath", "file_path", "path"],
                );
                let effective_desc = tool_desc.or_else(|| {
                    matches!(
                        name,
                        "read_file"
                            | "view_file"
                            | "view_file_outline"
                            | "view_code_item"
                            | "edit_file"
                            | "write_file"
                            | "replace_file_content"
                            | "multi_replace_file_content"
                    )
                    .then(|| tool_path.clone())
                    .flatten()
                });
                let mut item_json = json!({
                    "id": tool_id,
                    "type": item_type,
                    "name": name,
                    "tool": name,
                    "status": "running",
                });
                if let Some(ref desc) = effective_desc {
                    item_json["description"] = json!(desc);
                }
                if let Some(ref p) = tool_path {
                    item_json["path"] = json!(p);
                }
                set_tool_item_input(&mut item_json, item_type, &formatted);
                push_event(
                    events_queue,
                    json!({
                        "method": "item/started",
                        "params": {
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": tool_id,
                            "item": item_json
                        }
                    }),
                );
                if let Some(plan) = extract_plan_entries_from_args(name, args) {
                    push_event(
                        events_queue,
                        json!({
                            "method": "turn/plan/updated",
                            "params": {
                                "threadId": session_id,
                                "turnId": turn_id,
                                "plan": plan
                            }
                        }),
                    );
                }
                let is_daemon = extract_arg_bool(args, &["IsDaemon", "isDaemon", "is_daemon"]);
                state.pending_tool_ids.push_back(PendingDaemonTool {
                    id: tool_id,
                    item_type: item_type.to_owned(),
                    name: name.to_owned(),
                    input: (!formatted.is_empty()).then_some(formatted),
                    description: effective_desc,
                    path: tool_path,
                    is_daemon,
                });
            }
        }

        if terminal && state.completed_steps.insert(step_idx) {
            state.thinking_sent.remove(&step_idx);
            state.reply_sent.remove(&step_idx);
            if let Some(thinking) = raw_thinking.map(str::trim).filter(|s| !s.is_empty()) {
                let think_id = format!("agy_think_{step_idx}");
                push_event(
                    events_queue,
                    json!({
                        "method": "item/completed",
                        "params": {
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": think_id,
                            "item": {
                                "id": think_id,
                                "type": "reasoning",
                                "text": thinking
                            }
                        }
                    }),
                );
            }
            if let Some(reply) = raw_reply.map(str::trim).filter(|s| !s.is_empty()) {
                let msg_id = format!("agy_msg_{step_idx}");
                push_event(
                    events_queue,
                    json!({
                        "method": "item/completed",
                        "params": {
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": msg_id,
                            "item": {
                                "id": msg_id,
                                "type": "agentMessage",
                                "text": reply,
                                "status": "completed"
                            }
                        }
                    }),
                );
            }
        }
        return;
    }

    if is_daemon_tool_result_step(step_type) {
        let raw_out = step
            .pointer("/generic/result/result")
            .or_else(|| step.pointer("/generic/content"))
            .or_else(|| step.pointer("/generic/output"))
            .or_else(|| step.pointer("/runCommand/combinedOutput/full"))
            .or_else(|| step.pointer("/runCommand/output"))
            .or_else(|| step.pointer("/runCommand/stdout"))
            .or_else(|| step.pointer("/viewFile/content"))
            .or_else(|| step.get("content"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let status_upper = status.to_ascii_uppercase();
        // Only genuine background tasks carry the explicit Antigravity marker; normal
        // foreground steps also pass through CORTEX_STEP_STATUS_RUNNING and must NOT
        // be tagged `background: true` (which creates duplicate status rows & leaks).
        let is_bg_running =
            !terminal && raw_out.contains("Tool is running as a background task");

        if is_bg_running {
            if !state.background_tools.contains_key(&step_idx)
                && let Some(tool) = state.pending_tool_ids.pop_front()
            {
                let (mut clean_out, _) = clean_antigravity_tool_output(raw_out);
                crate::collectors::truncate_utf8_bytes(
                    &mut clean_out,
                    MAX_DAEMON_TOOL_PAYLOAD_BYTES,
                );
                let mut item_json = json!({
                    "id": tool.id,
                    "type": tool.item_type,
                    "name": tool.name,
                    "tool": tool.name,
                    "status": "running",
                    "background": true,
                    "output": clean_out,
                    "aggregatedOutput": clean_out,
                });
                if let Some(ref desc) = tool.description {
                    item_json["description"] = json!(desc);
                }
                if let Some(ref p) = tool.path {
                    item_json["path"] = json!(p);
                }
                if let Some(ref inp) = tool.input {
                    set_tool_item_input(&mut item_json, &tool.item_type, inp);
                }
                push_event(
                    events_queue,
                    json!({
                        "method": "item/started",
                        "params": {
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": tool.id,
                            "item": item_json
                        }
                    }),
                );
                state.background_tools.insert(step_idx, tool);
            }
            return;
        }

        if !terminal || !state.completed_steps.insert(step_idx) {
            return;
        }

        let matched_tool = state
            .background_tools
            .remove(&step_idx)
            .or_else(|| state.pending_tool_ids.pop_front());
        if let Some(tool) = matched_tool {
            let (mut clean_out, failed) = clean_antigravity_tool_output(raw_out);
            crate::collectors::truncate_utf8_bytes(&mut clean_out, MAX_DAEMON_TOOL_PAYLOAD_BYTES);
            let st_str = if failed
                || status_upper.contains("ERROR")
                || status_upper.contains("FAILED")
                || status_upper.contains("CANCELED")
                || status_upper.contains("CANCELLED")
                || status_upper.contains("ABORTED")
            {
                "failed"
            } else {
                "completed"
            };
            let mut item_json = json!({
                "id": tool.id,
                "type": tool.item_type,
                "name": tool.name,
                "tool": tool.name,
                "status": st_str,
                "background": false,
                "output": clean_out,
                "aggregatedOutput": clean_out,
            });
            if let Some(desc) = tool.description {
                item_json["description"] = json!(desc);
            }
            if let Some(p) = tool.path {
                item_json["path"] = json!(p);
            }
            if let Some(inp) = tool.input {
                set_tool_item_input(&mut item_json, &tool.item_type, &inp);
            }
            push_event(
                events_queue,
                json!({
                    "method": "item/completed",
                    "params": {
                        "threadId": session_id,
                        "turnId": turn_id,
                        "itemId": tool.id,
                        "item": item_json
                    }
                }),
            );
        }
        return;
    }

    if !terminal {
        return;
    }
    state.completed_steps.insert(step_idx);
}
