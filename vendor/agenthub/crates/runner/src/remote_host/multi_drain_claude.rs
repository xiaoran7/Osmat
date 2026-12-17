use super::claude_tool_normalize::*;
use super::multi_request_claude::ClaudePendingRequest;
use super::*;

impl MultiProviderTransport {
    pub(crate) fn drain_claude_process_sessions(&mut self, messages: &mut Vec<Value>) {
        let mut claude_completed = Vec::new();
        let mut claude_dead_sessions = Vec::new();
        let mut claude_promotions: Vec<(String, String)> = Vec::new();
        for (orig_session_id, session) in self.claude_sessions.iter_mut() {
            let mut effective_sid = orig_session_id.clone();
            let active_turn_id = self
                .claude_active_turns
                .get(orig_session_id)
                .cloned()
                .unwrap_or_default();
            match session.drain_messages() {
                Ok(msgs) => {
                    for msg in msgs {
                        if let Some(raw_real) = msg
                            .get("session_id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            let real = if raw_real.starts_with("claude_") {
                                raw_real.to_string()
                            } else {
                                format!("claude_{raw_real}")
                            };
                            if real != effective_sid {
                                messages.push(json!({
                                    "method": "thread/reconciled",
                                    "params": {
                                        "threadId": &effective_sid,
                                        "realSessionId": &real
                                    }
                                }));
                                claude_promotions.push((effective_sid.clone(), real.clone()));
                                effective_sid = real;
                            }
                        }
                        let session_id = effective_sid.as_str();
                        if let Some(msg_type) = msg.get("type").and_then(Value::as_str) {
                            match msg_type {
                                "stream_event" => {
                                    if let Some(delta) = msg
                                        .pointer("/event/delta/text")
                                        .or_else(|| msg.pointer("/delta/text"))
                                        .and_then(Value::as_str)
                                        && !delta.is_empty()
                                    {
                                        self.claude_turn_emitted_text
                                            .insert(session_id.to_string());
                                        self.claude_turn_streamed_deltas
                                            .insert(session_id.to_string());
                                        let seg = self
                                            .claude_turn_segments
                                            .entry(session_id.to_string())
                                            .or_default();
                                        seg.seg_has_text = true;
                                        let msg_seq = seg.msg_seq;
                                        messages.push(json!({
                                            "method": "item/agentMessage/delta",
                                            "params": {
                                                "threadId": session_id,
                                                "turnId": active_turn_id,
                                                "itemId": claude_segmented_item_id("claude_msg", &active_turn_id, msg_seq),
                                                "delta": delta
                                            }
                                        }));
                                    } else if let Some(thinking_delta) = msg
                                        .pointer("/event/delta/thinking")
                                        .or_else(|| msg.pointer("/delta/thinking"))
                                        .and_then(Value::as_str)
                                        && !thinking_delta.is_empty()
                                    {
                                        let seg = self
                                            .claude_turn_segments
                                            .entry(session_id.to_string())
                                            .or_default();
                                        seg.seg_has_thought = true;
                                        let think_seq = seg.think_seq;
                                        messages.push(json!({
                                            "method": "item/reasoning/delta",
                                            "params": {
                                                "threadId": session_id,
                                                "turnId": active_turn_id,
                                                "itemId": claude_segmented_item_id("claude_thinking", &active_turn_id, think_seq),
                                                "delta": thinking_delta
                                            }
                                        }));
                                    }
                                }
                                "assistant" => {
                                    if let Some(usage_obj) = msg.pointer("/message/usage") {
                                        let model_win = msg
                                            .pointer("/message/model")
                                            .and_then(Value::as_str)
                                            .or_else(|| {
                                                self.claude_cached_models
                                                    .get(session_id)
                                                    .or_else(|| {
                                                        self.claude_cached_models
                                                            .get(orig_session_id)
                                                    })
                                                    .map(String::as_str)
                                            })
                                            .map(crate::collectors::claude_context_window);
                                        if let Some(usage) =
                                            crate::collectors::context_usage_from_values(
                                                usage_obj, model_win,
                                            )
                                        {
                                            messages.push(json!({
                                                "method": "thread/tokenUsage/updated",
                                                "params": {
                                                    "threadId": session_id,
                                                    "turnId": &active_turn_id,
                                                    "tokenUsage": {
                                                        "used": usage.used,
                                                        "last": {"inputTokens": usage.used},
                                                        "window": usage.window,
                                                        "modelContextWindow": usage.window
                                                    }
                                                }
                                            }));
                                        }
                                    }
                                    if let Some(content) =
                                        msg.pointer("/message/content").and_then(Value::as_array)
                                    {
                                        let already_streamed =
                                            self.claude_turn_streamed_deltas.remove(session_id)
                                                || self
                                                    .claude_turn_streamed_deltas
                                                    .remove(orig_session_id);
                                        for (block_idx, block) in content.iter().enumerate() {
                                            if block.get("type").and_then(Value::as_str)
                                                == Some("tool_use")
                                            {
                                                let tool_name = block
                                                    .get("name")
                                                    .and_then(Value::as_str)
                                                    .unwrap_or("unknown");
                                                let tool_id = block
                                                    .get("id")
                                                    .and_then(Value::as_str)
                                                    .filter(|s| !s.trim().is_empty())
                                                    .map(str::to_string)
                                                    .unwrap_or_else(|| {
                                                        format!("claude_tool_{active_turn_id}_{block_idx}")
                                                    });
                                                let input_val = &block["input"];
                                                if let Some(plan) = crate::collectors::antigravity::daemon_turn_stream::extract_plan_entries_from_args(tool_name, Some(input_val)) {
                                                    messages.push(json!({
                                                        "method": "turn/plan/updated",
                                                        "params": {
                                                            "threadId": session_id,
                                                            "turnId": active_turn_id,
                                                            "plan": plan
                                                        }
                                                    }));
                                                }
                                                let background = input_val
                                                    .get("run_in_background")
                                                    .and_then(Value::as_bool)
                                                    .unwrap_or(false);
                                                let (item_type, command, path, input_summary) =
                                                    classify_claude_tool(tool_name, input_val);
                                                let description =
                                                    ["description", "pattern", "query", "url"]
                                                        .iter()
                                                        .find_map(|k| {
                                                            input_val
                                                                .get(*k)
                                                                .and_then(Value::as_str)
                                                        })
                                                        .map(str::trim)
                                                        .filter(|s| !s.is_empty())
                                                        .map(|s| redact_bounded_claude(s, 240));
                                                let tool = ClaudePendingTool {
                                                    id: tool_id.clone(),
                                                    turn_id: active_turn_id.to_string(),
                                                    item_type: item_type.to_string(),
                                                    name: tool_name.chars().take(256).collect(),
                                                    command,
                                                    path,
                                                    input: input_summary,
                                                    description,
                                                    background,
                                                };
                                                let item =
                                                    build_claude_tool_item(&tool, "running", None);
                                                let list = self
                                                    .claude_pending_tools
                                                    .entry(session_id.to_string())
                                                    .or_default();
                                                if !list.iter().any(|t| t.id == tool.id) {
                                                    list.push(tool);
                                                }
                                                if let Some(seg) =
                                                    self.claude_turn_segments.get_mut(session_id)
                                                {
                                                    if seg.seg_has_text {
                                                        seg.msg_seq += 1;
                                                        seg.seg_has_text = false;
                                                    }
                                                    if seg.seg_has_thought {
                                                        seg.think_seq += 1;
                                                        seg.seg_has_thought = false;
                                                    }
                                                }
                                                messages.push(json!({
                                                    "method": "item/started",
                                                    "params": {
                                                        "threadId": session_id,
                                                        "turnId": active_turn_id,
                                                        "itemId": tool_id,
                                                        "item": item
                                                    }
                                                }));
                                            } else if !already_streamed
                                                && block.get("type").and_then(Value::as_str)
                                                    == Some("text")
                                                && let Some(text) =
                                                    block.get("text").and_then(Value::as_str)
                                                && !text.is_empty()
                                            {
                                                self.claude_turn_emitted_text
                                                    .insert(session_id.to_string());
                                                let seg = self
                                                    .claude_turn_segments
                                                    .entry(session_id.to_string())
                                                    .or_default();
                                                seg.seg_has_text = true;
                                                let msg_seq = seg.msg_seq;
                                                messages.push(json!({
                                                    "method": "item/agentMessage/delta",
                                                    "params": {
                                                        "threadId": session_id,
                                                        "turnId": active_turn_id,
                                                        "itemId": claude_segmented_item_id("claude_msg", &active_turn_id, msg_seq),
                                                        "delta": text
                                                    }
                                                }));
                                            }
                                        }
                                    }
                                }
                                "system" => {
                                    if let Some((tid, failed, summary)) =
                                        parse_claude_system_task_event(&msg)
                                    {
                                        handle_claude_task_completion(
                                            &mut self.claude_active_bg_tools,
                                            &self.claude_active_turns,
                                            session_id,
                                            orig_session_id,
                                            tid.as_deref(),
                                            failed,
                                            summary.as_deref(),
                                            messages,
                                        );
                                    }
                                }
                                "user" => {
                                    if let Some(notif) =
                                        crate::conversation::claude::claude_task_notification_text(&msg)
                                        && let Some((tid, st, summary)) =
                                            crate::conversation::claude::extract_claude_task_notification(&notif)
                                    {
                                        handle_claude_task_completion(
                                            &mut self.claude_active_bg_tools,
                                            &self.claude_active_turns,
                                            session_id,
                                            orig_session_id,
                                            tid.as_deref(),
                                            st == "failed",
                                            Some(&summary),
                                            messages,
                                        );
                                    }
                                    if let Some(content) =
                                        msg.pointer("/message/content").and_then(Value::as_array)
                                    {
                                        for block in content {
                                            if block.get("type").and_then(Value::as_str)
                                                != Some("tool_result")
                                            {
                                                continue;
                                            }
                                            let Some(tool_use_id) = block
                                                .get("tool_use_id")
                                                .and_then(Value::as_str)
                                                .filter(|s| !s.trim().is_empty())
                                            else {
                                                continue;
                                            };
                                            let output = extract_claude_tool_result_text(
                                                block.get("content"),
                                            );
                                            let is_err = block
                                                .get("is_error")
                                                .and_then(Value::as_bool)
                                                .unwrap_or(false);
                                            let status =
                                                if is_err { "failed" } else { "completed" };
                                            let matched = self
                                                .claude_pending_tools
                                                .get_mut(session_id)
                                                .and_then(|list| {
                                                    list.iter()
                                                        .position(|t| t.id == tool_use_id)
                                                        .map(|pos| list.remove(pos))
                                                })
                                                .or_else(|| {
                                                    (session_id != orig_session_id)
                                                        .then(|| {
                                                            self.claude_pending_tools
                                                                .get_mut(orig_session_id)
                                                                .and_then(|list| {
                                                                    list.iter()
                                                                        .position(|t| {
                                                                            t.id == tool_use_id
                                                                        })
                                                                        .map(|pos| list.remove(pos))
                                                                })
                                                        })
                                                        .flatten()
                                                });
                                            let mut tool =
                                                matched.unwrap_or_else(|| ClaudePendingTool {
                                                    id: tool_use_id.to_string(),
                                                    turn_id: active_turn_id.to_string(),
                                                    item_type: "toolCall".to_string(),
                                                    name: "tool".to_string(),
                                                    command: None,
                                                    path: None,
                                                    input: None,
                                                    description: None,
                                                    background: false,
                                                });
                                            let bg_launched = !is_err
                                                && (tool.background
                                                    || output.as_deref().is_some_and(
                                                        crate::conversation::claude::looks_like_claude_bg_output,
                                                    ));
                                            if bg_launched {
                                                tool.background = true;
                                                record_claude_bg_launch(
                                                    &mut self.claude_active_bg_tools,
                                                    session_id,
                                                    tool.clone(),
                                                    output.as_deref(),
                                                );
                                            }
                                            let final_status =
                                                if bg_launched { "running" } else { status };
                                            let method = if bg_launched {
                                                "item/started"
                                            } else {
                                                "item/completed"
                                            };
                                            let item = build_claude_tool_item(
                                                &tool,
                                                final_status,
                                                output.as_deref(),
                                            );
                                            messages.push(json!({
                                                "method": method,
                                                "params": {
                                                    "threadId": session_id,
                                                    "turnId": tool.turn_id,
                                                    "itemId": tool.id,
                                                    "item": item
                                                }
                                            }));
                                            if !bg_launched {
                                                maybe_close_claude_bg_on_tool_result(
                                                    &mut self.claude_active_bg_tools,
                                                    &self.claude_active_turns,
                                                    session_id,
                                                    orig_session_id,
                                                    &tool,
                                                    is_err,
                                                    output.as_deref(),
                                                    messages,
                                                );
                                            }
                                        }
                                    }
                                }
                                "control_request" => {
                                    if let Some(req_id) =
                                        msg.get("request_id").and_then(Value::as_str)
                                    {
                                        let req = &msg["request"];
                                        let subtype = req
                                            .get("subtype")
                                            .and_then(Value::as_str)
                                            .unwrap_or("unknown");
                                        let active_turn_id = active_turn_id.as_str();
                                        let tool_name =
                                            req.get("tool_name").and_then(Value::as_str);
                                        let is_question = subtype == "ask_user_question"
                                            || tool_name == Some("AskUserQuestion");
                                        let input = &req["input"];
                                        self.claude_pending_requests.insert(
                                            req_id.to_string(),
                                            ClaudePendingRequest {
                                                session_id: session_id.to_string(),
                                                input: input.clone(),
                                            },
                                        );

                                        if is_question {
                                            let questions =
                                                input.get("questions").and_then(Value::as_array);
                                            let first_q = questions.and_then(|q| q.first());
                                            let prompt = first_q
                                                .and_then(|q| {
                                                    q.get("question").and_then(Value::as_str)
                                                })
                                                .or_else(|| {
                                                    input.get("question").and_then(Value::as_str)
                                                })
                                                .or_else(|| {
                                                    input.get("prompt").and_then(Value::as_str)
                                                })
                                                .unwrap_or("Agent 提出了一个问题");
                                            let header = first_q.and_then(|q| {
                                                q.get("header").and_then(Value::as_str)
                                            });
                                            let multi_select = first_q.and_then(|q| {
                                                q.get("multiSelect").and_then(Value::as_bool)
                                            });
                                            let options = first_q
                                            .and_then(|q| q.get("options").and_then(Value::as_array))
                                            .map(|opts| {
                                                opts.iter()
                                                    .filter_map(|opt| {
                                                        opt.get("label")
                                                            .and_then(Value::as_str)
                                                            .map(|lbl| {
                                                                json!({
                                                                    "label": lbl,
                                                                    "description": opt.get("description").and_then(Value::as_str),
                                                                    "preview": opt.get("preview").and_then(Value::as_str)
                                                                })
                                                            })
                                                    })
                                                    .collect::<Vec<_>>()
                                            });
                                            messages.push(json!({
                                                "id": format!("claude_req_{}", req_id),
                                                "method": "client/askQuestion",
                                                "params": {
                                                    "threadId": session_id,
                                                    "turnId": active_turn_id,
                                                    "requestId": req_id,
                                                    "prompt": prompt,
                                                    "header": header,
                                                    "options": options,
                                                    "multiSelect": multi_select
                                                }
                                            }));
                                        } else {
                                            let tool_name_str = tool_name.unwrap_or("Bash");
                                            messages.push(build_claude_approval_event(
                                                req_id,
                                                session_id,
                                                active_turn_id,
                                                tool_name_str,
                                                req,
                                                input,
                                            ));
                                        }
                                    }
                                }
                                "result" => {
                                    let is_error = msg
                                        .get("is_error")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false)
                                        || msg
                                            .get("subtype")
                                            .and_then(Value::as_str)
                                            .is_some_and(|s| s.starts_with("error"));
                                    let result_text = msg
                                        .get("result")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.trim().is_empty())
                                        .map(str::to_string)
                                        .or_else(|| {
                                            msg.get("errors")
                                                .and_then(Value::as_array)
                                                .map(|arr| {
                                                    arr.iter()
                                                        .filter_map(Value::as_str)
                                                        .collect::<Vec<_>>()
                                                        .join("; ")
                                                })
                                                .filter(|s| !s.trim().is_empty())
                                        })
                                        .unwrap_or_else(|| session.last_stderr());
                                    let turn_id = active_turn_id.as_str();
                                    if let Some(usage) =
                                        crate::collectors::claude_result_context_usage(&msg)
                                    {
                                        let window = usage.window.or_else(|| {
                                            self.claude_cached_models
                                                .get(session_id)
                                                .or_else(|| {
                                                    self.claude_cached_models.get(orig_session_id)
                                                })
                                                .map(|m| {
                                                    crate::collectors::claude_context_window(m)
                                                })
                                        });
                                        messages.push(json!({
                                            "method": "thread/tokenUsage/updated",
                                            "params": {
                                                "threadId": session_id,
                                                "turnId": turn_id,
                                                "tokenUsage": {
                                                    "used": usage.used,
                                                    "last": {"inputTokens": usage.used},
                                                    "window": window,
                                                    "modelContextWindow": window
                                                }
                                            }
                                        }));
                                    }
                                    let real_sid = msg
                                        .get("session_id")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.is_empty())
                                        .map(|s| format!("claude_{s}"));
                                    if let Some(ref real) = real_sid
                                        && real != session_id
                                    {
                                        claude_promotions
                                            .push((session_id.to_string(), real.clone()));
                                    }

                                    if !is_error
                                        && let Some(pending) =
                                            self.claude_pending_tools.get(session_id)
                                    {
                                        for t in pending.iter().filter(|t| t.background).cloned() {
                                            record_claude_bg_launch(
                                                &mut self.claude_active_bg_tools,
                                                session_id,
                                                t,
                                                None,
                                            );
                                        }
                                    }
                                    flush_claude_pending_tools(
                                        &mut self.claude_pending_tools,
                                        session_id,
                                        is_error,
                                        messages,
                                    );

                                    if is_error {
                                        let err_msg = if result_text.trim().is_empty() {
                                            "Claude 执行失败，请检查网关或模型配置".to_string()
                                        } else {
                                            result_text
                                        };
                                        messages.push(json!({
                                            "method": "error",
                                            "params": {
                                                "threadId": session_id,
                                                "turnId": turn_id,
                                                "willRetry": false,
                                                "error": { "message": &err_msg }
                                            }
                                        }));
                                        let mut completed_params = json!({
                                            "threadId": session_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "failed",
                                                "error": err_msg
                                            }
                                        });
                                        if let Some(real) = real_sid {
                                            completed_params["realSessionId"] = json!(real);
                                        }
                                        messages.push(json!({
                                            "method": "turn/completed",
                                            "params": completed_params
                                        }));
                                    } else {
                                        if !self.claude_turn_emitted_text.contains(session_id)
                                            && !self
                                                .claude_turn_emitted_text
                                                .contains(orig_session_id)
                                            && !result_text.trim().is_empty()
                                        {
                                            messages.push(json!({
                                                "method": "item/agentMessage/delta",
                                                "params": {
                                                    "threadId": session_id,
                                                    "turnId": turn_id,
                                                    "itemId": format!("claude_msg:{turn_id}"),
                                                    "delta": &result_text
                                                }
                                            }));
                                        }
                                        let mut completed_params = json!({
                                            "threadId": session_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "completed",
                                                "output": result_text
                                            }
                                        });
                                        if let Some(real) = real_sid {
                                            completed_params["realSessionId"] = json!(real);
                                        }
                                        messages.push(json!({
                                            "method": "turn/completed",
                                            "params": completed_params
                                        }));
                                        if has_active_claude_bg_tools(
                                            &self.claude_active_bg_tools,
                                            session_id,
                                            orig_session_id,
                                        ) {
                                            messages.push(json!({
                                                "method": "thread/status/changed",
                                                "params": { "threadId": session_id, "status": { "type": "active" } }
                                            }));
                                        }
                                    }
                                    claude_completed.push(effective_sid.clone());
                                }
                                _ => {}
                            }
                        }
                    }
                    if session.is_dead() {
                        claude_dead_sessions.push(effective_sid.clone());
                    }
                }
                Err(err) => {
                    let turn_id = active_turn_id.as_str();
                    let err_msg = format!("Claude 协议流异常: {err}");
                    if !turn_id.is_empty() {
                        messages.push(json!({
                            "method": "error",
                            "params": {
                                "threadId": &effective_sid,
                                "turnId": turn_id,
                                "willRetry": false,
                                "error": { "message": &err_msg }
                            }
                        }));
                        messages.push(json!({
                            "method": "turn/completed",
                            "params": {
                                "threadId": &effective_sid,
                                "turn": {
                                    "id": turn_id,
                                    "status": "failed",
                                    "error": err_msg
                                }
                            }
                        }));
                    }
                    claude_completed.push(effective_sid.clone());
                    claude_dead_sessions.push(effective_sid.clone());
                }
            }
        }
        for (temp_sid, real_sid) in claude_promotions {
            self.promote_claude_real_session_id(&temp_sid, &real_sid);
        }
        for sid in claude_completed {
            self.claude_active_turns.remove(&sid);
            if !claude_dead_sessions.contains(&sid) {
                self.claude_pending_requests
                    .retain_values(|pending| pending.session_id != sid);
            }
            self.claude_cancels.remove(&sid);
            self.claude_turn_emitted_text.remove(&sid);
            self.claude_turn_streamed_deltas.remove(&sid);
            self.claude_turn_segments.remove(&sid);
            flush_claude_pending_tools(&mut self.claude_pending_tools, &sid, false, messages);
        }
        for sid in claude_dead_sessions {
            flush_claude_pending_tools(&mut self.claude_pending_tools, &sid, true, messages);
            let had_bg =
                flush_claude_bg_tools_on_exit(&mut self.claude_active_bg_tools, &sid, messages);
            if had_bg && !self.claude_active_turns.contains_key(&sid) {
                messages.push(json!({
                    "method": "thread/status/changed",
                    "params": { "threadId": &sid, "status": { "type": "idle" } }
                }));
            }
            let stderr_hint = self
                .claude_sessions
                .remove(&sid)
                .map(|s| s.last_stderr())
                .unwrap_or_default();
            let orphaned_reqs: Vec<String> = self
                .claude_pending_requests
                .iter()
                .filter(|(_, pending)| pending.session_id == sid)
                .map(|(req_id, _)| req_id.clone())
                .collect();
            for req_id in orphaned_reqs {
                self.claude_pending_requests.remove(&req_id);
                messages.push(json!({
                    "method": "serverRequest/resolved",
                    "params": {
                        "threadId": &sid,
                        "requestId": format!("claude_req_{req_id}")
                    }
                }));
            }
            self.claude_turn_segments.remove(&sid);
            if let Some(turn_id) = self.claude_active_turns.remove(&sid) {
                self.claude_cancels.remove(&sid);
                self.claude_turn_emitted_text.remove(&sid);
                self.claude_turn_streamed_deltas.remove(&sid);
                let err_msg = if stderr_hint.trim().is_empty() {
                    "Claude 进程意外退出".to_string()
                } else {
                    format!("Claude 进程意外退出: {}", stderr_hint.trim())
                };
                messages.push(json!({
                    "method": "error",
                    "params": {
                        "threadId": &sid,
                        "turnId": &turn_id,
                        "willRetry": false,
                        "error": { "message": &err_msg }
                    }
                }));
                messages.push(json!({
                    "method": "turn/completed",
                    "params": {
                        "threadId": sid,
                        "turn": {
                            "id": turn_id,
                            "status": "failed",
                            "error": err_msg
                        }
                    }
                }));
            }
        }
    }
}
