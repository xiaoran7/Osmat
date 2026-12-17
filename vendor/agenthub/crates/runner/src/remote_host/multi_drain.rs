use super::*;

#[derive(Debug, Clone)]
pub(crate) struct CodexBgProcess {
    pub(crate) session_id_digits: String,
    pub(crate) item_id: String,
    pub(crate) turn_id: String,
    pub(crate) item_snapshot: Value,
}

pub(crate) fn normalize_codex_live_bg_events(
    bg_map: &mut HashMap<String, Vec<CodexBgProcess>>,
    active_turns: &HashMap<String, String>,
    batch: &mut Vec<Value>,
) {
    let mut extras: Vec<Value> = Vec::new();
    for msg in batch.iter_mut() {
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let tid = msg
            .pointer("/params/threadId")
            .or_else(|| msg.pointer("/params/thread/id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let Some(tid) = tid else {
            continue;
        };
        match method {
            "thread/closed" => {
                bg_map.remove(&tid);
            }
            "turn/completed" => {
                let turn_status = msg
                    .pointer("/params/turn/status")
                    .and_then(|v| v.as_str().or_else(|| v.get("type").and_then(Value::as_str)))
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(
                    turn_status.as_str(),
                    "interrupted" | "cancelled" | "canceled"
                ) {
                    if let Some(list) = bg_map.remove(&tid) {
                        for bg in list {
                            let mut closed_item = bg.item_snapshot;
                            closed_item["status"] = json!("failed");
                            closed_item["background"] = json!(false);
                            if let Some(obj) = closed_item.as_object_mut() {
                                obj.remove("aggregatedOutput");
                                obj.insert("output".into(), json!("任务已中断"));
                            }
                            extras.push(json!({
                                "method": "item/completed",
                                "params": {
                                    "threadId": &tid,
                                    "turnId": bg.turn_id,
                                    "itemId": bg.item_id,
                                    "item": closed_item
                                }
                            }));
                        }
                    }
                } else if turn_status != "failed"
                    && turn_status != "error"
                    && bg_map.get(&tid).is_some_and(|v| !v.is_empty())
                {
                    extras.push(json!({
                        "method": "thread/status/changed",
                        "params": { "threadId": tid, "status": { "type": "active" } }
                    }));
                }
            }
            "item/completed" => {
                let fallback_item_id = msg
                    .pointer("/params/itemId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let turn_id = msg
                    .pointer("/params/turnId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let Some(item) = msg.pointer_mut("/params/item") else {
                    continue;
                };
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                if !matches!(
                    item_type,
                    "commandExecution" | "toolCall" | "functionCall" | "customToolCall"
                ) {
                    continue;
                }
                let output = item
                    .get("aggregatedOutput")
                    .or_else(|| item.get("output"))
                    .and_then(crate::remote_journal::projection::extract_text_from_value)
                    .unwrap_or_default();
                let failed = item.get("status").and_then(Value::as_str) == Some("failed");
                if !failed
                    && output.contains("Process running with session ID ")
                    && !output.contains("Process exited with code ")
                    && let Some(digits) =
                        crate::conversation::codex::extract_codex_bg_session_id(&output)
                {
                    if matches!(item_type, "functionCall" | "customToolCall") {
                        item["type"] = json!("toolCall");
                    }
                    item["status"] = json!("running");
                    item["background"] = json!(true);
                    let item_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or(fallback_item_id);
                    let snapshot = item.clone();
                    msg["method"] = json!("item/started");
                    if !item_id.is_empty() {
                        let list = bg_map.entry(tid).or_default();
                        if !list.iter().any(|p| p.item_id == item_id) {
                            list.push(CodexBgProcess {
                                session_id_digits: digits,
                                item_id,
                                turn_id,
                                item_snapshot: snapshot,
                            });
                        }
                    }
                } else if output.contains("Process exited with code ") {
                    let hint = item
                        .get("command")
                        .or_else(|| item.get("input"))
                        .or_else(|| item.get("arguments"))
                        .map(|v| {
                            v.as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| v.to_string())
                        })
                        .unwrap_or_default();
                    let digits = crate::conversation::codex::extract_codex_bg_session_id(&hint)
                        .or_else(|| {
                            crate::conversation::codex::extract_codex_bg_session_id(&output)
                        });
                    if let Some(digits) = digits
                        && let Some(list) = bg_map.get_mut(&tid)
                        && let Some(pos) = list.iter().position(|p| p.session_id_digits == digits)
                    {
                        let bg = list.remove(pos);
                        let empty_now = list.is_empty();
                        if empty_now {
                            bg_map.remove(&tid);
                        }
                        let exit_failed = failed || !output.contains("Process exited with code 0");
                        let mut closed_item = bg.item_snapshot;
                        closed_item["status"] =
                            json!(if exit_failed { "failed" } else { "completed" });
                        closed_item["background"] = json!(false);
                        if let Some(obj) = closed_item.as_object_mut() {
                            obj.remove("aggregatedOutput");
                            obj.insert("output".into(), json!(output));
                        }
                        extras.push(json!({
                            "method": "item/completed",
                            "params": {
                                "threadId": &tid,
                                "turnId": bg.turn_id,
                                "itemId": bg.item_id,
                                "item": closed_item
                            }
                        }));
                        if empty_now && !active_turns.contains_key(&tid) {
                            extras.push(json!({
                                "method": "thread/status/changed",
                                "params": { "threadId": &tid, "status": { "type": "idle" } }
                            }));
                        }
                    }
                }
            }
            _ => {}
        }
    }
    batch.extend(extras);
}

impl MultiProviderTransport {
    pub(crate) fn drain_codex_messages(
        &mut self,
        messages: &mut Vec<Value>,
    ) -> Result<(), crate::collectors::CollectorError> {
        let Some(codex) = self.codex.as_mut() else {
            return Ok(());
        };
        let mut batch = Vec::new();
        let result = codex.drain_messages_into(&mut batch);
        for msg in &batch {
            let method = msg.get("method").and_then(Value::as_str);
            let thread_id = msg
                .pointer("/params/threadId")
                .or_else(|| msg.pointer("/params/thread/id"))
                .and_then(Value::as_str);
            match method {
                Some("turn/started") => {
                    if let (Some(tid), Some(turn_id)) = (
                        thread_id,
                        msg.pointer("/params/turn/id").and_then(Value::as_str),
                    ) {
                        self.codex_active_turns
                            .insert(tid.to_owned(), turn_id.to_owned());
                    }
                }
                Some("turn/completed") | Some("thread/closed") => {
                    if let Some(tid) = thread_id {
                        let completed_turn = msg.pointer("/params/turn/id").and_then(Value::as_str);
                        if method == Some("thread/closed")
                            || self.codex_active_turns.get(tid).map(String::as_str)
                                == completed_turn
                        {
                            self.codex_active_turns.remove(tid);
                            self.codex_pending_requests
                                .retain(|_, (owner, _)| owner != tid);
                        }
                    }
                    if method == Some("turn/completed") {
                        self.codex_idle_since = Instant::now();
                    }
                }
                Some("serverRequest/resolved") => {
                    if let Some(req_id) = msg.pointer("/params/requestId") {
                        self.codex_pending_requests.remove(&req_id.to_string());
                    }
                }
                Some(_) if msg.get("id").is_some() => {
                    if let (Some(tid), Some(req_id)) = (thread_id, msg.get("id")) {
                        self.codex_pending_requests
                            .insert(req_id.to_string(), (tid.to_owned(), req_id.clone()));
                    }
                }
                _ => {}
            }
        }
        normalize_codex_live_bg_events(
            &mut self.codex_bg_processes,
            &self.codex_active_turns,
            &mut batch,
        );
        messages.extend(batch);
        result
    }

    pub(crate) fn handle_drain(&mut self) -> Result<Vec<Value>, NativeError> {
        let mut messages: Vec<Value> = Vec::new();

        self.poll_codex_boot();
        messages.extend(self.codex_buffered_events.drain(..));
        if let Err(error) = self.drain_codex_messages(&mut messages) {
            eprintln!("[MultiProviderTransport] codex drain error: {error:?}");
            self.handle_codex_transport_loss();
            messages.extend(self.codex_buffered_events.drain(..));
        }

        let mut claude_buffered_promotions = Vec::new();
        if let Ok(mut claude_events) = self.claude_buffered_events.lock() {
            while let Some(evt) = claude_events.pop_front() {
                if evt.get("method").and_then(Value::as_str) == Some("turn/completed")
                    && let Some(sid) = evt["params"]["threadId"].as_str()
                {
                    self.claude_active_turns.remove(sid);
                    self.claude_cancels.remove(sid);
                    if let Some(real) = evt["params"].get("realSessionId").and_then(Value::as_str) {
                        claude_buffered_promotions.push((sid.to_string(), real.to_string()));
                    }
                }
                messages.push(evt);
            }
        }
        for (temp_sid, real_sid) in claude_buffered_promotions {
            self.promote_claude_real_session_id(&temp_sid, &real_sid);
        }

        // Drain active persistent Claude sessions

        self.drain_claude_process_sessions(&mut messages);

        if let Ok(mut antigravity_events) = self.antigravity_buffered_events.lock() {
            while let Some(evt) = antigravity_events.pop_front() {
                if evt.get("method").and_then(Value::as_str) == Some("turn/completed")
                    && let Some(sid) = evt["params"]["threadId"].as_str()
                {
                    self.antigravity_active_turns.remove(sid);
                    self.antigravity_cancels.remove(sid);
                }
                messages.push(evt);
            }
        }
        self.drain_antigravity_process_sessions(&mut messages);

        while let Some(evt) = self.acp_buffered_events.pop_front() {
            messages.push(evt);
        }

        let mut dead_acp_sessions: Vec<(String, String)> = Vec::new();
        for (session_id, server) in self.acp_servers.iter_mut() {
            if let Some(plugin_id) = self.acp_session_plugins.get(session_id)
                && !crate::plugins::is_plugin_enabled(plugin_id)
            {
                dead_acp_sessions.push((session_id.clone(), "插件已禁用，会话已终止".to_string()));
                continue;
            }
            match server.drain_messages() {
                Ok(acp_msgs) => {
                    for mut msg in acp_msgs {
                        if let Some(params) = msg.get_mut("params") {
                            params["threadId"] = json!(session_id);
                        }
                        if let Some(req_id_str) = msg.get("id").and_then(Value::as_str)
                            && let Some(actual_id) = req_id_str.strip_prefix("acp_req_")
                        {
                            self.acp_pending_requests
                                .insert(actual_id.to_string(), session_id.clone());
                        }
                        if msg.get("method").and_then(Value::as_str) == Some("turn/completed") {
                            self.acp_active_turns.remove(session_id);
                        } else if msg["method"] == "thread/availableCommands/updated"
                            && let Some(commands) =
                                msg.pointer("/params/commands").and_then(Value::as_array)
                        {
                            server.available_commands = commands
                                .iter()
                                .filter_map(|command| command["name"].as_str().map(str::to_owned))
                                .collect();
                        }
                        messages.push(msg);
                    }
                }
                Err(e) => {
                    let stderr_hint = server.last_stderr();
                    eprintln!(
                        "[MultiProviderTransport] acp drain error for {}: {:?}",
                        session_id, e
                    );
                    let detail = if stderr_hint.trim().is_empty() {
                        format!("ACP 协议流异常: {e}")
                    } else {
                        format!("ACP 协议流异常: {e} ({})", stderr_hint.trim())
                    };
                    dead_acp_sessions.push((session_id.clone(), detail));
                }
            }
        }
        for (sid, err_msg) in dead_acp_sessions {
            let mut had_acp_bg = false;
            if let Some(mut dead_server) = self.acp_servers.remove(&sid) {
                let raw_sid = sid.strip_prefix("acp_").unwrap_or(&sid);
                had_acp_bg = dead_server
                    .active_tools
                    .values()
                    .any(|t| (t.session_id == raw_sid || t.session_id == sid) && t.background);
                for mut evt in crate::collectors::acp_app_server::flush_acp_session_tools(
                    &mut dead_server.active_tools,
                    raw_sid,
                    true,
                ) {
                    if let Some(params) = evt.get_mut("params") {
                        params["threadId"] = json!(&sid);
                    }
                    messages.push(evt);
                }
            }
            self.acp_session_plugins.remove(&sid);
            let orphaned_reqs: Vec<String> = self
                .acp_pending_requests
                .iter()
                .filter(|(_, owner)| *owner == &sid)
                .map(|(req_id, _)| req_id.clone())
                .collect();
            for req_id in orphaned_reqs {
                self.acp_pending_requests.remove(&req_id);
                messages.push(json!({
                    "method": "serverRequest/resolved",
                    "params": {
                        "threadId": &sid,
                        "requestId": format!("acp_req_{req_id}")
                    }
                }));
            }
            if let Some(turn_id) = self.acp_active_turns.remove(&sid) {
                messages.push(json!({
                    "method": "error",
                    "params": {
                        "threadId": sid,
                        "turnId": turn_id,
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
            } else if had_acp_bg {
                messages.push(json!({
                    "method": "thread/status/changed",
                    "params": { "threadId": sid, "status": { "type": "idle" } }
                }));
            }
        }

        Ok(messages)
    }
}
