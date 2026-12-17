use super::*;

pub(super) fn slash_parts(text: &str) -> Option<(&str, &str)> {
    let mut parts = text
        .trim()
        .strip_prefix('/')?
        .splitn(2, char::is_whitespace);
    Some((parts.next()?, parts.next().unwrap_or("").trim_start()))
}

pub(super) fn goal_objective(args: &str) -> Option<&str> {
    let command = args.split_whitespace().next()?;
    if matches!(command, "pause" | "resume" | "clear" | "edit") {
        None
    } else {
        Some(args)
    }
}

impl<T: NativeTransport> NativeSessionHost<T> {
    pub(super) fn execute_codex_goal(
        &mut self,
        binding: &SessionBinding,
        client_cmd_id: &str,
        text: &str,
        args: &str,
    ) -> Result<Value, NativeError> {
        let mut params = json!({"threadId": binding.provider_session_id});
        let method = if let Some(objective) = goal_objective(args) {
            params["objective"] = json!(objective);
            params["status"] = json!("active");
            "thread/goal/set"
        } else {
            match args {
                "" => "thread/goal/get",
                "clear" => "thread/goal/clear",
                "pause" | "resume" => {
                    params["status"] = json!(if args == "pause" { "paused" } else { "active" });
                    "thread/goal/set"
                }
                _ => {
                    let objective = args
                        .strip_prefix("edit")
                        .filter(|rest| rest.starts_with(char::is_whitespace))
                        .map(str::trim)
                        .filter(|rest| !rest.is_empty())
                        .ok_or_else(|| NativeError::rejected("invalid_goal_command"))?;
                    params["objective"] = json!(objective);
                    "thread/goal/set"
                }
            }
        };
        if params["objective"]
            .as_str()
            .is_some_and(|objective| objective.chars().take(4_001).count() > 4_000)
        {
            return Err(NativeError::rejected("goal_objective_too_long"));
        }
        let result = self.transport.request(method, params)?;
        let reply =
            if let Some(objective) = result.pointer("/goal/objective").and_then(Value::as_str) {
                let status = result.pointer("/goal/status").and_then(Value::as_str);
                let label = match status {
                    Some("active") => "进行中",
                    Some("paused") => "已暂停",
                    Some("complete") => "已完成",
                    Some("budgetLimited" | "usageLimited") => "额度已用尽",
                    _ => "当前目标",
                };
                format!("Codex 目标 · {label}\n\n{objective}")
            } else if result["cleared"].as_bool() == Some(true) {
                "已清除 Codex 目标".to_string()
            } else {
                "当前会话没有 Codex 目标".to_string()
            };
        for (kind, content) in [("userMessage", text), ("agentMessage", reply.as_str())] {
            self.pending_historical_events.push_back(HostEvent {
                event_id: uuid::Uuid::new_v4().to_string(),
                host_generation: self.generation.clone(),
                hub_session_id: Some(binding.hub_session_id.clone()),
                provider_session_id: Some(binding.provider_session_id.clone()),
                kind: "item/completed".into(),
                raw: json!({"params": {"item": {
                    "id": format!("goal:{client_cmd_id}:{kind}"),
                    "type": kind,
                    "text": content,
                }}}),
                binding: Some(binding.clone()),
                approval_id: None,
                approval: None,
                question_id: None,
                question: None,
            });
        }
        Ok(json!({"binding": binding}))
    }
}
