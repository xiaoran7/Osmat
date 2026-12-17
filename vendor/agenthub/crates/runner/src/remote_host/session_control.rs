use super::*;

const BORROWED_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MANAGED_PROCESS_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const RELEASE_RECHECK_DELAY: Duration = Duration::from_secs(5);
const MAX_RELEASE_RECHECKS: u8 = 15;
const MAX_RELEASE_RECHECK_DURATION: Duration = Duration::from_secs(30);

pub(super) fn managed_process_idle_timeout(setting: Option<&str>) -> Option<Duration> {
    match setting.and_then(|value| value.trim().parse::<u64>().ok()) {
        Some(0) => None,
        Some(seconds @ 1..=86_400) => Some(Duration::from_secs(seconds)),
        _ => Some(MANAGED_PROCESS_IDLE_TIMEOUT),
    }
}

pub(super) fn is_codex_thread_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok()
}

pub(super) fn configure_codex_unload(params: &mut Value) {
    params["config"] = json!({ "thread_unload_delay_secs": 1 });
}

impl<T: NativeTransport> NativeSessionHost<T> {
    pub(super) fn reconcile_codex_transport_loss(&mut self) -> bool {
        if !self.transport.take_codex_transport_loss() {
            return false;
        }
        self.codex_commands.clear();
        let mut changed = Vec::new();
        for binding in self.sessions.values_mut().filter(|binding| {
            is_codex_thread_id(&binding.provider_session_id)
                && (binding.control_connected
                    || binding.execution_state == ExecutionState::ReleasingControl)
        }) {
            let hub_id = &binding.hub_session_id;
            self.control_idle_since.remove(hub_id);
            self.control_release_checks.remove(hub_id);
            self.newly_created.remove(hub_id);
            self.approvals
                .retain(|_, pending| &pending.hub_session_id != hub_id);
            self.questions
                .retain(|_, pending| &pending.hub_session_id != hub_id);
            binding.control_connected = false;
            binding.current_turn_id = None;
            binding.execution_state = ExecutionState::Unknown;
            changed.push(binding.clone());
        }
        for binding in changed {
            self.enqueue_control_change(&binding);
        }
        true
    }

    pub(super) fn take_control_for_prompt(
        &mut self,
        command: &RemoteCommand,
        binding: &SessionBinding,
        model: Option<String>,
        permission_mode: Option<String>,
    ) -> Result<(), NativeError> {
        let is_codex = is_codex_thread_id(&binding.provider_session_id);
        let mut acquisition = command.clone();
        acquisition.command = RemoteAction::Connect {
            mode: if is_codex {
                ConnectMode::TakeControl
            } else {
                ConnectMode::Resume
            },
            workspace_path: binding.workspace_path.clone(),
            provider_session_id: Some(binding.provider_session_id.clone()),
            model,
            sandbox: if is_codex {
                CodexSandbox::ReadOnly
            } else {
                CodexSandbox::WorkspaceWrite
            },
            approval_policy: CodexApprovalPolicy::OnRequest,
            agent_type: None,
            permission_mode,
            initial_prompt: None,
        };
        self.execute_connect(&acquisition, false)?;
        Ok(())
    }

    /// Releases live runtime control (Codex exclusive writer or long-lived
    /// non-Codex child process) while keeping the session binding available for
    /// read-only viewing and seamless resume on the next prompt.
    pub(super) fn release_session_control(
        &mut self,
        binding: &SessionBinding,
    ) -> Result<SessionBinding, NativeError> {
        if is_codex_thread_id(&binding.provider_session_id) {
            return self.release_codex_control(binding);
        }
        if !binding.control_connected {
            return Ok(binding.clone());
        }
        if !self.can_release(binding) {
            return Err(NativeError::rejected("session_busy_or_unknown"));
        }
        self.transport.request(
            "thread/unsubscribe",
            json!({ "threadId": binding.provider_session_id }),
        )?;
        self.newly_created.remove(&binding.hub_session_id);
        Ok(self.record_codex_release(
            &binding.hub_session_id,
            ExecutionState::Unknown,
            Instant::now(),
        ))
    }

    /// Gracefully releases any live runtime control / child process and unbinds
    /// the session from AgentHub's active managed registry so it returns cleanly
    /// to native discovery history without deleting on-disk provider transcripts.
    pub(super) fn detach_session(
        &mut self,
        binding: &SessionBinding,
    ) -> Result<Value, NativeError> {
        if binding.current_turn_id.is_some()
            || matches!(
                binding.execution_state,
                ExecutionState::Running
                    | ExecutionState::AwaitingPermission
                    | ExecutionState::AwaitingInput
            )
        {
            return Err(NativeError::rejected("session_busy_or_unknown"));
        }
        if binding.control_connected {
            let _ = self.transport.request(
                "thread/unsubscribe",
                json!({ "threadId": binding.provider_session_id }),
            );
        }
        let hub_id = binding.hub_session_id.clone();
        let native_id = binding.provider_session_id.clone();
        self.sessions.remove(&hub_id);
        self.native_to_hub.remove(&native_id);
        self.control_idle_since.remove(&hub_id);
        self.control_release_checks.remove(&hub_id);
        self.newly_created.remove(&hub_id);
        self.approvals
            .retain(|_, approval| approval.hub_session_id != hub_id);
        self.questions.retain(|_, q| q.hub_session_id != hub_id);
        self.live_mirror.remove_session(&hub_id);
        self.pending_historical_events.push_back(HostEvent {
            event_id: uuid::Uuid::new_v4().to_string(),
            host_generation: self.generation.clone(),
            binding: None,
            hub_session_id: Some(hub_id),
            provider_session_id: Some(native_id),
            kind: "session_detached".into(),
            raw: json!({}),
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        });
        Ok(json!({ "detached": true }))
    }

    pub(super) fn release_codex_control(
        &mut self,
        binding: &SessionBinding,
    ) -> Result<SessionBinding, NativeError> {
        if !is_codex_thread_id(&binding.provider_session_id) {
            return Err(NativeError::rejected("session_control_unsupported"));
        }
        if !binding.control_connected {
            return Ok(binding.clone());
        }
        if !self.can_release(binding) {
            return Err(NativeError::rejected("session_busy_or_unknown"));
        }
        if self.newly_created.contains(&binding.hub_session_id) {
            if !self
                .transport
                .persist_empty_codex_thread(&binding.provider_session_id)
            {
                return Err(NativeError::rejected("session_not_started"));
            }
            self.newly_created.remove(&binding.hub_session_id);
        }
        let state = self.request_codex_release(binding)?;
        Ok(self.record_codex_release(&binding.hub_session_id, state, Instant::now()))
    }

    pub(super) fn recheck_codex_release(&mut self, now: Instant) {
        let Some((id, attempts, started_at)) = self
            .control_release_checks
            .iter()
            .find(|(_, (due, _, _))| *due <= now)
            .map(|(id, (_, attempts, started_at))| (id.clone(), *attempts, *started_at))
        else {
            return;
        };
        let Some(binding) = self.sessions.get(&id).cloned() else {
            self.control_release_checks.remove(&id);
            return;
        };
        match self.request_codex_release(&binding) {
            Ok(ExecutionState::Unknown) => {
                self.record_codex_release(&id, ExecutionState::Unknown, now);
            }
            Err(ref error)
                if matches!(
                    error.code.as_str(),
                    "provider_not_available" | "codex_provider_lost"
                ) =>
            {
                self.record_codex_release(&id, ExecutionState::Unknown, now);
            }
            _ => {
                let next_attempts = attempts.saturating_add(1);
                if next_attempts >= MAX_RELEASE_RECHECKS
                    || now.saturating_duration_since(started_at) >= MAX_RELEASE_RECHECK_DURATION
                {
                    self.record_codex_release(&id, ExecutionState::Unknown, now);
                } else {
                    self.control_release_checks
                        .insert(id, (now + RELEASE_RECHECK_DELAY, next_attempts, started_at));
                }
            }
        }
    }

    fn request_codex_release(
        &mut self,
        binding: &SessionBinding,
    ) -> Result<ExecutionState, NativeError> {
        match self.transport.request(
            "thread/unsubscribe",
            json!({ "threadId": binding.provider_session_id }),
        ) {
            Ok(response) => match response["status"].as_str() {
                Some("notLoaded") => Ok(ExecutionState::Unknown),
                Some("unsubscribed" | "notSubscribed") if self.transport.codex_is_shared() => {
                    Ok(ExecutionState::Unknown)
                }
                _ => Ok(ExecutionState::ReleasingControl),
            },
            Err(error) if error.outcome_unknown => Ok(ExecutionState::ReleasingControl),
            Err(error) => Err(error),
        }
    }

    fn record_codex_release(
        &mut self,
        id: &str,
        state: ExecutionState,
        now: Instant,
    ) -> SessionBinding {
        self.control_idle_since.remove(id);
        if state == ExecutionState::ReleasingControl {
            self.control_release_checks
                .insert(id.into(), (now + RELEASE_RECHECK_DELAY, 0, now));
        } else {
            self.control_release_checks.remove(id);
        }
        let current = self.sessions.get_mut(id).expect("binding checked");
        current.control_connected = false;
        current.execution_state = state;
        let updated = current.clone();
        self.enqueue_control_change(&updated);
        updated
    }

    pub(super) fn release_idle_control(&mut self, now: Instant) {
        let due: Vec<_> = self
            .control_idle_since
            .iter()
            .filter_map(|(id, since)| {
                let binding = self.sessions.get(id)?;
                let timeout = if is_codex_thread_id(&binding.provider_session_id)
                    && !self.newly_created.contains(id)
                {
                    BORROWED_IDLE_TIMEOUT
                } else {
                    self.managed_process_idle_timeout?
                };
                (now.saturating_duration_since(*since) >= timeout && self.can_release(binding))
                    .then(|| binding.clone())
            })
            .collect();
        for binding in due {
            if self.release_session_control(&binding).is_err() {
                self.control_idle_since.insert(binding.hub_session_id, now);
            }
        }
    }

    pub(super) fn reclaim_idle_codex(&mut self, now: Instant) {
        if let Some(timeout) = self.managed_process_idle_timeout
            && !self.sessions.values().any(|binding| {
                is_codex_thread_id(&binding.provider_session_id)
                    && (binding.control_connected
                        || binding.execution_state == ExecutionState::ReleasingControl)
            })
        {
            self.transport.reclaim_idle_codex(now, timeout);
        }
    }

    fn can_release(&self, binding: &SessionBinding) -> bool {
        binding.control_connected
            && binding.current_turn_id.is_none()
            && matches!(
                binding.execution_state,
                ExecutionState::Idle | ExecutionState::Completed | ExecutionState::Error
            )
            && !self
                .approvals
                .values()
                .any(|item| item.hub_session_id == binding.hub_session_id)
            && !self
                .questions
                .values()
                .any(|item| item.hub_session_id == binding.hub_session_id)
    }

    pub(super) fn enqueue_control_change(&mut self, binding: &SessionBinding) {
        self.pending_historical_events.push_front(HostEvent {
            event_id: uuid::Uuid::new_v4().to_string(),
            host_generation: self.generation.clone(),
            hub_session_id: Some(binding.hub_session_id.clone()),
            provider_session_id: Some(binding.provider_session_id.clone()),
            binding: Some(binding.clone()),
            kind: "session_control_changed".into(),
            raw: json!({ "method": "session_control_changed" }),
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct ReleaseTransport {
        released: Vec<String>,
        lose_first_response: bool,
        persist_empty: bool,
        persisted: Vec<String>,
    }

    impl NativeTransport for ReleaseTransport {
        fn request(&mut self, method: &str, params: Value) -> Result<Value, NativeError> {
            assert_eq!(method, "thread/unsubscribe");
            self.released
                .push(params["threadId"].as_str().unwrap().to_owned());
            if self.lose_first_response {
                if self.released.len() == 1 {
                    return Err(NativeError::uncertain("provider_transport_lost"));
                }
                return Ok(json!({ "status": "notLoaded" }));
            }
            Ok(json!({ "status": "unsubscribed" }))
        }
        fn respond(&mut self, _: Value, _: Value) -> Result<(), NativeError> {
            unreachable!()
        }
        fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
            Ok(Vec::new())
        }
        fn persist_empty_codex_thread(&mut self, thread_id: &str) -> bool {
            if self.persist_empty {
                self.persisted.push(thread_id.to_owned());
            }
            self.persist_empty
        }
    }

    #[test]
    fn idle_return_never_unsubscribes_a_running_or_waiting_session() {
        let dir = tempfile::tempdir().unwrap();
        let mut host =
            NativeSessionHost::new(ReleaseTransport::default(), vec![dir.path().to_owned()])
                .unwrap();
        let start = Instant::now();
        for (id, state) in [
            ("idle", ExecutionState::Idle),
            ("running", ExecutionState::Running),
            ("approval", ExecutionState::AwaitingPermission),
            ("question", ExecutionState::AwaitingInput),
        ] {
            let native_id = uuid::Uuid::new_v4().to_string();
            host.control_idle_since.insert(id.into(), start);
            host.sessions.insert(
                id.into(),
                SessionBinding {
                    hub_session_id: id.into(),
                    provider_session_id: native_id,
                    workspace_path: dir.path().to_owned(),
                    host_generation: host.generation().to_owned(),
                    control_connected: true,
                    execution_state: state,
                    current_turn_id: None,
                },
            );
        }
        host.release_idle_control(start + BORROWED_IDLE_TIMEOUT - Duration::from_secs(1));
        assert!(host.transport.released.is_empty());
        host.release_idle_control(start + BORROWED_IDLE_TIMEOUT);
        assert_eq!(
            host.transport.released,
            [host.sessions["idle"].provider_session_id.clone()]
        );
        assert_eq!(
            host.sessions["idle"].execution_state,
            ExecutionState::ReleasingControl
        );
        assert!(host.sessions["running"].control_connected);
        assert!(host.sessions["approval"].control_connected);
        assert!(host.sessions["question"].control_connected);
    }
    #[test]
    fn a_lost_release_reply_keeps_control_disconnected_until_native_confirmation() {
        let dir = tempfile::tempdir().unwrap();
        let transport = ReleaseTransport {
            lose_first_response: true,
            ..ReleaseTransport::default()
        };
        let mut host = NativeSessionHost::new(transport, vec![dir.path().to_owned()]).unwrap();
        let binding = SessionBinding {
            hub_session_id: "hub".into(),
            provider_session_id: uuid::Uuid::new_v4().to_string(),
            workspace_path: dir.path().to_owned(),
            host_generation: host.generation().to_owned(),
            control_connected: true,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
        };
        host.sessions.insert("hub".into(), binding.clone());
        host.newly_created.insert("hub".into());
        assert_eq!(
            host.release_codex_control(&binding).unwrap_err().code,
            "session_not_started"
        );
        assert!(host.transport.released.is_empty());
        host.newly_created.remove("hub");
        let pending = host.release_codex_control(&binding).unwrap();
        assert_eq!(pending.execution_state, ExecutionState::ReleasingControl);
        assert!(!pending.control_connected);
        host.recheck_codex_release(Instant::now() + RELEASE_RECHECK_DELAY);
        assert_eq!(
            host.sessions["hub"].execution_state,
            ExecutionState::Unknown
        );
        assert!(host.control_release_checks.is_empty());
    }

    #[test]
    fn empty_codex_stays_available_until_saved_at_the_managed_idle_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let transport = ReleaseTransport {
            persist_empty: true,
            ..ReleaseTransport::default()
        };
        let mut host = NativeSessionHost::new(transport, vec![dir.path().to_owned()]).unwrap();
        let now = Instant::now();
        let thread_id = uuid::Uuid::new_v4().to_string();
        let binding = SessionBinding {
            hub_session_id: "empty".into(),
            provider_session_id: thread_id.clone(),
            workspace_path: dir.path().to_owned(),
            host_generation: host.generation().to_owned(),
            control_connected: true,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
        };
        host.sessions.insert("empty".into(), binding);
        host.newly_created.insert("empty".into());
        host.control_idle_since.insert("empty".into(), now);
        host.set_managed_process_idle_timeout(Some("0"));
        host.release_idle_control(now + MANAGED_PROCESS_IDLE_TIMEOUT);
        host.set_managed_process_idle_timeout(None);
        host.release_idle_control(now + BORROWED_IDLE_TIMEOUT);
        assert!(host.transport.persisted.is_empty());
        assert!(host.transport.released.is_empty());
        host.release_idle_control(now + MANAGED_PROCESS_IDLE_TIMEOUT);
        assert_eq!(host.transport.persisted, host.transport.released);
        assert_eq!(host.transport.released, [thread_id]);
        assert!(!host.sessions["empty"].control_connected);
    }

    #[test]
    fn recheck_codex_release_converges_on_provider_not_available_and_retry_cap() {
        struct UnavailableTransport;
        impl NativeTransport for UnavailableTransport {
            fn request(&mut self, _method: &str, _params: Value) -> Result<Value, NativeError> {
                Err(NativeError::rejected("provider_not_available"))
            }
            fn respond(&mut self, _: Value, _: Value) -> Result<(), NativeError> {
                unreachable!()
            }
            fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
                Ok(Vec::new())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let mut host =
            NativeSessionHost::new(UnavailableTransport, vec![dir.path().to_owned()]).unwrap();
        let now = Instant::now();
        host.sessions.insert(
            "hub".into(),
            SessionBinding {
                hub_session_id: "hub".into(),
                provider_session_id: uuid::Uuid::new_v4().to_string(),
                workspace_path: dir.path().to_owned(),
                host_generation: host.generation().to_owned(),
                control_connected: false,
                execution_state: ExecutionState::ReleasingControl,
                current_turn_id: None,
            },
        );
        host.control_release_checks
            .insert("hub".into(), (now, 0, now));
        host.recheck_codex_release(now);
        assert_eq!(
            host.sessions["hub"].execution_state,
            ExecutionState::Unknown
        );
        assert!(host.control_release_checks.is_empty());

        // Also converge when retries hit MAX_RELEASE_RECHECK_DURATION.
        let mut stuck_host =
            NativeSessionHost::new(ReleaseTransport::default(), vec![dir.path().to_owned()])
                .unwrap();
        stuck_host.sessions.insert(
            "hub".into(),
            SessionBinding {
                hub_session_id: "hub".into(),
                provider_session_id: uuid::Uuid::new_v4().to_string(),
                workspace_path: dir.path().to_owned(),
                host_generation: stuck_host.generation().to_owned(),
                control_connected: false,
                execution_state: ExecutionState::ReleasingControl,
                current_turn_id: None,
            },
        );
        stuck_host
            .control_release_checks
            .insert("hub".into(), (now, 0, now));
        stuck_host.recheck_codex_release(now + MAX_RELEASE_RECHECK_DURATION);
        assert_eq!(
            stuck_host.sessions["hub"].execution_state,
            ExecutionState::Unknown
        );
        assert!(stuck_host.control_release_checks.is_empty());
    }

    #[test]
    fn take_control_for_prompt_resumes_non_codex_sessions_without_take_control_rejection() {
        #[derive(Default)]
        struct ResumeTransport {
            methods: Vec<String>,
        }
        impl NativeTransport for ResumeTransport {
            fn request(&mut self, method: &str, params: Value) -> Result<Value, NativeError> {
                self.methods.push(method.to_owned());
                let thread_id = params["threadId"].as_str().unwrap_or_default();
                let cwd = params["cwd"].as_str().unwrap_or(".");
                match method {
                    "thread/read" | "thread/resume" => Ok(json!({
                        "thread": {
                            "id": thread_id,
                            "cwd": cwd,
                            "status": { "type": "idle" }
                        }
                    })),
                    _ => Err(NativeError::rejected("unexpected_method")),
                }
            }
            fn respond(&mut self, _: Value, _: Value) -> Result<(), NativeError> {
                unreachable!()
            }
            fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
                Ok(Vec::new())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let transport = ResumeTransport::default();
        let mut host = NativeSessionHost::new(transport, vec![dir.path().to_owned()]).unwrap();
        let binding = SessionBinding {
            hub_session_id: "hub-ag".into(),
            provider_session_id: "antigravity_11111111-2222-3333-4444-555555555555".into(),
            workspace_path: dir.path().to_path_buf(),
            host_generation: host.generation().to_owned(),
            control_connected: false,
            execution_state: ExecutionState::Unknown,
            current_turn_id: None,
        };
        host.restore_detached(vec![binding.clone()]);
        let cmd = RemoteCommand {
            client_cmd_id: "cmd-resume-ag".into(),
            hub_session_id: "hub-ag".into(),
            host_generation: Some(host.generation().to_owned()),
            command: RemoteAction::SendPrompt {
                text: "continue".into(),
                effort: None,
                acquire_control: true,
                expected_turn_id: None,
                model: None,
                permission_mode: None,
                attachments: Vec::new(),
            },
        };
        host.take_control_for_prompt(&cmd, &binding, None, None)
            .expect("non-Codex detached session should resume seamlessly");
        assert!(host.sessions["hub-ag"].control_connected);
        assert_eq!(host.transport.methods, vec!["thread/read", "thread/resume"]);
    }

    #[test]
    fn managed_release_honors_disabled_and_configured_timeouts_and_requires_confirmation() {
        let dir = tempfile::tempdir().unwrap();
        let mut host = NativeSessionHost::new(
            ReleaseTransport {
                lose_first_response: true,
                ..ReleaseTransport::default()
            },
            vec![dir.path().to_owned()],
        )
        .unwrap();
        let start = Instant::now();
        let hub_id = "managed-qa";
        let binding = SessionBinding {
            hub_session_id: hub_id.into(),
            provider_session_id: "claude_test".into(),
            workspace_path: dir.path().to_owned(),
            host_generation: host.generation().to_owned(),
            control_connected: true,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
        };
        host.sessions.insert(hub_id.into(), binding);
        host.control_idle_since.insert(hub_id.into(), start);

        host.set_managed_process_idle_timeout(Some("0"));
        host.release_idle_control(start + MANAGED_PROCESS_IDLE_TIMEOUT);
        assert!(host.transport.released.is_empty());
        host.set_managed_process_idle_timeout(Some("300"));
        host.release_idle_control(start + Duration::from_secs(299));
        assert!(host.transport.released.is_empty());

        host.release_idle_control(start + Duration::from_secs(300));
        assert_eq!(host.transport.released.len(), 1);
        assert!(host.sessions[hub_id].control_connected);
        assert!(host.pending_historical_events.is_empty());
        host.release_idle_control(start + Duration::from_secs(600));
        assert_eq!(host.transport.released.len(), 2);
        assert!(!host.sessions[hub_id].control_connected);
    }

    #[test]
    fn non_codex_release_idle_lease_and_detach_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let mut host =
            NativeSessionHost::new(ReleaseTransport::default(), vec![dir.path().to_owned()])
                .unwrap();
        let start = Instant::now();
        let claude_id = "claude_11111111-2222-3333-4444-555555555555";
        let binding = SessionBinding {
            hub_session_id: "hub-claude".into(),
            provider_session_id: claude_id.into(),
            workspace_path: dir.path().to_path_buf(),
            host_generation: host.generation().to_owned(),
            control_connected: true,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
        };
        host.sessions.insert("hub-claude".into(), binding.clone());
        host.native_to_hub
            .insert(claude_id.into(), "hub-claude".into());
        host.control_idle_since.insert("hub-claude".into(), start);

        // Before 10m lease expires, non-Codex session stays connected (even past 5m Codex timeout).
        host.release_idle_control(start + BORROWED_IDLE_TIMEOUT + Duration::from_secs(5));
        assert!(host.sessions["hub-claude"].control_connected);
        assert!(host.transport.released.is_empty());

        // At 10m lease expiry, non-Codex child process is unsubscribed and marked detached.
        host.release_idle_control(start + MANAGED_PROCESS_IDLE_TIMEOUT);
        assert_eq!(host.transport.released, vec![claude_id.to_owned()]);
        assert!(!host.sessions["hub-claude"].control_connected);
        assert_eq!(
            host.sessions["hub-claude"].execution_state,
            ExecutionState::Unknown
        );

        // Detaching an already-detached binding removes it completely and emits session_detached.
        let detached_binding = host.sessions["hub-claude"].clone();
        let res = host.detach_session(&detached_binding).unwrap();
        assert_eq!(res["detached"], json!(true));
        assert!(!host.sessions.contains_key("hub-claude"));
        assert!(!host.native_to_hub.contains_key(claude_id));
        let evt = host
            .pending_historical_events
            .iter()
            .rev()
            .find(|e| e.kind == "session_detached")
            .expect("session_detached event queued");
        assert!(evt.binding.is_none());
        assert_eq!(evt.hub_session_id.as_deref(), Some("hub-claude"));
    }

    #[test]
    fn detach_session_rejects_running_turn() {
        let dir = tempfile::tempdir().unwrap();
        let mut host =
            NativeSessionHost::new(ReleaseTransport::default(), vec![dir.path().to_owned()])
                .unwrap();
        let binding = SessionBinding {
            hub_session_id: "hub-busy".into(),
            provider_session_id: "antigravity_busy-1".into(),
            workspace_path: dir.path().to_path_buf(),
            host_generation: host.generation().to_owned(),
            control_connected: true,
            execution_state: ExecutionState::Running,
            current_turn_id: Some("turn-1".into()),
        };
        host.sessions.insert("hub-busy".into(), binding.clone());
        let err = host.detach_session(&binding).unwrap_err();
        assert_eq!(err.code, "session_busy_or_unknown");
        assert!(host.sessions.contains_key("hub-busy"));
    }

    #[test]
    fn shared_codex_release_completes_immediately_on_unsubscribe() {
        #[derive(Default)]
        struct SharedMockTransport {
            shared: bool,
        }
        impl NativeTransport for SharedMockTransport {
            fn request(&mut self, method: &str, _params: Value) -> Result<Value, NativeError> {
                match method {
                    "thread/unsubscribe" => Ok(json!({ "status": "unsubscribed" })),
                    _ => Ok(json!({})),
                }
            }
            fn respond(&mut self, _id: Value, _result: Value) -> Result<(), NativeError> {
                Ok(())
            }
            fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
                Ok(Vec::new())
            }
            fn codex_is_shared(&self) -> bool {
                self.shared
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let tid = "019f1111-2222-7333-8444-555555555555";
        let seed_binding = |host: &mut NativeSessionHost<SharedMockTransport>| {
            let b = SessionBinding {
                hub_session_id: "hub-codex".into(),
                provider_session_id: tid.into(),
                workspace_path: dir.path().to_path_buf(),
                host_generation: host.generation().to_owned(),
                control_connected: true,
                execution_state: ExecutionState::Idle,
                current_turn_id: None,
            };
            host.sessions.insert(b.hub_session_id.clone(), b.clone());
            host.native_to_hub
                .insert(b.provider_session_id.clone(), b.hub_session_id.clone());
            b
        };

        let mut shared_host = NativeSessionHost::new(
            SharedMockTransport { shared: true },
            vec![dir.path().to_owned()],
        )
        .unwrap();
        let b_shared = seed_binding(&mut shared_host);
        let released = shared_host.release_codex_control(&b_shared).unwrap();
        assert!(!released.control_connected);
        assert_eq!(released.execution_state, ExecutionState::Unknown);

        let mut private_host = NativeSessionHost::new(
            SharedMockTransport { shared: false },
            vec![dir.path().to_owned()],
        )
        .unwrap();
        let b_priv = seed_binding(&mut private_host);
        let releasing = private_host.release_codex_control(&b_priv).unwrap();
        assert!(!releasing.control_connected);
        assert_eq!(releasing.execution_state, ExecutionState::ReleasingControl);
    }
}
