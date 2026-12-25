use agenthub_runner::remote_host::*;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct State {
    expected: VecDeque<(&'static str, Result<Value, NativeError>)>,
    calls: Vec<(String, Value)>,
    responses: Vec<(Value, Value)>,
    messages: Vec<Value>,
    lost: bool,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<State>>);
impl NativeTransport for Fake {
    fn request(&mut self, method: &str, params: Value) -> Result<Value, NativeError> {
        let mut state = self.0.lock().unwrap();
        state.calls.push((method.into(), params));
        let (expected, result) = state
            .expected
            .pop_front()
            .expect("unexpected native request");
        assert_eq!(method, expected);
        result
    }
    fn respond(&mut self, id: Value, result: Value) -> Result<(), NativeError> {
        self.0.lock().unwrap().responses.push((id, result));
        Ok(())
    }
    fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
        let mut state = self.0.lock().unwrap();
        if state.lost {
            return Err(NativeError {
                code: "provider_transport_lost".into(),
                outcome_unknown: true,
            });
        }
        Ok(std::mem::take(&mut state.messages))
    }
}
impl Fake {
    fn expect(&self, method: &'static str, result: Value) {
        self.0
            .lock()
            .unwrap()
            .expected
            .push_back((method, Ok(result)));
    }
    fn fail(&self, method: &'static str, error: NativeError) {
        self.0
            .lock()
            .unwrap()
            .expected
            .push_back((method, Err(error)));
    }
    fn event(&self, value: Value) {
        self.0.lock().unwrap().messages.push(value);
    }
}

fn setup() -> (tempfile::TempDir, Fake, NativeSessionHost<Fake>) {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    let host = NativeSessionHost::new(fake.clone(), vec![dir.path().into()]).unwrap();
    (dir, fake, host)
}

#[test]
fn discovery_only_exports_authorized_metadata_and_never_grants_control() {
    let (dir, fake, mut host) = setup();
    let other = tempfile::tempdir().unwrap();
    fake.expect("thread/list", json!({"data":[
        {"id":"allowed","cwd":dir.path(),"name":"Example","preview":"private preview","turns":["private body"],"status":{"type":"idle"}},
        {"id":"other","cwd":other.path(),"name":"Outside","status":{"type":"idle"}}
    ],"nextCursor":null}));
    let result = host.discover().unwrap();
    assert_eq!(result["candidates"].as_array().unwrap().len(), 2);
    assert_eq!(result["candidates"][0]["control_connected"], false);
    assert_eq!(result["candidates"][1]["control_connected"], false);
    assert!(!result.to_string().contains("private"));
    assert!(host.sessions().is_empty());
}

#[test]
fn discovery_retries_a_malformed_first_page_instead_of_reporting_an_empty_history() {
    let (dir, fake, mut host) = setup();
    fake.expect("thread/list", json!({"error": "temporarily overloaded"}));
    fake.expect("thread/list", json!({"error": "temporarily overloaded"}));
    fake.expect(
        "thread/list",
        json!({"data":[{"id":"allowed","cwd":dir.path(),"name":"Example","status":{"type":"idle"}}],"nextCursor":null}),
    );
    let result = host.discover().unwrap();
    assert_eq!(result["candidates"].as_array().unwrap().len(), 1);
    assert_eq!(result["candidates"][0]["provider_session_id"], "allowed");
}
fn connect(dir: &tempfile::TempDir, hub: &str, generation: &str) -> RemoteCommand {
    let ws_id = agenthub_runner::privacy::workspace_id_for_path(&dir.path().to_string_lossy());
    RemoteCommand {
        client_cmd_id: format!("create-{hub}"),
        hub_session_id: hub.into(),
        host_generation: Some(generation.into()),
        command: RemoteAction::Connect {
            mode: ConnectMode::Create,
            workspace_path: ws_id.into(),
            provider_session_id: None,
            model: None,
            sandbox: CodexSandbox::ReadOnly,
            approval_policy: CodexApprovalPolicy::Untrusted,
            agent_type: None,
            permission_mode: None,
            initial_prompt: None,
        },
    }
}
fn control(host: &NativeSessionHost<Fake>, id: &str, action: RemoteAction) -> RemoteCommand {
    RemoteCommand {
        client_cmd_id: id.into(),
        hub_session_id: "hub".into(),
        host_generation: Some(host.generation().into()),
        command: action,
    }
}

#[test]
fn create_goal_uses_the_default_codex_provider() {
    let (dir, fake, mut host) = setup();
    let thread_id = uuid::Uuid::new_v4().to_string();
    let mut command = connect(&dir, "hub", host.generation());
    let RemoteAction::Connect { initial_prompt, .. } = &mut command.command else {
        unreachable!()
    };
    *initial_prompt = Some(Box::new(
        serde_json::from_value(json!({"text": "/goal review the changes"})).unwrap(),
    ));
    fake.expect("thread/start", json!({"thread":{"id":thread_id}}));
    fake.expect(
        "thread/goal/set",
        json!({"goal":{"objective":"review the changes","status":"active"}}),
    );
    let receipt = host.handle_command(command);
    assert_eq!(receipt.status, "accepted", "{:?}", receipt.code);
    assert_eq!(
        fake.0.lock().unwrap().calls[1].1,
        json!({
            "threadId":thread_id, "objective":"review the changes","status":"active"
        })
    );
}

fn bind(dir: &tempfile::TempDir, fake: &Fake, host: &mut NativeSessionHost<Fake>) {
    fake.expect(
        "thread/start",
        json!({"thread": {"id": "native-real", "status": {"type":"idle"}}}),
    );
    let generation = host.generation().to_owned();
    assert_eq!(
        host.handle_command(connect(dir, "hub", &generation)).status,
        "accepted"
    );
}
fn start_turn(fake: &Fake, host: &mut NativeSessionHost<Fake>, id: &str) {
    fake.expect(
        "turn/start",
        json!({"turn": {"id": id, "status": "inProgress"}}),
    );
    let cmd = control(
        host,
        id,
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "hello".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(host.handle_command(cmd).status, "accepted");
}

#[test]
fn create_uses_native_identity_and_never_reexecutes_duplicate_commands() {
    let (dir, fake, mut host) = setup();
    let command = connect(&dir, "hub", host.generation());
    fake.expect(
        "thread/start",
        json!({"thread": {"id":"native-real", "status":{"type":"idle"}}}),
    );
    let first = host.handle_command(command.clone());
    assert_eq!(first, host.handle_command(command.clone()));
    assert_eq!(
        first.result.unwrap()["binding"]["provider_session_id"],
        "native-real"
    );
    let mut conflict = command;
    conflict.hub_session_id = "another".into();
    assert_eq!(
        host.handle_command(conflict).code.as_deref(),
        Some("command_id_conflict")
    );
    let state = fake.0.lock().unwrap();
    assert_eq!(state.calls.len(), 1);
    assert_eq!(state.calls[0].1["sandbox"], "read-only");
    assert_eq!(state.calls[0].1["approvalPolicy"], "untrusted");
    assert!(state.calls[0].1.get("model").is_none());
}

#[test]
fn steer_requires_the_exact_running_turn_and_does_not_start_another_turn() {
    let (dir, fake, mut host) = setup();
    let thread = "00000003-0000-4000-8000-000000000003";
    fake.expect(
        "thread/start",
        json!({"thread":{"id":thread,"status":{"type":"idle"}}}),
    );
    let command = connect(&dir, "hub", host.generation());
    assert_eq!(host.handle_command(command).status, "accepted");
    start_turn(&fake, &mut host, "active");
    let steer = |turn: &str| RemoteAction::SendPrompt {
        text: "also check the tests".into(),
        expected_turn_id: Some(turn.into()),
        acquire_control: false,
        effort: None,
        model: None,
        permission_mode: None,
        attachments: vec![],
    };
    let stale = control(&host, "stale", steer("previous"));
    assert_eq!(
        host.handle_command(stale).code.as_deref(),
        Some("turn_changed")
    );
    fake.expect("turn/steer", json!({"turnId":"active"}));
    let submit = control(&host, "followup", steer("active"));
    let receipt = host.handle_command(submit.clone());
    assert_eq!(receipt.status, "accepted", "{:?}", receipt.code);
    assert_eq!(host.handle_command(submit).status, "accepted");
    let state = fake.0.lock().unwrap();
    assert_eq!(state.calls.len(), 3);
    let params = &state.calls[2].1;
    assert_eq!(params["expectedTurnId"], "active");
    assert_eq!(params["threadId"], thread);
    assert_eq!(params["input"][0]["text"], "also check the tests");
    drop(state);
    let id = uuid::Uuid::new_v4().to_string();
    let mut image_command = control(&host, &id, steer("active"));
    let RemoteAction::SendPrompt { attachments, .. } = &mut image_command.command else {
        unreachable!()
    };
    let data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    attachments.push(PromptAttachment {
        name: "preview.png".into(),
        media_type: "image/png".into(),
        data: data.into(),
        encoding: Some("base64".into()),
    });
    fake.expect("turn/steer", json!({"turnId":"active"}));
    let receipt = host.handle_command(image_command);
    let params = fake.0.lock().unwrap().calls[3].1.clone();
    std::fs::remove_file(params["input"][1]["path"].as_str().unwrap()).unwrap();
    assert_eq!(receipt.status, "accepted");
    let events = host.poll().unwrap();
    let preview = events
        .iter()
        .find(|event| event.raw["params"]["item"]["id"] == id)
        .unwrap();
    assert_eq!(preview.raw["params"]["turnId"], "active");
    assert_eq!(preview.raw["params"]["item"]["images"][0]["data"], data);
}

#[test]
fn two_turns_share_native_id_and_only_native_completion_releases_busy_state() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    let busy = control(
        &host,
        "busy",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "second".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(
        host.handle_command(busy).code.as_deref(),
        Some("session_busy_or_unknown")
    );
    fake.event(json!({"method":"turn/completed", "params":{"threadId":"native-real", "turn":{"id":"turn-1", "status":"completed"}}}));
    host.poll().unwrap();
    start_turn(&fake, &mut host, "turn-2");
    fake.event(json!({"method":"turn/completed", "params":{"threadId":"native-real", "turn":{"id":"turn-1", "status":"completed"}}}));
    host.poll().unwrap();
    assert_eq!(
        host.sessions()[0].current_turn_id.as_deref(),
        Some("turn-2")
    );
    let state = fake.0.lock().unwrap();
    let turns: Vec<_> = state
        .calls
        .iter()
        .filter(|(method, _)| method == "turn/start")
        .collect();
    assert_eq!(turns.len(), 2);
    assert!(
        turns
            .iter()
            .all(|(_, params)| params["threadId"] == "native-real")
    );
}

#[test]
fn failed_turn_does_not_block_subsequent_turns_and_object_status_transitions_running() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);

    // 1. Start a turn with object status { "type": "inProgress" } (as MultiProviderTransport returns)
    fake.expect(
        "turn/start",
        json!({"turn": {"id": "turn-obj", "status": {"type": "inProgress"}}}),
    );
    let cmd = control(
        &host,
        "turn-obj",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "hello object status".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(host.handle_command(cmd).status, "accepted");
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Running);
    assert_eq!(
        host.sessions()[0].current_turn_id.as_deref(),
        Some("turn-obj")
    );

    // 2. Complete turn with "failed" status
    fake.event(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "native-real",
            "turn": {
                "id": "turn-obj",
                "status": "failed"
            }
        }
    }));
    host.poll().unwrap();
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Error);
    assert_eq!(host.sessions()[0].current_turn_id, None);

    // 3. Ensure a second turn can be started immediately despite previous Error state
    fake.expect(
        "turn/start",
        json!({"turn": {"id": "turn-retry", "status": {"type": "inProgress"}}}),
    );
    let retry_cmd = control(
        &host,
        "turn-retry",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "retry after failure".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(host.handle_command(retry_cmd).status, "accepted");
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Running);
    assert_eq!(
        host.sessions()[0].current_turn_id.as_deref(),
        Some("turn-retry")
    );

    // 4. Complete with object status { "type": "completed" }
    fake.event(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "native-real",
            "turn": {
                "id": "turn-retry",
                "status": {"type": "completed"}
            }
        }
    }));
    host.poll().unwrap();
    assert_eq!(
        host.sessions()[0].execution_state,
        ExecutionState::Completed
    );
    assert_eq!(host.sessions()[0].current_turn_id, None);
}

#[test]
fn archive_uses_the_bound_native_session_and_rejects_busy_sessions() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    fake.expect("thread/archive", json!({"thread": {"id": "native-real"}}));
    let archive = control(
        &host,
        "archive",
        RemoteAction::SetArchived { archived: true },
    );
    assert_eq!(host.handle_command(archive).status, "accepted");
    assert_eq!(
        fake.0.lock().unwrap().calls.last().unwrap().1["threadId"],
        "native-real"
    );

    start_turn(&fake, &mut host, "turn-active");
    let busy = control(
        &host,
        "unarchive",
        RemoteAction::SetArchived { archived: false },
    );
    assert_eq!(
        host.handle_command(busy).code.as_deref(),
        Some("session_busy_or_unknown")
    );
}

#[test]
fn pending_approval_projection_is_actionable_bounded_and_ephemeral() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    fake.event(json!({
        "id": 7,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": "native-real",
            "turnId": "turn-1",
            "command": "private command",
            "availableDecisions": ["decline"]
        }
    }));
    let approval_id = host.poll().unwrap()[0].approval_id.clone().unwrap();
    let digest = approval_id
        .strip_prefix("approval-")
        .expect("opaque approval prefix");
    assert_eq!(digest.len(), 64);
    assert!(
        digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
    assert!(!approval_id.contains("native-real"));
    assert!(!approval_id.ends_with(":7"));
    let approvals = host.pending_approvals();
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].approval_id, approval_id);
    assert_eq!(approvals[0].hub_session_id, "hub");
    assert_eq!(approvals[0].host_generation, host.generation());
    assert_eq!(approvals[0].turn_id, "turn-1");
    assert!(!approvals[0].can_approve);
    assert!(approvals[0].can_decline);
    let encoded = serde_json::to_value(&approvals[0]).unwrap();
    for forbidden in ["request_id", "raw", "command", "diff", "path"] {
        assert!(encoded.get(forbidden).is_none());
    }

    let action = RemoteAction::ResolveApproval {
        approval_id,
        approved: false,
    };
    assert_eq!(
        host.handle_command(control(&host, "decline", action))
            .status,
        "accepted"
    );
    assert!(host.pending_approvals().is_empty());

    fake.event(json!({
        "id": 8,
        "method": "item/fileChange/requestApproval",
        "params": {"threadId":"native-real","turnId":"turn-1"}
    }));
    host.poll().unwrap();
    assert_eq!(host.pending_approvals().len(), 1);
    fake.event(json!({"method":"turn/completed","params":{"threadId":"native-real","turn":{"id":"turn-1","status":"completed"}}}));
    host.poll().unwrap();
    assert!(host.pending_approvals().is_empty());

    start_turn(&fake, &mut host, "turn-2");
    fake.event(json!({
        "id": 9,
        "method": "item/fileChange/requestApproval",
        "params": {"threadId":"native-real","turnId":"turn-2"}
    }));
    let approval_id = host.poll().unwrap()[0].approval_id.clone().unwrap();
    assert_eq!(host.pending_approvals().len(), 1);
    fake.event(json!({"method":"serverRequest/resolved","params":{"threadId":"native-real","requestId":9}}));
    let resolved = host.poll().unwrap();
    assert_eq!(resolved[0].kind, "approval_resolved");
    assert_eq!(
        resolved[0].approval_id.as_deref(),
        Some(approval_id.as_str())
    );
    assert!(host.pending_approvals().is_empty());

    fake.event(json!({
        "id": 10,
        "method": "item/fileChange/requestApproval",
        "params": {"threadId":"native-real","turnId":"turn-2"}
    }));
    host.poll().unwrap();
    assert_eq!(host.pending_approvals().len(), 1);
    fake.0.lock().unwrap().lost = true;
    assert!(host.poll().is_err());
    assert!(host.pending_approvals().is_empty());
}

#[test]
fn approval_preserves_request_id_fences_generation_and_rejects_replays() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    let raw = json!({"id":7,"method":"item/commandExecution/requestApproval", "params":{"threadId":"native-real","turnId":"turn-1","command":"test","availableDecisions":["accept","decline"]}});
    fake.event(raw.clone());
    let events = host.poll().unwrap();
    assert_eq!(events[0].raw, raw);
    let approval_id = events[0].approval_id.clone().unwrap();
    assert_eq!(
        events[0].approval.as_ref().unwrap().approval_id,
        approval_id
    );
    let action = RemoteAction::ResolveApproval {
        approval_id: approval_id.clone(),
        approved: true,
    };
    let mut stale = control(&host, "stale", action.clone());
    stale.host_generation = Some("old".into());
    assert_eq!(
        host.handle_command(stale).code.as_deref(),
        Some("host_generation_mismatch")
    );
    let good = control(&host, "approve", action.clone());
    let receipt = host.handle_command(good.clone());
    assert_eq!(receipt.status, "accepted");
    assert_eq!(receipt, host.handle_command(good));
    assert_eq!(
        host.sessions()[0].execution_state,
        ExecutionState::AwaitingPermission
    );
    fake.event(raw);
    assert!(host.poll().unwrap()[0].approval_id.is_none());
    let repeat = control(&host, "repeat", action);
    let decline = RemoteAction::ResolveApproval {
        approval_id: approval_id.clone(),
        approved: false,
    };
    assert_eq!(
        host.handle_command(repeat).code.as_deref(),
        Some("approval_not_pending")
    );
    assert_eq!(
        host.handle_command(control(&host, "late-decline", decline))
            .code
            .as_deref(),
        Some("approval_not_pending")
    );
    assert_eq!(
        fake.0.lock().unwrap().responses,
        vec![(json!(7), json!({"decision":"accept"}))]
    );
}

#[test]
fn decline_fences_a_competing_approval_when_both_decisions_are_available() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    fake.event(json!({
        "id": 7,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": "native-real",
            "turnId": "turn-1",
            "command": "test",
            "availableDecisions": ["accept", "decline"]
        }
    }));
    let events = host.poll().unwrap();
    let approval = events[0].approval.as_ref().unwrap();
    assert!(approval.can_approve && approval.can_decline);
    let decline = control(
        &host,
        "decline",
        RemoteAction::ResolveApproval {
            approval_id: approval.approval_id.clone(),
            approved: false,
        },
    );
    let approve = control(
        &host,
        "approve",
        RemoteAction::ResolveApproval {
            approval_id: approval.approval_id.clone(),
            approved: true,
        },
    );
    let receipt = host.handle_command(decline.clone());
    assert_eq!(receipt.status, "accepted");
    assert_eq!(receipt, host.handle_command(decline));
    assert_eq!(
        host.handle_command(approve).code.as_deref(),
        Some("approval_not_pending")
    );
    assert_eq!(
        fake.0.lock().unwrap().responses,
        vec![(json!(7), json!({"decision":"decline"}))]
    );
}

#[test]
fn acp_question_and_approval_metadata_flow() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");

    // 1. Verify rich approval metadata extraction
    fake.event(json!({
        "id": 101,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": "native-real",
            "turnId": "turn-1",
            "command": "git push origin main",
            "reason": "Pushing release v2.4.27",
            "availableDecisions": ["accept", "decline"]
        }
    }));
    let events = host.poll().unwrap();
    assert_eq!(events.len(), 1);
    let app = events[0].approval.as_ref().expect("approval snapshot");
    assert_eq!(app.tool_name.as_deref(), Some("Bash"));
    assert_eq!(app.command_preview.as_deref(), Some("git push origin main"));
    assert_eq!(app.description.as_deref(), Some("Pushing release v2.4.27"));
    assert_eq!(app.risk_level.as_deref(), Some("high"));
    assert!(app.can_approve);
    assert!(app.can_decline);

    // Resolve approval
    let resolve_cmd = control(
        &host,
        "res-1",
        RemoteAction::ResolveApproval {
            approval_id: app.approval_id.clone(),
            approved: true,
        },
    );
    assert_eq!(host.handle_command(resolve_cmd).status, "accepted");
    assert_eq!(
        fake.0.lock().unwrap().responses,
        vec![(json!(101), json!({"decision":"accept"}))]
    );
    assert!(host.pending_approvals().is_empty());

    // 2. Verify interactive question flow (ACP ask_question)
    fake.event(json!({
        "id": 102,
        "method": "client/askQuestion",
        "params": {
            "threadId": "native-real",
            "turnId": "turn-1",
            "header": "Approach",
            "question": "Which database adapter to use?",
            "options": [
                {"label": "PostgreSQL (Recommended)", "description": "Production scale"},
                {"label": "SQLite", "description": "Local embedded"}
            ]
        }
    }));
    let events = host.poll().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "question_requested");
    let q = events[0].question.as_ref().expect("question snapshot");
    assert_eq!(q.header.as_deref(), Some("Approach"));
    assert_eq!(q.prompt, "Which database adapter to use?");
    let opts = q.options.as_ref().expect("options");
    assert_eq!(opts.len(), 2);
    assert_eq!(opts[0].label, "PostgreSQL (Recommended)");
    assert_eq!(
        host.sessions()[0].execution_state,
        ExecutionState::AwaitingInput
    );

    // Answer the question
    let answer_cmd = control(
        &host,
        "ans-1",
        RemoteAction::AnswerQuestion {
            question_id: q.question_id.clone(),
            answer: json!("PostgreSQL (Recommended)"),
        },
    );
    assert_eq!(host.handle_command(answer_cmd).status, "accepted");
    assert_eq!(
        fake.0.lock().unwrap().responses.last(),
        Some(&(
            json!(102),
            json!({
                "answers": {
                    "Which database adapter to use?": "PostgreSQL (Recommended)"
                },
                "response": "PostgreSQL (Recommended)"
            })
        ))
    );
    assert!(host.pending_questions().is_empty());

    // 3. Verify tool approval with custom tool name and implicit/omitted turnId
    fake.event(json!({
        "id": 103,
        "method": "item/commandExecution/requestApproval",
        "params": {
            "threadId": "native-real",
            "toolName": "WebFetch",
            "command": "https://api.github.com",
            "reason": "Fetch release notes",
            "availableDecisions": ["accept", "decline"]
        }
    }));
    let events2 = host.poll().unwrap();
    assert_eq!(events2.len(), 1);
    let app2 = events2[0].approval.as_ref().expect("approval snapshot");
    assert_eq!(app2.tool_name.as_deref(), Some("WebFetch"));
    assert_eq!(
        app2.command_preview.as_deref(),
        Some("https://api.github.com")
    );
    assert_eq!(app2.turn_id, "turn-1");
}

#[test]
fn codex_interrupt_targets_only_active_commands_in_the_selected_turn() {
    let (dir, fake, mut host) = setup();
    let thread = uuid::Uuid::new_v4().to_string();
    fake.expect("thread/start", json!({"thread":{"id":thread}}));
    let create = connect(&dir, "hub", host.generation());
    assert_eq!(host.handle_command(create).status, "accepted");
    start_turn(&fake, &mut host, "active");
    for (method, turn, process) in [
        ("item/started", "old", "10"),
        ("item/started", "active", "11"),
        ("item/completed", "active", "11"),
        ("item/started", "active", "12"),
        ("item/started", "active", "13"),
    ] {
        fake.event(json!({"method":method,"params":{
            "threadId":thread,"turnId":turn,
            "item":{"type":"commandExecution","processId":process}
        }}));
    }
    fake.event(json!({"method":"turn/completed","params":{
        "threadId":thread,"turn":{"id":"old","status":"completed"}
    }}));
    host.poll().unwrap();
    fake.expect("turn/interrupt", json!({}));
    for terminated in [false, true] {
        fake.expect(
            "thread/backgroundTerminals/terminate",
            json!({"terminated":terminated}),
        );
    }
    let command = control(&host, "stop", RemoteAction::Interrupt);
    let receipt = host.handle_command(command);
    assert_eq!(receipt.status, "rejected");
    assert_eq!(
        receipt.code.as_deref(),
        Some("codex_command_stop_unconfirmed")
    );
    assert!(host.is_alive());
    let state = fake.0.lock().unwrap();
    let mut ids: Vec<_> = state
        .calls
        .iter()
        .filter_map(|(_, params)| params["processId"].as_str())
        .collect();
    ids.sort();
    assert_eq!(ids, ["12", "13"]);
}

#[test]
fn interrupt_keeps_running_until_provider_confirmation() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    fake.expect("turn/interrupt", json!({}));
    let command = control(&host, "stop", RemoteAction::Interrupt);
    assert_eq!(host.handle_command(command).status, "accepted");
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Running);
    fake.event(json!({"method":"turn/completed","params":{"threadId":"native-real","turn":{"id":"turn-1","status":"interrupted"}}}));
    host.poll().unwrap();
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Idle);
    assert!(host.sessions()[0].current_turn_id.is_none());
}

#[test]
fn transport_loss_is_unknown_and_never_automatically_reexecutes_a_prompt() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    fake.0.lock().unwrap().expected.push_back((
        "turn/start",
        Err(NativeError {
            code: "timeout".into(),
            outcome_unknown: true,
        }),
    ));
    let command = control(
        &host,
        "uncertain",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "change something".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    let receipt = host.handle_command(command.clone());
    assert_eq!(receipt.status, "indeterminate");
    assert_eq!(receipt, host.handle_command(command));
    assert!(!host.sessions()[0].control_connected);
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Unknown);
    assert!(!host.is_alive());
}

#[test]
fn resume_reads_before_loading_and_preserves_provider_identity() {
    let (dir, fake, mut host) = setup();
    let mut command = connect(&dir, "hub", host.generation());
    if let RemoteAction::Connect {
        mode,
        provider_session_id,
        ..
    } = &mut command.command
    {
        *mode = ConnectMode::Resume;
        *provider_session_id = Some("existing".into());
    }
    fake.expect(
        "thread/read",
        json!({"thread":{"id":"existing","cwd":dir.path(),"status":{"type":"notLoaded"}}}),
    );
    fake.expect(
        "thread/resume",
        json!({"thread":{"id":"existing","status":{"type":"idle"}}}),
    );
    assert_eq!(host.handle_command(command).status, "accepted");
    assert_eq!(host.sessions()[0].provider_session_id, "existing");
    assert_eq!(fake.0.lock().unwrap().calls[1].1["threadId"], "existing");
}

#[test]
fn known_active_external_session_is_never_resumed_or_attached() {
    let (dir, fake, mut host) = setup();
    let mut command = connect(&dir, "hub", host.generation());
    if let RemoteAction::Connect {
        mode,
        provider_session_id,
        ..
    } = &mut command.command
    {
        *mode = ConnectMode::Resume;
        *provider_session_id = Some("active".into());
    }
    fake.expect("thread/read",json!({"thread":{"id":"active","cwd":dir.path(),"status":{"type":"active","activeFlags":[]}}}));
    assert_eq!(
        host.handle_command(command.clone()).code.as_deref(),
        Some("external_session_not_resumable")
    );
    command.client_cmd_id = "attach".into();
    if let RemoteAction::Connect { mode, .. } = &mut command.command {
        *mode = ConnectMode::Attach;
    }
    assert_eq!(
        host.handle_command(command).code.as_deref(),
        Some("attach_not_supported")
    );
    assert_eq!(fake.0.lock().unwrap().calls.len(), 1);
}

#[test]
fn missing_native_id_fails_instead_of_fabricating_a_session() {
    let (dir, fake, mut host) = setup();
    fake.expect("thread/start", json!({"thread":{}}));
    let generation = host.generation().to_owned();
    let receipt = host.handle_command(connect(&dir, "hub", &generation));
    assert_eq!(receipt.status, "indeterminate");
    assert!(host.sessions().is_empty());
}

#[test]
fn unauthorized_workspace_is_rejected_before_any_provider_call() {
    let (_, fake, mut host) = setup();
    let other = tempfile::tempdir().unwrap();
    let generation = host.generation().to_owned();
    assert_eq!(
        host.handle_command(connect(&other, "hub", &generation))
            .code
            .as_deref(),
        Some("workspace_not_authorized")
    );
    assert!(fake.0.lock().unwrap().calls.is_empty());
}

#[test]
fn raw_filesystem_path_is_rejected_as_unauthorized_workspace() {
    let (dir, fake, mut host) = setup();
    let mut command = connect(&dir, "hub", host.generation());
    // Submitting raw filesystem path instead of workspace_id must be strictly rejected
    if let RemoteAction::Connect { workspace_path, .. } = &mut command.command {
        *workspace_path = dir.path().to_path_buf();
    }
    assert_eq!(
        host.handle_command(command).code.as_deref(),
        Some("workspace_not_authorized")
    );
    assert!(fake.0.lock().unwrap().calls.is_empty());
}

#[test]
fn file_change_approval_preserves_sanitized_diff() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-file-1");

    let raw_diff = "@@ -1,2 +1,2 @@\n-import secret from \"/Users/alice/config.json\";\n+import secret from \"/Users/alice/new_config.json\";\n";
    fake.event(json!({
        "id": 88,
        "method": "item/fileChange/requestApproval",
        "params": {
            "threadId": "native-real",
            "turnId": "turn-file-1",
            "filePath": "src/config.ts",
            "diff": raw_diff,
            "reason": "Update config import",
            "availableDecisions": ["accept", "decline"]
        }
    }));

    let events = host.poll().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "approval_requested");
    let approval_id = events[0].approval_id.clone().unwrap();

    let approvals = host.pending_approvals();
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].approval_id, approval_id);
    assert_eq!(approvals[0].tool_name.as_deref(), Some("FileChange"));
    assert_eq!(approvals[0].path.as_deref(), Some("src/config.ts"));
    assert_eq!(approvals[0].risk_level.as_deref(), Some("medium"));
    assert!(approvals[0].can_approve);
    assert!(approvals[0].can_decline);

    let diff = approvals[0].diff.as_ref().expect("diff should be present");
    // Local filesystem paths must be redacted
    assert!(!diff.contains("/Users/alice/config.json"));
    assert!(!diff.contains("/Users/alice/new_config.json"));
    assert!(diff.contains("[local_path_redacted]"));

    let encoded = serde_json::to_value(&approvals[0]).unwrap();
    assert!(encoded.get("diff").is_some());
    for forbidden in ["request_id", "raw"] {
        assert!(encoded.get(forbidden).is_none());
    }

    let action = RemoteAction::ResolveApproval {
        approval_id,
        approved: true,
    };
    assert_eq!(
        host.handle_command(control(&host, "approve-file", action))
            .status,
        "accepted"
    );
    assert!(host.pending_approvals().is_empty());
}

#[test]
fn unknown_notifications_are_retained_without_inventing_execution_state() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    let raw =
        json!({"method":"future/event","params":{"threadId":"native-real","new_field":"payload"}});
    fake.event(raw.clone());
    let events = host.poll().unwrap();
    assert_eq!(events[0].raw, raw);
    assert_eq!(
        events[0].binding.as_ref().unwrap().execution_state,
        ExecutionState::Idle
    );
}

#[test]
fn stale_approval_after_turn_completion_cannot_be_answered() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    fake.event(json!({"id":"request-1","method":"item/fileChange/requestApproval","params":{"threadId":"native-real","turnId":"turn-1"}}));
    let approval_id = host.poll().unwrap()[0].approval_id.clone().unwrap();
    fake.event(json!({"method":"turn/completed","params":{"threadId":"native-real","turn":{"id":"turn-1","status":"completed"}}}));
    host.poll().unwrap();
    let command = control(
        &host,
        "approve-late",
        RemoteAction::ResolveApproval {
            approval_id,
            approved: true,
        },
    );
    assert_eq!(
        host.handle_command(command).code.as_deref(),
        Some("approval_not_pending")
    );
    assert!(fake.0.lock().unwrap().responses.is_empty());
}

#[test]
fn model_catalog_is_returned_from_native_protocol_without_fallback() {
    let (_, fake, mut host) = setup();
    let result = json!({"data":[{"id":"native-dynamic-model"}],"nextCursor":null});
    fake.expect("model/list", result.clone());
    let models = host.models().unwrap();
    // `data` stays the flat list the console has always read, and the
    // app-server's answer is Codex's own catalog. The `agents` map also
    // carries whatever engines this machine's config files describe, so the
    // assertions are on the one entry the fake supplied rather than on the
    // whole map, which is host-dependent by design.
    assert_eq!(
        models["agents"]["codex"][0],
        json!({"id":"native-dynamic-model"})
    );
    assert_eq!(models["data"][0], json!({"id":"native-dynamic-model"}));
    // Nothing invented: every id in `data` also appears in one of the
    // per-engine lists, and an engine with no catalog is simply absent.
    let data = models["data"].as_array().unwrap();
    let listed: Vec<&Value> = models["agents"]
        .as_object()
        .unwrap()
        .values()
        .flat_map(|list| list.as_array().unwrap())
        .collect();
    for model in data {
        assert!(listed.contains(&model), "unattributed model {model}");
    }
}

#[test]
fn unknown_slash_does_not_fall_through_to_prompt() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    let command = control(
        &host,
        "slash",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "/compact".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(
        host.handle_command(command).code.as_deref(),
        Some("slash_not_supported")
    );
    assert_eq!(fake.0.lock().unwrap().calls.len(), 1);
}

#[test]
fn a_full_receipt_ledger_evicts_oldest_entries_instead_of_rejecting_new_commands() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);

    // Push the ledger past its bound with commands the Host answers itself, so
    // a long-lived daemon never reaches a state where it rejects every new
    // command with `command_ledger_full`.
    let generation: String = host.generation().into();
    let archive = |id: &str| RemoteCommand {
        client_cmd_id: id.into(),
        hub_session_id: "hub".into(),
        host_generation: Some(generation.clone()),
        command: RemoteAction::SetArchived { archived: true },
    };
    for index in 0..(MAX_COMMAND_LEDGER_ENTRIES + 8) {
        fake.expect("thread/archive", json!({"ok": true}));
        let receipt = host.handle_command(archive(&format!("cmd-{index}")));
        assert_ne!(
            receipt.code.as_deref(),
            Some("command_ledger_full"),
            "command {index} was rejected by a full ledger"
        );
        assert_eq!(receipt.status, "accepted");
    }

    // The oldest id is gone from the in-memory window, so its repeat is no
    // longer short-circuited here. `remote_journal` is what keeps that from
    // re-executing in production; this asserts only that eviction happened.
    fake.expect("thread/archive", json!({"ok": true}));
    host.handle_command(archive("cmd-0"));

    // A repeat inside the window is still deduplicated without re-executing.
    fake.expect("thread/archive", json!({"ok": true}));
    let first = host.handle_command(archive("cmd-3"));
    assert_eq!(first.status, "accepted");
    let calls_before = fake.0.lock().unwrap().calls.len();
    let repeat = host.handle_command(archive("cmd-3"));
    assert_eq!(repeat, first);
    assert_eq!(fake.0.lock().unwrap().calls.len(), calls_before);
}

fn question(id: usize, prompt: &str) -> Value {
    json!({
        "id": id,
        "method": "item/askUserQuestion",
        "params": {"threadId":"native-real","turnId":"turn-1","prompt":prompt}
    })
}

#[test]
fn answered_request_suppression_is_bounded_and_still_deduplicates_within_the_window() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-1");
    let generation: String = host.generation().into();
    let answer = |id: &str, question_id: &str| RemoteCommand {
        client_cmd_id: id.into(),
        hub_session_id: "hub".into(),
        host_generation: Some(generation.clone()),
        command: RemoteAction::AnswerQuestion {
            question_id: question_id.into(),
            answer: "yes".into(),
        },
    };

    // Answer more requests than the suppression window holds, so the oldest ids
    // are evicted instead of the set growing for the life of the daemon.
    for index in 0..(MAX_ANSWERED_REQUESTS + 4) {
        fake.event(question(1000 + index, &format!("q-{index}")));
        let question_id = host.poll().unwrap()[0].question_id.clone().unwrap();
        assert_eq!(
            host.handle_command(answer(&format!("answer-{index}"), &question_id))
                .status,
            "accepted"
        );
    }

    // A re-delivery of a request answered inside the window is still
    // suppressed, so the operator is not asked the same question twice.
    fake.event(question(50_000, "recent"));
    let question_id = host.poll().unwrap()[0].question_id.clone().unwrap();
    assert_eq!(
        host.handle_command(answer("answer-recent", &question_id))
            .status,
        "accepted"
    );
    fake.event(question(50_000, "recent"));
    assert!(
        host.poll().unwrap()[0].question_id.is_none(),
        "a re-delivered answered request raised a second question"
    );

    // The id from the very first request fell out of the window, so it is
    // offered again rather than silently dropped.
    fake.event(question(1000, "q-0"));
    assert!(
        host.poll().unwrap()[0].question_id.is_some(),
        "an evicted request id was still suppressed"
    );
}

#[test]
fn first_turn_of_newly_created_session_passes_session_exists_false_and_subsequent_turns_do_not() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);

    // Turn 1: should include "sessionExists": false because it was created fresh
    fake.expect(
        "turn/start",
        json!({"turn": {"id": "turn-1", "status": "inProgress"}}),
    );
    let cmd1 = control(
        &host,
        "turn-1",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "hello 1".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(host.handle_command(cmd1).status, "accepted");
    {
        let calls = &fake.0.lock().unwrap().calls;
        let turn_start_1 = calls.iter().find(|(m, _)| m == "turn/start").unwrap();
        assert_eq!(turn_start_1.1["sessionExists"], json!(false));
    }

    // Complete turn 1
    fake.event(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "native-real",
            "turn": { "id": "turn-1", "status": "completed" }
        }
    }));
    let _ = host.poll();

    // Turn 2: should NOT include "sessionExists" flag (it is now an existing session)
    fake.expect(
        "turn/start",
        json!({"turn": {"id": "turn-2", "status": "inProgress"}}),
    );
    let cmd2 = control(
        &host,
        "turn-2",
        RemoteAction::SendPrompt {
            acquire_control: false,
            expected_turn_id: None,
            text: "hello 2".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: Vec::new(),
        },
    );
    assert_eq!(host.handle_command(cmd2).status, "accepted");
    {
        let calls = &fake.0.lock().unwrap().calls;
        let turn_starts: Vec<_> = calls.iter().filter(|(m, _)| m == "turn/start").collect();
        assert_eq!(turn_starts.len(), 2);
        assert!(turn_starts[1].1.get("sessionExists").is_none());
    }
}

#[test]
fn acp_session_routing_in_multiprovider_transport() {
    let mut transport = MultiProviderTransport::new(None);

    // 1. Unknown ACP sessions fail closed with native_session_not_found (routed to ACP, not Codex).
    let read_err = transport
        .request("thread/read", json!({ "threadId": "acp_session_test_1" }))
        .unwrap_err();
    assert_eq!(read_err.code, "native_session_not_found");
    assert!(!read_err.outcome_unknown);

    // 2. thread/resume for an unknown ACP session also returns native_session_not_found.
    let resume_err = transport
        .request("thread/resume", json!({ "threadId": "acp_session_test_1" }))
        .unwrap_err();
    assert_eq!(resume_err.code, "native_session_not_found");
    assert!(!resume_err.outcome_unknown);

    // 3. thread/archive and thread/unarchive succeed for an ACP session
    assert!(
        transport
            .request(
                "thread/archive",
                json!({ "threadId": "acp_session_test_1" })
            )
            .is_ok()
    );
    assert!(
        transport
            .request(
                "thread/unarchive",
                json!({ "threadId": "acp_session_test_1" })
            )
            .is_ok()
    );

    // 4. turn/interrupt for an ACP session succeeds
    assert!(
        transport
            .request(
                "turn/interrupt",
                json!({ "threadId": "acp_session_test_1" })
            )
            .is_ok()
    );
}

#[test]
fn codex_history_preview_never_acquires_control_and_legacy_resume_is_fenced() {
    let (dir, fake, mut host) = setup();
    let native_id = uuid::Uuid::new_v4().to_string();
    let mut command = connect(&dir, "hub", host.generation());
    let RemoteAction::Connect {
        mode,
        provider_session_id,
        ..
    } = &mut command.command
    else {
        unreachable!()
    };
    *mode = ConnectMode::Resume;
    *provider_session_id = Some(native_id.clone());
    let receipt = host.handle_command(command.clone());
    assert_eq!(receipt.code.as_deref(), Some("explicit_control_required"));
    assert!(fake.0.lock().unwrap().calls.is_empty());

    command.client_cmd_id = "preview".into();
    let RemoteAction::Connect { mode, .. } = &mut command.command else {
        unreachable!()
    };
    *mode = ConnectMode::Preview;
    fake.expect(
        "thread/read",
        json!({"thread": {
            "id": native_id, "cwd": dir.path(), "status": {"type": "active"}
        }}),
    );
    assert_eq!(host.handle_command(command).status, "accepted");
    assert!(!host.sessions()[0].control_connected);
    assert_eq!(fake.0.lock().unwrap().calls.len(), 1);
}

#[test]
fn codex_first_send_takes_control_once_and_release_waits_for_thread_closed() {
    let (dir, fake, mut host) = setup();
    let native_id = uuid::Uuid::new_v4().to_string();
    let mut preview = connect(&dir, "hub", host.generation());
    let RemoteAction::Connect {
        mode,
        provider_session_id,
        ..
    } = &mut preview.command
    else {
        unreachable!()
    };
    *mode = ConnectMode::Preview;
    *provider_session_id = Some(native_id.clone());
    let thread =
        json!({"thread": {"id": native_id, "cwd": dir.path(), "status": {"type": "idle"}}});
    fake.expect("thread/read", thread.clone());
    assert_eq!(host.handle_command(preview).status, "accepted");

    let prompt = control(
        &host,
        "send-with-control",
        RemoteAction::SendPrompt {
            acquire_control: true,
            expected_turn_id: None,
            text: "continue".into(),
            effort: None,
            model: None,
            permission_mode: None,
            attachments: vec![],
        },
    );
    fake.expect("thread/read", thread.clone());
    fake.0.lock().unwrap().expected.push_back((
        "thread/resume",
        Err(NativeError::rejected("native_writer_busy")),
    ));
    let mut blocked = prompt.clone();
    blocked.client_cmd_id = "conflicting-writer".into();
    assert_eq!(
        host.handle_command(blocked).code.as_deref(),
        Some("native_writer_busy")
    );
    assert!(!host.sessions()[0].control_connected);

    fake.expect("thread/read", thread.clone());
    fake.expect("thread/resume", thread);
    fake.expect(
        "turn/start",
        json!({"turn": {"id": "turn", "status": "inProgress"}}),
    );
    let accepted = host.handle_command(prompt.clone());
    assert_eq!(accepted.status, "accepted");
    assert_eq!(
        accepted.result.as_ref().unwrap()["binding"]["control_connected"],
        true
    );
    assert_eq!(host.handle_command(prompt), accepted);
    let reject = control(&host, "busy-release", RemoteAction::ReleaseControl);
    assert_eq!(
        host.handle_command(reject).code.as_deref(),
        Some("session_busy_or_unknown")
    );

    fake.event(json!({"method": "turn/completed", "params": {
        "threadId": native_id, "turn": {"id": "turn", "status": "completed"}
    }}));
    host.poll().unwrap();
    fake.expect("thread/unsubscribe", json!({"status": "unsubscribed"}));
    let release = control(&host, "release", RemoteAction::ReleaseControl);
    assert_eq!(host.handle_command(release).status, "accepted");
    assert_eq!(
        host.sessions()[0].execution_state,
        ExecutionState::ReleasingControl
    );

    fake.event(json!({"method": "thread/status/changed", "params": {
        "threadId": native_id, "status": {"type": "idle"}
    }}));
    host.poll().unwrap();
    assert_eq!(
        host.sessions()[0].execution_state,
        ExecutionState::ReleasingControl
    );
    fake.event(json!({"method": "thread/closed", "params": {"threadId": native_id}}));
    host.poll().unwrap();
    assert_eq!(host.sessions()[0].execution_state, ExecutionState::Unknown);
    assert!(!host.sessions()[0].control_connected);
    let calls = &fake.0.lock().unwrap().calls;
    let params = &calls
        .iter()
        .find(|(method, _)| method == "thread/resume")
        .unwrap()
        .1;
    assert_eq!(params["config"]["thread_unload_delay_secs"], 1);
}

#[test]
fn restored_codex_binding_does_not_resume_on_runner_startup() {
    use agenthub_runner::remote_journal::{DurableHost, RemoteJournal};

    let (dir, fake, host) = setup();
    let path = dir.path().join("journal.db");
    let native_id = uuid::Uuid::new_v4().to_string();
    fake.expect(
        "thread/start",
        json!({"thread": {
            "id": native_id, "cwd": dir.path(), "status": {"type": "idle"}
        }}),
    );
    let command = connect(&dir, "hub", host.generation());
    let mut durable = DurableHost::new(host, RemoteJournal::open(&path).unwrap()).unwrap();
    assert_eq!(
        durable.handle_local_command(command).unwrap().status,
        "accepted"
    );
    drop(durable);

    let clean_transport = Fake::default();
    let restarted =
        NativeSessionHost::new(clean_transport.clone(), vec![dir.path().into()]).unwrap();
    let restored = DurableHost::new(restarted, RemoteJournal::open(&path).unwrap()).unwrap();
    let bindings = restored.snapshot().unwrap().sessions;
    assert_eq!(bindings[0].provider_session_id, native_id);
    assert!(!bindings[0].control_connected);
    assert!(clean_transport.0.lock().unwrap().calls.is_empty());
}

#[test]
fn question_resolved_event_preserves_question_id() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-q1");

    fake.event(json!({
        "id": 201,
        "method": "client/askQuestion",
        "params": {
            "threadId": "native-real",
            "turnId": "turn-q1",
            "prompt": "Continue?"
        }
    }));
    let asked_events = host.poll().unwrap();
    let asked = asked_events
        .iter()
        .find(|e| e.kind == "question_requested")
        .expect("question_requested event");
    let expected_qid = asked
        .question_id
        .clone()
        .expect("question_id on question_requested");

    fake.event(json!({
        "method": "serverRequest/resolved",
        "params": {
            "threadId": "native-real",
            "requestId": 201
        }
    }));
    let resolved_events = host.poll().unwrap();
    let resolved = resolved_events
        .iter()
        .find(|e| e.kind == "question_resolved")
        .expect("question_resolved event");
    assert_eq!(
        resolved.question_id.as_deref(),
        Some(expected_qid.as_str()),
        "question_resolved must preserve question_id"
    );
}

#[test]
fn interrupt_near_completion_treats_already_finished_native_error_as_idempotent_success() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-race-1");
    fake.fail(
        "turn/interrupt",
        NativeError::rejected("rpc_error_-32000: no active turn to interrupt"),
    );

    let receipt = host.handle_command(control(&host, "interrupt-race-1", RemoteAction::Interrupt));
    assert_eq!(receipt.status, "accepted", "{receipt:?}");
    assert_eq!(
        receipt
            .result
            .as_ref()
            .and_then(|v| v["already_completed"].as_bool()),
        Some(true)
    );
    let binding = host
        .sessions()
        .into_iter()
        .find(|s| s.hub_session_id == "hub")
        .unwrap();
    assert_eq!(binding.execution_state, ExecutionState::Idle);
    assert!(binding.current_turn_id.is_none());
}

#[test]
fn already_connected_connect_guards_mid_turn_snapshot_and_idle_initial_prompt() {
    let (dir, fake, mut host) = setup();
    bind(&dir, &fake, &mut host);
    start_turn(&fake, &mut host, "turn-active-1");
    let _ = host.poll().unwrap();

    // 1. Mid-turn reconnect without initial_prompt preserves active status and does not re-queue history/snapshot.
    let mut mid_turn_connect = connect(&dir, "hub", host.generation());
    mid_turn_connect.client_cmd_id = "reconnect-mid-turn".into();
    if let RemoteAction::Connect {
        mode,
        provider_session_id,
        ..
    } = &mut mid_turn_connect.command
    {
        *mode = ConnectMode::Resume;
        *provider_session_id = Some("native-real".into());
    }
    let mid_receipt = host.handle_command(mid_turn_connect.clone());
    assert_eq!(mid_receipt.status, "accepted", "{mid_receipt:?}");
    let mid_result = mid_receipt.result.unwrap();
    assert_eq!(
        mid_result["provider_response"]["thread"]["status"]["type"],
        "active"
    );
    assert_eq!(mid_result["binding"]["execution_state"], "running");
    let mid_events = host.poll().unwrap();
    assert!(
        !mid_events.iter().any(|e| e.kind == "history/snapshot"),
        "mid-turn reconnect must not re-enqueue history/snapshot"
    );

    // 2. Mid-turn reconnect with initial_prompt is rejected as busy instead of silently dropped.
    let mut busy_init = mid_turn_connect.clone();
    busy_init.client_cmd_id = "reconnect-mid-turn-init".into();
    if let RemoteAction::Connect { initial_prompt, .. } = &mut busy_init.command {
        *initial_prompt = Some(Box::new(
            serde_json::from_value(json!({"text": "too early"})).unwrap(),
        ));
    }
    let busy_receipt = host.handle_command(busy_init);
    assert_eq!(busy_receipt.status, "rejected");
    assert_eq!(
        busy_receipt.code.as_deref(),
        Some("session_busy_or_unknown")
    );

    // Complete the active turn so the connected session becomes idle.
    fake.event(json!({
        "method": "turn/completed",
        "params": {
            "threadId": "native-real",
            "turn": { "id": "turn-active-1", "status": "completed" }
        }
    }));
    let _ = host.poll().unwrap();

    // 3. Idle already-connected Connect with initial_prompt dispatches turn/start and preserves status.
    let mut idle_init = mid_turn_connect;
    idle_init.client_cmd_id = "reconnect-idle-init".into();
    if let RemoteAction::Connect { initial_prompt, .. } = &mut idle_init.command {
        *initial_prompt = Some(Box::new(
            serde_json::from_value(json!({"text": "follow-up via connect"})).unwrap(),
        ));
    }
    fake.expect(
        "turn/start",
        json!({"turn": {"id": "turn-active-2", "status": "inProgress"}}),
    );
    let idle_receipt = host.handle_command(idle_init);
    assert_eq!(idle_receipt.status, "accepted", "{idle_receipt:?}");
    let idle_result = idle_receipt.result.unwrap();
    assert_eq!(idle_result["turn"]["id"], "turn-active-2");
    assert_eq!(idle_result["binding"]["current_turn_id"], "turn-active-2");
    assert_eq!(idle_result["binding"]["execution_state"], "running");
    assert_eq!(
        idle_result["provider_response"]["thread"]["status"]["type"],
        "completed"
    );
}
