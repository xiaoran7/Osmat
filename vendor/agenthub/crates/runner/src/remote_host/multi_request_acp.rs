use super::*;

impl MultiProviderTransport {
    pub(crate) fn handle_acp_request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, NativeError> {
        match method {
            "thread/read" => {
                let session_id = params["threadId"].as_str().unwrap_or("");
                let raw_session_id = session_id.strip_prefix("acp_").unwrap_or(session_id);
                let exists = !raw_session_id.is_empty()
                    && (self.acp_servers.contains_key(session_id)
                        || self.acp_active_turns.contains_key(session_id)
                        || self.acp_cached_cwds.contains_key(session_id));
                if !exists {
                    return Err(NativeError::rejected("native_session_not_found"));
                }
                let cwd = self
                    .acp_cached_cwds
                    .get(session_id)
                    .cloned()
                    .unwrap_or_else(|| PathBuf::from("."));
                let status = if self.acp_active_turns.contains_key(session_id) {
                    json!({ "type": "running" })
                } else {
                    json!({ "type": "idle" })
                };
                Ok(json!({
                    "thread": {
                        "id": session_id,
                        "cwd": cwd.to_string_lossy(),
                        "provider": "acp",
                        "agent_name": "acp",
                        "status": status,
                        "name": session_id
                    }
                }))
            }
            "thread/resume" => {
                let session_id = params["threadId"].as_str().unwrap_or("");
                let raw_session_id = session_id.strip_prefix("acp_").unwrap_or(session_id);
                let exists = !raw_session_id.is_empty()
                    && (self.acp_servers.contains_key(session_id)
                        || self.acp_active_turns.contains_key(session_id)
                        || self.acp_cached_cwds.contains_key(session_id));
                if !exists {
                    return Err(NativeError::rejected("native_session_not_found"));
                }
                let cwd = self
                    .acp_cached_cwds
                    .get(session_id)
                    .cloned()
                    .unwrap_or_else(|| PathBuf::from("."));
                // Keep `thread/resume` side-effect free: do not eagerly spawn an ACP server or
                // invoke `session/load` just from inspecting a session. `turn/start` lazily loads
                // the ACP runtime only when the user actually sends a prompt.
                let status = if self.acp_active_turns.contains_key(session_id) {
                    json!({ "type": "running" })
                } else {
                    json!({ "type": "idle" })
                };
                Ok(json!({
                    "thread": {
                        "id": session_id,
                        "cwd": cwd.to_string_lossy(),
                        "provider": "acp",
                        "agent_name": "acp",
                        "status": status
                    }
                }))
            }
            "turn/start" => {
                let session_id = params["threadId"].as_str().unwrap_or("");
                let raw_session_id = session_id.strip_prefix("acp_").unwrap_or(session_id);
                if !self.acp_servers.contains_key(session_id)
                    && let Some(cwd) = self.acp_cached_cwds.get(session_id).cloned()
                {
                    let binary_path = crate::collectors::discover_acp_binary()
                        .ok_or_else(|| NativeError::rejected("acp_binary_not_found"))?;
                    let mut server =
                        AcpAppServer::start(&binary_path, &[], Duration::from_secs(20))
                            .map_err(|e| NativeError::rejected(format!("acp_start_failed: {e}")))?;
                    let cwd_opt = (!cwd.as_os_str().is_empty() && cwd != Path::new("."))
                        .then_some(cwd.as_path());
                    server
                        .session_load_with_cwd(raw_session_id, cwd_opt)
                        .map_err(|e| NativeError::rejected(format!("acp_resume_failed: {e}")))?;
                    self.acp_servers.insert(session_id.to_string(), server);
                }
                let text = params["input"]
                    .as_array()
                    .and_then(|arr| arr.iter().find_map(|item| item["text"].as_str()))
                    .unwrap_or("");
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let permission_mode = params
                    .get("permissionMode")
                    .or_else(|| params.get("approvalPolicy"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let effort = params
                    .get("effort")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let image_blocks: Vec<Value> = params
                    .get("imageBlocks")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let turn_id = format!("turn_{}", uuid::Uuid::new_v4());

                let send_res = {
                    let server = self
                        .acp_servers
                        .get_mut(session_id)
                        .ok_or_else(|| NativeError::rejected("acp_session_not_found"))?;
                    if let Some(m) = model {
                        let _ = server.set_session_model(raw_session_id, m);
                    }
                    if let Some(pm) = permission_mode {
                        let _ = server.set_session_mode(raw_session_id, pm);
                    }
                    server.send_tracked_prompt_full(
                        raw_session_id,
                        text,
                        &turn_id,
                        model,
                        permission_mode,
                        effort,
                        &image_blocks,
                    )
                };
                if let Err(e) = send_res {
                    self.acp_servers.remove(session_id);
                    self.acp_active_turns.remove(session_id);
                    return Err(NativeError::rejected(format!("acp_send_failed: {}", e)));
                }

                self.acp_active_turns
                    .insert(session_id.to_string(), turn_id.clone());
                self.acp_buffered_events.push_back(json!({
                    "method": "turn/started",
                    "params": {
                        "threadId": session_id,
                        "turn": {
                            "id": turn_id.clone(),
                            "status": { "type": "inProgress" }
                        }
                    }
                }));

                Ok(json!({
                    "turn": {
                        "id": turn_id,
                        "status": { "type": "inProgress" }
                    }
                }))
            }
            "turn/interrupt" => {
                let session_id = params["threadId"].as_str().unwrap_or("");
                if let Some(req_turn_id) = params
                    .get("turnId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    match self.acp_active_turns.get(session_id).map(String::as_str) {
                        None => return Ok(json!({"ok": true, "already_completed": true})),
                        Some(active) if active != req_turn_id => {
                            return Ok(json!({"ok": true, "stale_turn": true}));
                        }
                        Some(_) => {}
                    }
                }
                let raw_session_id = session_id.strip_prefix("acp_").unwrap_or(session_id);
                let has_server = if let Some(server) = self.acp_servers.get_mut(session_id) {
                    let _ = server.session_cancel(raw_session_id);
                    true
                } else {
                    false
                };
                if !has_server {
                    self.acp_active_turns.remove(session_id);
                }
                Ok(json!({"ok": true}))
            }
            "thread/unsubscribe" => {
                let session_id = params["threadId"].as_str().unwrap_or("");
                self.acp_servers.remove(session_id);
                self.acp_session_plugins.remove(session_id);
                self.acp_active_turns.remove(session_id);
                self.acp_pending_requests
                    .retain_values(|owner| owner != session_id);
                Ok(json!({ "status": "notLoaded" }))
            }
            "thread/archive" | "thread/unarchive" => Ok(json!({"ok": true})),
            _ => Err(NativeError::rejected(format!(
                "unsupported_acp_method:{method}"
            ))),
        }
    }
}
