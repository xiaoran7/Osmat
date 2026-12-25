use std::{
    collections::VecDeque,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::{Value, json};

use super::{
    AntigravityDaemonEndpoint, DAEMON_RPC_TIMEOUT, call_conversation_service_rpc, call_daemon_rpc,
    call_daemon_rpc_streaming,
    config::{path_to_file_uri, resolve_antigravity_project_for_workspace},
    discover_live_antigravity_daemon, invalidate_antigravity_daemon_caches,
    resolve_antigravity_rpc_model_enum, resolve_default_antigravity_rpc_model_enum,
};
use crate::collectors::{CollectorError, home_dir};

fn resolve_effective_rpc_model(model: Option<&str>) -> Option<String> {
    model
        .and_then(resolve_antigravity_rpc_model_enum)
        .or_else(resolve_default_antigravity_rpc_model_enum)
}

fn create_project_conversation(
    endpoint: &AntigravityDaemonEndpoint,
    project_id: &str,
) -> Result<String, CollectorError> {
    let res = call_conversation_service_rpc(
        endpoint,
        "CreateConversation",
        &json!({ "projectId": project_id }),
        DAEMON_RPC_TIMEOUT,
    )?;
    res.pointer("/conversation/id")
        .or_else(|| res.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| CollectorError::Protocol {
            program: "Antigravity CreateConversation".to_owned(),
            code: "missing_conversation_id".to_owned(),
            message: "CreateConversation did not return conversation.id".to_owned(),
        })
}

/// Starts a new Antigravity Desktop conversation bound to the matching Antigravity project
/// via `product.v1.ConversationService/CreateConversation` when available, falling back to
/// `exa.language_server_pb.LanguageServerService/StartCascade` for older daemons or unregistered
/// workspace folders.
pub fn start_daemon_cascade(
    endpoint: &AntigravityDaemonEndpoint,
    workspace: Option<&Path>,
    model: Option<&str>,
) -> Result<String, CollectorError> {
    let user_home = home_dir();
    start_daemon_cascade_with_home(endpoint, workspace, model, user_home.as_deref())
}

pub(crate) fn start_daemon_cascade_with_home(
    endpoint: &AntigravityDaemonEndpoint,
    workspace: Option<&Path>,
    model: Option<&str>,
    user_home: Option<&Path>,
) -> Result<String, CollectorError> {
    let ws = workspace.filter(|p| !p.as_os_str().is_empty() && *p != Path::new("."));
    let project_match = ws.and_then(|dir| {
        user_home.and_then(|home| resolve_antigravity_project_for_workspace(home, dir))
    });

    if let Some(ref matched) = project_match {
        match create_project_conversation(endpoint, &matched.project_id) {
            Ok(id) => return Ok(id),
            // Fall back to StartCascade only when the daemon rejects or does not implement
            // ConversationService (e.g. older Antigravity versions or stale project files).
            Err(CollectorError::Protocol { .. } | CollectorError::InvalidJson { .. }) => {}
            Err(err) => return Err(err),
        }
    }

    let mut body = json!({
        "source": "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE",
    });
    if let Some(ws_dir) = ws {
        let uri = project_match
            .as_ref()
            .filter(|m| m.is_exact)
            .map(|m| m.folder_uri.clone())
            .unwrap_or_else(|| path_to_file_uri(ws_dir));
        body["workspaceUris"] = json!([uri]);
    }
    if let Some(m) = resolve_effective_rpc_model(model) {
        body["requestedModel"] = json!(m);
    }
    let res = call_daemon_rpc(endpoint, "StartCascade", &body, DAEMON_RPC_TIMEOUT)?;
    res.get("cascadeId")
        .or_else(|| res.get("cascade_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| CollectorError::Protocol {
            program: "Antigravity StartCascade".to_owned(),
            code: "missing_cascade_id".to_owned(),
            message: "StartCascade did not return cascadeId".to_owned(),
        })
}

/// Sends a user turn (with optional inline images and model override) via `SendUserCascadeMessage`.
pub fn send_daemon_cascade_message(
    endpoint: &AntigravityDaemonEndpoint,
    cascade_id: &str,
    text: &str,
    image_blocks: &[Value],
    model: Option<&str>,
) -> Result<(), CollectorError> {
    let raw_id = cascade_id
        .strip_prefix("antigravity_")
        .unwrap_or(cascade_id);
    let mut body = json!({
        "cascadeId": raw_id,
        "items": [{ "text": text }],
        "blocking": false,
    });
    let images: Vec<Value> = image_blocks
        .iter()
        .filter_map(|blk| {
            let src = blk.get("source")?;
            let data = src.get("data").and_then(Value::as_str)?;
            let media_type = src
                .get("media_type")
                .and_then(Value::as_str)
                .unwrap_or("image/png");
            Some(json!({
                "base64Data": data,
                "mimeType": media_type,
            }))
        })
        .collect();
    if !images.is_empty() {
        body["images"] = Value::Array(images);
    }
    if let Some(m) = resolve_effective_rpc_model(model) {
        body["cascadeConfig"] = json!({
            "plannerConfig": {
                "requestedModel": { "model": m }
            }
        });
    }
    call_daemon_rpc(
        endpoint,
        "SendUserCascadeMessage",
        &body,
        DAEMON_RPC_TIMEOUT,
    )?;
    invalidate_antigravity_daemon_caches();
    Ok(())
}

/// Cancels an active Antigravity cascade invocation via `CancelCascadeInvocation`.
pub fn cancel_daemon_cascade(cascade_id: &str) -> bool {
    let Some(ep) = discover_live_antigravity_daemon() else {
        return false;
    };
    let raw_id = cascade_id
        .strip_prefix("antigravity_")
        .unwrap_or(cascade_id);
    let ok = call_daemon_rpc(
        &ep,
        "CancelCascadeInvocation",
        &json!({
            "cascadeId": raw_id,
            "killBackgroundTasks": true
        }),
        Duration::from_secs(3),
    )
    .is_ok();
    invalidate_antigravity_daemon_caches();
    ok
}

#[derive(Default, serde::Deserialize)]
struct TrajectoryIdInnerWire {
    #[serde(default, rename = "trajectoryId")]
    trajectory_id: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct TrajectoryIdEnvelopeWire {
    #[serde(default)]
    trajectory: Option<TrajectoryIdInnerWire>,
    #[serde(default, rename = "trajectoryId")]
    trajectory_id: Option<String>,
}

fn fetch_daemon_step_and_trajectory_id(
    ep: &AntigravityDaemonEndpoint,
    raw_id: &str,
    step_index: u64,
) -> (Option<String>, Option<Value>) {
    let step = call_daemon_rpc(
        ep,
        "GetCascadeTrajectorySteps",
        &json!({
            "cascadeId": raw_id,
            "stepOffset": step_index
        }),
        Duration::from_secs(3),
    )
    .ok()
    .and_then(|val| {
        val.get("steps")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .cloned()
    });
    let mut trajectory_id = step
        .as_ref()
        .and_then(|s| s.pointer("/metadata/sourceTrajectoryStepInfo/trajectoryId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if trajectory_id.is_none() {
        trajectory_id = call_daemon_rpc_streaming::<TrajectoryIdEnvelopeWire>(
            ep,
            "GetCascadeTrajectory",
            &json!({ "cascadeId": raw_id }),
            Duration::from_secs(3),
        )
        .ok()
        .and_then(|wire| {
            wire.trajectory
                .and_then(|t| t.trajectory_id)
                .or(wire.trajectory_id)
        })
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    }
    (trajectory_id, step)
}

fn value_to_trimmed_token(v: &Value) -> Option<String> {
    let raw = match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => return None,
    };
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn extract_tokens_from_value(val: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(tok) = value_to_trimmed_token(val) {
        out.push(tok);
    } else if let Some(arr) = val
        .as_array()
        .or_else(|| val.get("answers").and_then(Value::as_array))
    {
        for item in arr {
            if let Some(tok) = value_to_trimmed_token(item) {
                out.push(tok);
            }
        }
    }
    out
}

fn extract_answer_tokens(result: &Value) -> Vec<String> {
    if let Some(resp) = result.get("response") {
        let out = extract_tokens_from_value(resp);
        if !out.is_empty() {
            return out;
        }
    }
    let mut out = Vec::new();
    if let Some(answers) = result.get("answers").and_then(Value::as_object) {
        for val in answers.values() {
            out.extend(extract_tokens_from_value(val));
        }
    }
    out
}

/// Builds the exact `exa.cortex_pb.AskQuestionInteraction` JSON payload expected by
/// Antigravity's `HandleCascadeUserInteraction`, preserving original `question`,
/// `options` (with `id`/`text`), and setting `selectedOptionIds`, `writeInResponse`, or `skipped`.
pub(crate) fn build_daemon_ask_question_payload(
    step: Option<&Value>,
    result: &Value,
    cancelled: bool,
) -> Value {
    if cancelled {
        return json!({
            "cancelled": true,
            "responses": []
        });
    }
    let fallback_tokens = extract_answer_tokens(result);
    let answers_obj = result.get("answers").and_then(Value::as_object);
    let questions = step.and_then(|s| {
        s.pointer("/requestedInteraction/askQuestion/questions")
            .or_else(|| s.pointer("/metadata/requestedInteraction/askQuestion/questions"))
            .or_else(|| s.pointer("/askQuestion/questions"))
            .and_then(Value::as_array)
    });

    if let Some(questions) = questions
        && !questions.is_empty()
    {
        let mut responses = Vec::with_capacity(questions.len());
        for (q_idx, q) in questions.iter().enumerate() {
            let mut entry = serde_json::Map::new();
            let q_text = q.get("question").and_then(Value::as_str).unwrap_or("");
            entry.insert("question".into(), json!(q_text));
            if q.get("isMultiSelect").and_then(Value::as_bool) == Some(true) {
                entry.insert("isMultiSelect".into(), json!(true));
            }
            let opts = q.get("options").and_then(Value::as_array);
            if let Some(opts) = opts {
                entry.insert("options".into(), Value::Array(opts.clone()));
            }
            let q_tokens: Vec<String> = answers_obj
                .and_then(|m| m.get(q_text))
                .map(extract_tokens_from_value)
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| {
                    if q_idx == 0 {
                        fallback_tokens.clone()
                    } else {
                        Vec::new()
                    }
                });
            if q_tokens.is_empty() {
                entry.insert("skipped".into(), json!(true));
            } else {
                let mut selected_ids: Vec<String> = Vec::new();
                let mut write_in: Vec<String> = Vec::new();
                for tok in &q_tokens {
                    let matched_id = opts.and_then(|arr| {
                        arr.iter().find_map(|o| {
                            let id_str = o.get("id").and_then(value_to_trimmed_token)?;
                            let text = o.get("text").and_then(Value::as_str).unwrap_or("");
                            if tok == &id_str || tok == text || tok.trim() == text.trim() {
                                Some(id_str)
                            } else {
                                None
                            }
                        })
                    });
                    if let Some(id) = matched_id {
                        if !selected_ids.contains(&id) {
                            selected_ids.push(id);
                        }
                    } else {
                        write_in.push(tok.clone());
                    }
                }
                if !selected_ids.is_empty() {
                    entry.insert("selectedOptionIds".into(), json!(selected_ids));
                }
                if !write_in.is_empty() {
                    entry.insert("writeInResponse".into(), json!(write_in.join(", ")));
                }
            }
            responses.push(Value::Object(entry));
        }
        return json!({
            "responses": responses
        });
    }

    let joined = fallback_tokens.join(", ");
    json!({
        "responses": [{
            "question": "",
            "writeInResponse": joined
        }]
    })
}

/// Responds to a pending permission, command, or `ask_question` step on the Antigravity daemon.
pub fn respond_daemon_interaction(
    cascade_id: &str,
    step_index: u64,
    kind: &str,
    result: &Value,
) -> Result<(), CollectorError> {
    let ep = discover_live_antigravity_daemon().ok_or_else(|| CollectorError::Protocol {
        program: "Antigravity HandleCascadeUserInteraction".to_owned(),
        code: "daemon_unavailable".to_owned(),
        message: "Antigravity daemon is not reachable".to_owned(),
    })?;
    let raw_id = cascade_id
        .strip_prefix("antigravity_")
        .unwrap_or(cascade_id);
    if raw_id.len() < 2
        || raw_id.len() > 128
        || !raw_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(CollectorError::Protocol {
            program: "Antigravity HandleCascadeUserInteraction".to_owned(),
            code: "invalid_cascade_id".to_owned(),
            message: "invalid Antigravity cascade_id".to_owned(),
        });
    }
    let decision = result.get("decision").and_then(Value::as_str);
    let approved = match decision {
        Some("accept") | Some("allow") => true,
        Some("decline") | Some("deny") | Some("cancel") => false,
        None => kind == "ask_question",
        Some(_) => {
            return Err(CollectorError::Protocol {
                program: "Antigravity HandleCascadeUserInteraction".to_owned(),
                code: "invalid_decision".to_owned(),
                message: "invalid interaction decision".to_owned(),
            });
        }
    };

    let (resolved_trajectory_id, step) =
        fetch_daemon_step_and_trajectory_id(&ep, raw_id, step_index);
    let trajectory_id = resolved_trajectory_id.as_deref().unwrap_or(raw_id);
    let mut interaction = json!({
        "trajectoryId": trajectory_id,
        "stepIndex": step_index,
    });
    match kind {
        "run_command" => {
            let mut rc = json!({ "confirm": approved });
            if let Some(cmd) = step.as_ref().and_then(|s| {
                s.pointer("/requestedInteraction/runCommand/proposedCommandLine")
                    .or_else(|| s.pointer("/requestedInteraction/runCommand/commandLine"))
                    .or_else(|| {
                        s.pointer("/metadata/requestedInteraction/runCommand/proposedCommandLine")
                    })
                    .or_else(|| s.pointer("/metadata/requestedInteraction/runCommand/commandLine"))
                    .or_else(|| s.pointer("/runCommand/proposedCommandLine"))
                    .or_else(|| s.pointer("/runCommand/commandLine"))
                    .and_then(Value::as_str)
            }) {
                rc["proposedCommandLine"] = json!(cmd);
                rc["submittedCommandLine"] = json!(cmd);
            }
            interaction["runCommand"] = rc;
        }
        "ask_question" => {
            let cancelled = matches!(decision, Some("decline" | "deny" | "cancel"));
            interaction["askQuestion"] =
                build_daemon_ask_question_payload(step.as_ref(), result, cancelled);
        }
        "file_permission" => {
            let mut fp = json!({ "allow": approved });
            if let Some(uri) = step.as_ref().and_then(|s| {
                s.pointer("/requestedInteraction/filePermission/absolutePathUri")
                    .or_else(|| {
                        s.pointer("/metadata/requestedInteraction/filePermission/absolutePathUri")
                    })
                    .and_then(Value::as_str)
            }) {
                fp["absolutePathUri"] = json!(uri);
            }
            interaction["filePermission"] = fp;
        }
        "permission" | "command_status" => {
            interaction["permission"] = json!({ "allow": approved });
        }
        "approval_interaction" => {
            interaction["approvalInteraction"] = json!({ "confirm": approved });
        }
        "mcp" => {
            interaction["mcp"] = json!({ "confirm": approved });
        }
        "open_browser_url" => {
            interaction["openBrowserUrl"] = json!({ "confirm": approved });
        }
        _ => {
            return Err(CollectorError::Protocol {
                program: "Antigravity HandleCascadeUserInteraction".to_owned(),
                code: "unsupported_interaction_kind".to_owned(),
                message: format!("unsupported interaction kind: {kind}"),
            });
        }
    }

    call_daemon_rpc(
        &ep,
        "HandleCascadeUserInteraction",
        &json!({
            "cascadeId": raw_id,
            "interaction": interaction
        }),
        Duration::from_secs(5),
    )?;
    Ok(())
}

/// Deletes a trajectory from a running Antigravity daemon (`DeleteCascadeTrajectory`).
pub fn delete_daemon_trajectory(cascade_id: &str) -> bool {
    let Some(ep) = discover_live_antigravity_daemon() else {
        return false;
    };
    let raw_id = cascade_id
        .strip_prefix("antigravity_")
        .unwrap_or(cascade_id);
    let ok = call_daemon_rpc(
        &ep,
        "DeleteCascadeTrajectory",
        &json!({ "cascadeId": raw_id }),
        Duration::from_secs(3),
    )
    .is_ok();
    invalidate_antigravity_daemon_caches();
    ok
}

pub(crate) fn emit_waiting_interaction(
    session_id: &str,
    cascade_id: &str,
    turn_id: &str,
    step_idx: u64,
    step: &Value,
    events_queue: &Arc<Mutex<VecDeque<Value>>>,
) -> Option<String> {
    let req = step
        .get("requestedInteraction")
        .or_else(|| step.pointer("/metadata/requestedInteraction"))?;
    let push = |ev: Value| {
        if let Ok(mut q) = events_queue.lock() {
            q.push_back(ev);
        }
    };
    if req.get("runCommand").is_some() {
        let cmd = req
            .pointer("/runCommand/commandLine")
            .or_else(|| req.pointer("/runCommand/proposedCommandLine"))
            .or_else(|| step.pointer("/runCommand/commandLine"))
            .and_then(Value::as_str)
            .unwrap_or("执行终端命令");
        let req_id = format!("antigravity_daemon_req_{cascade_id}:{step_idx}:run_command");
        push(json!({
            "id": &req_id,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": session_id, "turnId": turn_id,
                "toolName": "run_command", "command": cmd,
                "availableDecisions": ["accept", "decline"]
            }
        }));
        return Some(req_id);
    }
    if let Some(ask) = req.get("askQuestion") {
        let prompt = ask
            .pointer("/questions/0/question")
            .or_else(|| ask.get("question"))
            .and_then(Value::as_str)
            .unwrap_or("Antigravity 请求确认选项");
        let multi_select = ask
            .pointer("/questions/0/isMultiSelect")
            .or_else(|| ask.pointer("/questions/0/is_multi_select"))
            .and_then(Value::as_bool);
        let options: Vec<Value> = ask
            .pointer("/questions/0/options")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|o| {
                        let label = o
                            .as_str()
                            .or_else(|| o.get("text").and_then(Value::as_str))?;
                        let mut opt = json!({ "label": label });
                        if let Some(desc) = o
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|d| !d.is_empty())
                        {
                            opt["description"] = json!(desc);
                        }
                        Some(opt)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let req_id = format!("antigravity_daemon_req_{cascade_id}:{step_idx}:ask_question");
        let mut params = json!({
            "threadId": session_id, "turnId": turn_id, "prompt": prompt, "options": options
        });
        if let Some(ms) = multi_select {
            params["multiSelect"] = json!(ms);
        }
        push(json!({ "id": &req_id, "method": "item/askUserQuestion", "params": params }));
        return Some(req_id);
    }
    if req.get("filePermission").is_some() || req.get("permission").is_some() {
        let (kind_tag, tool_name, desc) = if req.get("filePermission").is_some() {
            (
                "file_permission",
                "FilePermission",
                req.pointer("/filePermission/absolutePathUri")
                    .or_else(|| req.pointer("/filePermission/message"))
                    .and_then(Value::as_str)
                    .unwrap_or("需要授权访问受保护路径"),
            )
        } else {
            (
                "permission",
                "Permission",
                req.pointer("/permission/message")
                    .or_else(|| req.pointer("/permission/absolutePathUri"))
                    .and_then(Value::as_str)
                    .unwrap_or("需要授权访问受保护路径或工具"),
            )
        };
        let req_id = format!("antigravity_daemon_req_{cascade_id}:{step_idx}:{kind_tag}");
        push(json!({
            "id": &req_id,
            "method": "item/fileChange/requestApproval",
            "params": {
                "threadId": session_id, "turnId": turn_id,
                "toolName": tool_name, "reason": desc,
                "availableDecisions": ["accept", "decline"]
            }
        }));
        return Some(req_id);
    }
    let detail_tuple = if let Some(appr) = req.get("approvalInteraction") {
        let s = appr
            .get("message")
            .or_else(|| appr.get("title"))
            .or_else(|| appr.get("action"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("Antigravity 请求执行确认")
            .to_owned();
        Some(("approval_interaction", "Approval", s))
    } else if let Some(mcp) = req.get("mcp") {
        let srv = mcp
            .get("serverName")
            .or_else(|| mcp.get("server"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let tool = mcp
            .get("toolName")
            .or_else(|| mcp.get("tool"))
            .or_else(|| mcp.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let s = match (srv.is_empty(), tool.is_empty()) {
            (false, false) => format!("MCP: {srv} / {tool}"),
            (true, false) => format!("MCP: {tool}"),
            (false, true) => format!("MCP: {srv}"),
            (true, true) => "Antigravity 请求调用 MCP 工具".to_owned(),
        };
        Some(("mcp", "MCP", s))
    } else if let Some(browser) = req.get("openBrowserUrl") {
        let s = browser
            .get("url")
            .or_else(|| browser.get("uri"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(|u| format!("打开网页: {u}"))
            .unwrap_or_else(|| "Antigravity 请求打开网页".to_owned());
        Some(("open_browser_url", "Browser", s))
    } else {
        None
    };
    if let Some((kind_tag, tool_name, detail)) = detail_tuple {
        let req_id = format!("antigravity_daemon_req_{cascade_id}:{step_idx}:{kind_tag}");
        push(json!({
            "id": &req_id,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": session_id, "turnId": turn_id,
                "toolName": tool_name, "command": detail, "reason": detail,
                "availableDecisions": ["accept", "decline"]
            }
        }));
        return Some(req_id);
    }
    None
}
