use super::native_slash::{goal_objective, slash_parts};
use super::prompt_attachments::{prepare_prompt_input, validate_prompt_payload};
use super::session_control::{configure_codex_unload, is_codex_thread_id};
use super::*;

impl<T: NativeTransport> NativeSessionHost<T> {
    pub(crate) fn execute(&mut self, command: &RemoteCommand) -> Result<Value, NativeError> {
        if command.host_generation.as_deref() != Some(&self.generation) {
            return Err(NativeError::rejected("host_generation_mismatch"));
        }
        if matches!(command.command, RemoteAction::Connect { .. }) {
            return self.execute_connect(command, true);
        }
        self.execute_bound_action(command)
    }

    pub(super) fn execute_connect(
        &mut self,
        command: &RemoteCommand,
        enqueue_history: bool,
    ) -> Result<Value, NativeError> {
        let hub_id = &command.hub_session_id;
        let RemoteAction::Connect {
            mode,
            workspace_path,
            provider_session_id,
            model,
            sandbox,
            approval_policy,
            agent_type,
            permission_mode,
            initial_prompt,
        } = &command.command
        else {
            unreachable!()
        };
        if let Some(init) = initial_prompt {
            if *mode == ConnectMode::Preview {
                return Err(NativeError::rejected("invalid_initial_prompt"));
            }
            validate_prompt_payload(&init.text, &init.attachments)?;
            if let Some((name, args)) = slash_parts(&init.text) {
                if name != "goal"
                    || agent_type.as_deref().is_some_and(|kind| kind != "codex")
                    || *mode != ConnectMode::Create
                {
                    return Err(NativeError::rejected("slash_not_supported"));
                }
                let objective = goal_objective(args)
                    .ok_or_else(|| NativeError::rejected("goal_requires_objective"))?;
                if objective.chars().take(4_001).count() > 4_000 {
                    return Err(NativeError::rejected("goal_objective_too_long"));
                }
                if !init.attachments.is_empty() {
                    return Err(NativeError::rejected("goal_attachments_unsupported"));
                }
            }
        }
        {
            let is_codex = provider_session_id
                .as_deref()
                .is_some_and(is_codex_thread_id);
            if is_codex && *mode == ConnectMode::Resume {
                return Err(NativeError::rejected("explicit_control_required"));
            }
            if !is_codex && *mode == ConnectMode::TakeControl {
                return Err(NativeError::rejected("session_control_unsupported"));
            }
            if *mode == ConnectMode::Attach {
                return Err(NativeError::rejected("attach_not_supported"));
            }
            if let Some(existing) = self.sessions.get(hub_id).cloned() {
                if *mode == ConnectMode::Create
                    || provider_session_id.as_ref() != Some(&existing.provider_session_id)
                {
                    return Err(NativeError::rejected("session_already_bound"));
                }
                if *mode != ConnectMode::Preview
                    && existing.execution_state == ExecutionState::ReleasingControl
                {
                    return Err(NativeError::rejected("session_control_releasing"));
                }
                if existing.control_connected && *mode != ConnectMode::Preview {
                    // Already connected to this exact native session; re-enqueue history and context usage idempotently.
                    self.enqueue_session_history_and_usage(&existing, None);
                    return Ok(json!({
                        "binding": existing,
                        "provider_response": {
                            "thread": {
                                "id": existing.provider_session_id,
                                "cwd": existing.workspace_path,
                                "status": { "type": "idle" }
                            }
                        }
                    }));
                }
            }
            let ws_str = workspace_path.to_string_lossy();
            let norm_path = |p: &str| -> String {
                p.trim_start_matches(r"\\?\")
                    .replace('/', "\\")
                    .trim_end_matches('\\')
                    .to_lowercase()
            };
            let ws_norm = norm_path(&ws_str);
            let cwd = self
                .workspaces
                .iter()
                .find(|w| {
                    let w_str = w.to_string_lossy();
                    crate::privacy::workspace_id_for_path(&w_str) == ws_str
                        || (*mode != ConnectMode::Create && norm_path(&w_str) == ws_norm)
                })
                .cloned()
                .or_else(|| {
                    if *mode != ConnectMode::Create {
                        self.discovered_workspaces
                            .get(ws_str.as_ref())
                            .or_else(|| self.discovered_workspaces.get(&ws_norm))
                            .or_else(|| {
                                let clean = ws_str.trim_start_matches(r"\\?\");
                                self.discovered_workspaces.get(clean)
                            })
                            .or_else(|| {
                                let computed_id = crate::privacy::workspace_id_for_path(&ws_str);
                                self.discovered_workspaces.get(&computed_id)
                            })
                            .or_else(|| {
                                self.discovered_workspaces
                                    .values()
                                    .find(|p| norm_path(&p.to_string_lossy()) == ws_norm)
                            })
                            .filter(|p| p.is_dir())
                            .cloned()
                    } else if ws_str.starts_with("ws-") {
                        // Workspaces advertised in `ready.workspaces` via `discovered_workspaces`
                        // are valid opaque IDs for `ConnectMode::Create`; raw paths stay rejected
                        // and forbidden/system/root paths are still blocked below.
                        self.discovered_workspaces
                            .get(ws_str.as_ref())
                            .filter(|p| p.is_dir())
                            .cloned()
                    } else {
                        None
                    }
                })
                .filter(|cwd| cwd.is_dir())
                .ok_or_else(|| NativeError::rejected("workspace_not_authorized"))?;
            let canonical_cwd = dunce::canonicalize(&cwd).unwrap_or_else(|_| cwd.clone());
            if crate::remote_network::is_forbidden_workspace_dir(&canonical_cwd)
                || crate::remote_network::is_forbidden_workspace_dir(&cwd)
            {
                return Err(NativeError::rejected("workspace_path_forbidden"));
            }
            if model.as_ref().is_some_and(|model| model.trim().is_empty()) {
                return Err(NativeError::rejected("invalid_model"));
            }
            let (effective_sandbox, effective_policy) = permission_mode
                .as_deref()
                .and_then(CodexSandbox::for_mode)
                .unwrap_or((*sandbox, *approval_policy));
            let mut params = json!({"cwd": cwd, "sandbox": effective_sandbox, "approvalPolicy": effective_policy,
                "approvalsReviewer": "user"});
            if let Some(model) = model {
                params["model"] = json!(model);
            }
            if let Some(at) = agent_type {
                params["agentType"] = json!(at);
            }
            if let Some(pm) = permission_mode
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                params["permissionMode"] = json!(pm);
            }
            let mut resume_turns = None;
            let response = match mode {
                ConnectMode::Create => {
                    if provider_session_id.is_some() {
                        return Err(NativeError::rejected("create_cannot_set_native_id"));
                    }
                    params["experimentalRawEvents"] = json!(false);
                    if agent_type.as_deref().is_none_or(|kind| kind == "codex") {
                        configure_codex_unload(&mut params);
                    }
                    self.transport.request("thread/start", params)?
                }
                ConnectMode::Resume | ConnectMode::Preview | ConnectMode::TakeControl => {
                    let id = provider_session_id
                        .as_ref()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(|| NativeError::rejected("native_id_required"))?;
                    if self
                        .native_to_hub
                        .get(id)
                        .is_some_and(|bound| bound != hub_id)
                    {
                        return Err(NativeError::rejected("native_session_already_bound"));
                    }
                    // Read does not take control. Never resume a known active thread.
                    let history = self.transport.request(
                        "thread/read",
                        json!({"threadId": id, "includeTurns": !is_codex, "cwd": cwd}),
                    )?;
                    resume_turns = history.get("thread").and_then(|t| t.get("turns")).cloned();
                    let thread = &history["thread"];
                    if thread["id"].as_str() != Some(id) {
                        return Err(NativeError::rejected("native_id_mismatch"));
                    }
                    if *mode != ConnectMode::Preview
                        && !matches!(
                            thread["status"]["type"].as_str(),
                            Some("notLoaded" | "idle")
                        )
                    {
                        return Err(NativeError::rejected("external_session_not_resumable"));
                    }
                    let native_cwd = thread["cwd"]
                        .as_str()
                        .filter(|path| !path.is_empty() && *path != ".");
                    if is_codex && native_cwd.is_none() {
                        return Err(NativeError::rejected("resume_workspace_mismatch"));
                    }
                    if let Some(native_cwd) = native_cwd {
                        let matches = if cfg!(windows) {
                            norm_path(native_cwd) == ws_norm
                                || norm_path(native_cwd) == norm_path(&cwd.to_string_lossy())
                        } else {
                            Path::new(native_cwd) == cwd
                        };
                        if !matches && dunce::canonicalize(native_cwd).ok().as_ref() != Some(&cwd) {
                            return Err(NativeError::rejected("resume_workspace_mismatch"));
                        }
                    }
                    if *mode == ConnectMode::Preview {
                        history
                    } else {
                        params["threadId"] = json!(id);
                        if is_codex {
                            configure_codex_unload(&mut params);
                            params["excludeTurns"] = json!(true);
                        }
                        self.transport.request("thread/resume", params)?
                    }
                }
                ConnectMode::Attach => unreachable!(),
            };
            let id = response["thread"]["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| NativeError::uncertain("provider_missing_native_id"))?
                .to_string();
            if provider_session_id
                .as_ref()
                .is_some_and(|expected| expected != &id)
                || self
                    .native_to_hub
                    .get(&id)
                    .is_some_and(|bound| bound != hub_id)
            {
                return Err(NativeError::uncertain("provider_identity_conflict"));
            }
            let existing = self.sessions.get(hub_id).cloned();
            let had_existing = existing.is_some();
            let preview_of_active_owned_turn = *mode == ConnectMode::Preview
                && existing
                    .as_ref()
                    .is_some_and(|e| e.control_connected && e.current_turn_id.is_some());
            let refreshed_preview_state = if is_codex {
                ExecutionState::Unknown
            } else {
                execution_state(&response["thread"]["status"])
            };
            let binding = if *mode == ConnectMode::Preview {
                match existing {
                    Some(mut prev) => {
                        if !prev.control_connected
                            && prev.execution_state != ExecutionState::ReleasingControl
                        {
                            prev.execution_state = refreshed_preview_state;
                        }
                        prev
                    }
                    None => SessionBinding {
                        hub_session_id: hub_id.clone(),
                        provider_session_id: id.clone(),
                        workspace_path: cwd.clone(),
                        host_generation: self.generation.clone(),
                        control_connected: false,
                        execution_state: refreshed_preview_state,
                        current_turn_id: None,
                    },
                }
            } else {
                SessionBinding {
                    hub_session_id: hub_id.clone(),
                    provider_session_id: id.clone(),
                    workspace_path: cwd.clone(),
                    host_generation: self.generation.clone(),
                    control_connected: true,
                    execution_state: execution_state(&response["thread"]["status"]),
                    current_turn_id: None,
                }
            };
            self.native_to_hub.insert(id.clone(), hub_id.clone());
            self.sessions.insert(hub_id.clone(), binding.clone());
            if *mode == ConnectMode::TakeControl {
                self.control_idle_since
                    .insert(hub_id.clone(), Instant::now());
                self.enqueue_control_change(&binding);
            } else if !is_codex && matches!(mode, ConnectMode::Create | ConnectMode::Resume) {
                self.control_idle_since
                    .insert(hub_id.clone(), Instant::now());
            }
            if *mode == ConnectMode::Create {
                self.newly_created.insert(hub_id.clone());
            }

            let turns_source = response["thread"]["turns"]
                .as_array()
                .filter(|turns| !turns.is_empty())
                .or_else(|| resume_turns.as_ref().and_then(Value::as_array));
            let should_enqueue_history = enqueue_history
                && !preview_of_active_owned_turn
                && (*mode != ConnectMode::Create || turns_source.is_some());

            // Bound provider_response in receipt: IPC frame limit is MAX_DAEMON_FRAME_BYTES (1MB).
            // Retain thread summary (id, cwd, status) and discard large historical turns array.
            let mut sanitized_response = response.clone();
            if let Some(thread_obj) = sanitized_response
                .get_mut("thread")
                .and_then(Value::as_object_mut)
            {
                thread_obj.remove("turns");
            }

            if let Some(init) = initial_prompt {
                // Dispatch `turn/start` BEFORE loading disk transcript history so the
                // Agent begins working immediately, then preserve exact event ordering
                // (`history/snapshot` ahead of the new `userMessage`).
                let effective_model = init.model.as_deref().or(model.as_deref());
                let effective_perm = init
                    .permission_mode
                    .as_deref()
                    .or(permission_mode.as_deref());
                let pre_len = self.pending_historical_events.len();
                match self.dispatch_turn_for_session(
                    hub_id,
                    &command.client_cmd_id,
                    &init.text,
                    init.effort.as_deref(),
                    effective_model,
                    effective_perm,
                    &init.attachments,
                    true,
                ) {
                    Ok(mut turn_result) => {
                        if should_enqueue_history {
                            let new_user_events: Vec<HostEvent> =
                                self.pending_historical_events.drain(pre_len..).collect();
                            self.enqueue_session_history_and_usage(&binding, turns_source);
                            self.pending_historical_events.extend(new_user_events);
                        }
                        let updated_binding = self.sessions.get(hub_id).cloned().unwrap_or(binding);
                        turn_result["binding"] = json!(updated_binding);
                        turn_result["provider_response"] = sanitized_response;
                        return Ok(turn_result);
                    }
                    Err(err) => {
                        if *mode == ConnectMode::Create && !had_existing {
                            self.sessions.remove(hub_id);
                            self.native_to_hub.remove(&id);
                            self.newly_created.remove(hub_id);
                            self.control_idle_since.remove(hub_id);
                        }
                        return Err(err);
                    }
                }
            }

            if should_enqueue_history {
                self.enqueue_session_history_and_usage(&binding, turns_source);
            }

            Ok(json!({"binding": binding, "provider_response": sanitized_response}))
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn dispatch_turn_for_session(
        &mut self,
        hub_id: &str,
        client_cmd_id: &str,
        text: &str,
        effort: Option<&str>,
        model: Option<&str>,
        permission_mode: Option<&str>,
        attachments: &[PromptAttachment],
        emit_user_message: bool,
    ) -> Result<Value, NativeError> {
        let session = self
            .sessions
            .get(hub_id)
            .cloned()
            .ok_or_else(|| NativeError::rejected("session_not_bound"))?;
        if let Some(("goal", args)) = slash_parts(text)
            && is_codex_thread_id(&session.provider_session_id)
        {
            return self.execute_codex_goal(&session, client_cmd_id, text, args);
        }
        if session.current_turn_id.is_some()
            && matches!(
                session.execution_state,
                ExecutionState::Running
                    | ExecutionState::AwaitingPermission
                    | ExecutionState::AwaitingInput
            )
        {
            return Err(NativeError::rejected("session_busy_or_unknown"));
        }
        if !session.workspace_path.is_dir() {
            return Err(NativeError::rejected("workspace_unavailable"));
        }
        let prepared = prepare_prompt_input(hub_id, client_cmd_id, text, attachments)?;
        if let Some(binding) = self.sessions.get_mut(hub_id) {
            binding.current_turn_id = None;
        }
        let is_newly_created = self.newly_created.contains(hub_id);
        let mut input_items = vec![json!({
            "type": "text",
            "text": prepared.effective_text,
            "text_elements": []
        })];
        input_items.extend(prepared.codex_extra_inputs);
        let mut turn_params = json!({
            "threadId": session.provider_session_id,
            "cwd": session.workspace_path.to_string_lossy(),
            "input": input_items
        });
        if !prepared.image_blocks.is_empty() {
            turn_params["imageBlocks"] = json!(prepared.image_blocks);
        }
        if is_newly_created {
            turn_params["sessionExists"] = json!(false);
        }
        if let Some(effort) = effort.map(str::trim).filter(|value| !value.is_empty()) {
            turn_params["effort"] = json!(effort);
        }
        if let Some(model) = model.map(str::trim).filter(|value| !value.is_empty()) {
            turn_params["model"] = json!(model);
        }
        if let Some(mode) = permission_mode
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if is_codex_thread_id(&session.provider_session_id)
                && let Some((sandbox, policy)) = CodexSandbox::for_mode(mode)
            {
                turn_params["approvalPolicy"] = json!(policy);
                turn_params["approvalsReviewer"] = json!("user");
                turn_params["sandboxPolicy"] = sandbox.turn_policy();
            } else {
                turn_params["permissionMode"] = json!(mode);
            }
        }
        let mut result = self
            .transport
            .request("turn/start", turn_params)
            .inspect_err(|error| {
                if error.outcome_unknown {
                    self.newly_created.remove(hub_id);
                    if let Some(binding) = self.sessions.get_mut(hub_id) {
                        binding.execution_state = ExecutionState::Unknown;
                    }
                }
            })?;
        self.newly_created.remove(hub_id);
        let turn_id = result["turn"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| NativeError::uncertain("provider_missing_turn_id"))?
            .to_owned();
        if let Some(since) = self.control_idle_since.get_mut(hub_id) {
            *since = Instant::now();
        }
        let updated_binding = {
            let binding = self.sessions.get_mut(hub_id).expect("binding checked");
            binding.current_turn_id = Some(turn_id.clone());
            binding.execution_state = turn_state(&result["turn"]["status"]);
            binding.clone()
        };
        if (emit_user_message || !prepared.preview_images.is_empty())
            && (!prepared.display_text.trim().is_empty() || !prepared.preview_images.is_empty())
        {
            self.publish_user_message(
                &updated_binding,
                &turn_id,
                &format!("user:{turn_id}"),
                prepared.display_text,
                prepared.preview_images,
            );
        }
        result["binding"] = json!(updated_binding);
        Ok(result)
    }

    fn execute_bound_action(&mut self, command: &RemoteCommand) -> Result<Value, NativeError> {
        let hub_id = &command.hub_session_id;
        let session = self
            .sessions
            .get(hub_id)
            .cloned()
            .ok_or_else(|| NativeError::rejected("session_not_bound"))?;
        if matches!(command.command, RemoteAction::ReleaseControl) {
            return self
                .release_session_control(&session)
                .map(|binding| json!({ "binding": binding }));
        }
        if matches!(command.command, RemoteAction::DetachSession) {
            return self.detach_session(&session);
        }
        if !session.control_connected
            && !matches!(
                command.command,
                RemoteAction::SendPrompt {
                    acquire_control: true,
                    ..
                }
            )
        {
            return Err(NativeError::rejected("session_control_lost"));
        }
        match &command.command {
            RemoteAction::SendPrompt {
                text,
                expected_turn_id,
                acquire_control,
                effort,
                model,
                permission_mode,
                attachments,
            } => {
                validate_prompt_payload(text, attachments)?;
                if let Some(turn) = expected_turn_id {
                    if !session.control_connected
                        || !is_codex_thread_id(&session.provider_session_id)
                        || *acquire_control
                        || effort.is_some()
                        || model.is_some()
                        || permission_mode.is_some()
                    {
                        return Err(NativeError::rejected("steer_not_supported"));
                    }
                    return self.steer_turn(&session, command, turn, text, attachments);
                }
                let mut goal_command = false;
                if let Some((name, _)) = slash_parts(text) {
                    goal_command =
                        name == "goal" && is_codex_thread_id(&session.provider_session_id);
                    if goal_command && !attachments.is_empty() {
                        return Err(NativeError::rejected("goal_attachments_unsupported"));
                    }
                    if !goal_command
                        && !self
                            .transport
                            .supports_native_slash(&session.provider_session_id, name)
                    {
                        return Err(NativeError::rejected("slash_not_supported"));
                    }
                }
                if session.current_turn_id.is_some()
                    && !goal_command
                    && matches!(
                        session.execution_state,
                        ExecutionState::Running
                            | ExecutionState::AwaitingPermission
                            | ExecutionState::AwaitingInput
                    )
                {
                    return Err(NativeError::rejected("session_busy_or_unknown"));
                }
                if !session.workspace_path.is_dir() {
                    return Err(NativeError::rejected("workspace_unavailable"));
                }
                if !session.control_connected && *acquire_control {
                    self.take_control_for_prompt(
                        command,
                        &session,
                        model.clone(),
                        permission_mode.clone(),
                    )?;
                }
                self.dispatch_turn_for_session(
                    hub_id,
                    &command.client_cmd_id,
                    text,
                    effort.as_deref(),
                    model.as_deref(),
                    permission_mode.as_deref(),
                    attachments,
                    false,
                )
            }
            RemoteAction::ResolveApproval {
                approval_id,
                approved,
            } => {
                let approval = self
                    .approvals
                    .get(approval_id)
                    .ok_or_else(|| NativeError::rejected("approval_not_pending"))?;
                if approval.hub_session_id != *hub_id
                    || session.current_turn_id.as_ref() != Some(&approval.turn_id)
                {
                    return Err(NativeError::rejected("approval_session_mismatch"));
                }
                if !approval.supported {
                    return Err(NativeError::rejected("approval_type_not_supported"));
                }
                let decision =
                    PendingApproval::decision(approval.available_decisions.as_deref(), *approved)
                        .ok_or_else(|| NativeError::rejected("approval_decision_not_available"))?;
                self.transport
                    .respond(approval.request_id.clone(), json!({"decision": decision}))?;
                self.approvals.remove(approval_id);
                self.mark_answered(&approval_id.clone());
                // Native notifications, not the act of sending a response, update execution state.
                Ok(json!({"approval_id": approval_id, "response_sent": true}))
            }
            RemoteAction::AnswerQuestion {
                question_id,
                answer,
            } => {
                let question = self
                    .questions
                    .get(question_id)
                    .ok_or_else(|| NativeError::rejected("question_not_pending"))?;
                if question.hub_session_id != *hub_id
                    || session.current_turn_id.as_ref() != Some(&question.turn_id)
                {
                    return Err(NativeError::rejected("question_session_mismatch"));
                }
                // Build provider-specific user-input answer payload:
                // - Codex `item/tool/requestUserInput` expects strictly `{"answers": {qid: {"answers": [...]}}}`.
                // - Claude `AskUserQuestion` expects `answers[question]` as a string (comma-joined for multi-select).
                // - Antigravity daemon & CLI consume `"response"` (string or array) + `"answers"`.
                let scalar_to_string = |v: &Value| -> Option<String> {
                    match v {
                        Value::String(s) => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        Value::Bool(b) => Some(b.to_string()),
                        _ => None,
                    }
                };
                let answer_vec: Vec<Value> = if let Some(arr) = answer.as_array() {
                    arr.iter()
                        .filter_map(|v| scalar_to_string(v).map(Value::String))
                        .collect()
                } else if let Some(s) = scalar_to_string(answer) {
                    vec![Value::String(s)]
                } else {
                    vec![answer.clone()]
                };
                let mut answers_map = serde_json::Map::new();
                let response_payload = if let Some(ref qid) = question.codex_question_id
                    && !qid.is_empty()
                {
                    answers_map.insert(qid.clone(), json!({ "answers": answer_vec }));
                    json!({ "answers": answers_map })
                } else {
                    let answer_str = if let Some(arr) = answer.as_array() {
                        Value::String(
                            arr.iter()
                                .filter_map(scalar_to_string)
                                .collect::<Vec<_>>()
                                .join(", "),
                        )
                    } else if let Some(s) = scalar_to_string(answer) {
                        Value::String(s)
                    } else {
                        answer.clone()
                    };
                    answers_map.insert(question.prompt.clone(), answer_str);
                    json!({
                        "answers": answers_map,
                        "response": answer
                    })
                };
                self.transport
                    .respond(question.request_id.clone(), response_payload)?;
                self.questions.remove(question_id);
                self.mark_answered(&question_id.clone());
                Ok(json!({"question_id": question_id, "response_sent": true}))
            }
            RemoteAction::SetArchived { archived } => {
                if session.current_turn_id.is_some()
                    && matches!(
                        session.execution_state,
                        ExecutionState::Running
                            | ExecutionState::AwaitingPermission
                            | ExecutionState::AwaitingInput
                    )
                {
                    return Err(NativeError::rejected("session_busy_or_unknown"));
                }
                self.transport.request(
                    if *archived {
                        "thread/archive"
                    } else {
                        "thread/unarchive"
                    },
                    json!({"threadId": session.provider_session_id}),
                )
            }
            RemoteAction::Interrupt => {
                if let Some(ref turn_id) = session.current_turn_id {
                    match self.transport.request(
                        "turn/interrupt",
                        json!({"threadId": session.provider_session_id, "turnId": turn_id}),
                    ) {
                        Ok(value) => {
                            self.stop_codex_commands(&session.provider_session_id, turn_id)?;
                            Ok(value)
                        }
                        Err(err)
                            if !err.outcome_unknown
                                && is_already_finished_interrupt_error(&err.code) =>
                        {
                            if let Some(binding) = self.sessions.get_mut(hub_id)
                                && binding.current_turn_id.as_deref() == Some(turn_id.as_str())
                            {
                                binding.current_turn_id = None;
                                binding.execution_state = ExecutionState::Idle;
                            }
                            self.approvals
                                .retain(|_, approval| approval.hub_session_id != *hub_id);
                            self.questions.retain(|_, q| q.hub_session_id != *hub_id);
                            Ok(json!({"ok": true, "already_completed": true}))
                        }
                        Err(err) => Err(err),
                    }
                } else {
                    let _ = self.transport.request(
                        "turn/interrupt",
                        json!({"threadId": session.provider_session_id}),
                    );
                    if let Some(binding) = self.sessions.get_mut(hub_id) {
                        binding.current_turn_id = None;
                        binding.execution_state = ExecutionState::Idle;
                    }
                    self.approvals
                        .retain(|_, approval| approval.hub_session_id != *hub_id);
                    self.questions.retain(|_, q| q.hub_session_id != *hub_id);
                    Ok(json!({"ok": true, "interrupted": true}))
                }
            }
            RemoteAction::Connect { .. }
            | RemoteAction::ReleaseControl
            | RemoteAction::DetachSession => unreachable!(),
        }
    }
}

fn is_already_finished_interrupt_error(code: &str) -> bool {
    let lower = code.to_ascii_lowercase();
    lower.contains("no active turn")
        || lower.contains("turn not found")
        || lower.contains("turn_not_found")
        || lower.contains("already completed")
        || lower.contains("already finished")
        || lower.contains("not running")
        || lower.contains("not in progress")
        || lower.contains("no turn")
        || lower.contains("turn_not_active")
        || lower.contains("invalid turn")
}
