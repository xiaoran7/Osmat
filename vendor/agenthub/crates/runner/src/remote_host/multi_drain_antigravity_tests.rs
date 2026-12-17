use super::*;
#[cfg(unix)]
use std::fs;
use tempfile::tempdir;

#[test]
fn antigravity_host_creates_and_archives_an_idle_session_with_cli_available() {
    let workspace = tempdir().unwrap();
    let binary = workspace.path().join("agy-fixture");
    std::fs::File::create(&binary).unwrap();
    let mut transport = MultiProviderTransport::new(None);
    transport.antigravity_binary = binary;
    transport.skip_antigravity_daemon = true;
    let mut host = NativeSessionHost::new(transport, vec![workspace.path().into()]).unwrap();
    let workspace_id = crate::privacy::workspace_id_for_path(&workspace.path().to_string_lossy());
    let hub = "hub-antigravity";
    let generation = host.generation().to_owned();
    let receipt = host.handle_command(RemoteCommand {
        client_cmd_id: "create-antigravity".into(),
        hub_session_id: hub.into(),
        host_generation: Some(generation.clone()),
        command: RemoteAction::Connect {
            mode: ConnectMode::Create,
            workspace_path: workspace_id.into(),
            provider_session_id: None,
            model: Some("gemini-3.8-flash".into()),
            sandbox: CodexSandbox::ReadOnly,
            approval_policy: CodexApprovalPolicy::Untrusted,
            agent_type: Some("antigravity".into()),
            permission_mode: Some("acceptEdits".into()),
            initial_prompt: None,
        },
    });
    assert_eq!(receipt.status, "accepted", "{:?}", receipt.code);
    let binding = host
        .sessions()
        .into_iter()
        .find(|binding| binding.hub_session_id == hub)
        .unwrap();
    assert!(binding.provider_session_id.starts_with("antigravity_"));

    let receipt = host.handle_command(RemoteCommand {
        client_cmd_id: "archive-antigravity".into(),
        hub_session_id: hub.into(),
        host_generation: Some(generation),
        command: RemoteAction::SetArchived { archived: true },
    });
    assert_eq!(receipt.status, "accepted", "{:?}", receipt.code);
}

#[test]
fn unavailable_antigravity_rejects_launch_and_send_before_queuing_a_turn() {
    let dir = tempdir().unwrap();
    let mut transport = MultiProviderTransport::new(None);
    transport.antigravity_binary = dir.path().join("nonexistent-agy-bin");
    transport.skip_antigravity_daemon = true;

    let rejected = NativeError::rejected("antigravity_not_available");
    assert_eq!(
        transport.request(
            "thread/start",
            json!({"agentType": "antigravity", "cwd": dir.path(), "model": "gemini-3.8-flash"}),
        ),
        Err(rejected.clone())
    );
    assert_eq!(
        transport.request(
            "thread/resume",
            json!({"threadId": "antigravity_existing", "cwd": dir.path()}),
        ),
        Err(rejected.clone())
    );
    assert_eq!(
        transport.request(
            "turn/start",
            json!({
                "threadId": "antigravity_existing",
                "cwd": dir.path(),
                "input": [{ "type": "text", "text": "hello" }]
            }),
        ),
        Err(rejected)
    );
    assert!(transport.antigravity_active_turns.is_empty());
    assert!(transport.drain().unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn persistent_antigravity_session_supports_multi_turn_approvals_usage_and_interrupt() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let pid_file = dir.path().join("spawn_count.txt");
    let script_path = dir.path().join("mock-agy.sh");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, sys, time

with open({pid_file:?}, "a", encoding="utf-8") as f:
    f.write("spawn\n")

args = sys.argv[1:]
if "--version" in args:
    print("2.35.0 (Antigravity CLI)")
    sys.exit(0)

if "--input-format" not in args:
    sys.exit(2)

print(json.dumps({{"event": "init", "conversation_id": "real-ag-conv-1"}}), flush=True)
turn = 0
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    if msg.get("event") == "user":
        turn += 1
        content = msg["message"]["content"]
        if "SLEEP" in content:
            print(json.dumps({{"event": "step_update", "step_update": {{"thinking": "waiting before interrupt"}}}}), flush=True)
            time.sleep(10)
        elif turn == 1:
            print(json.dumps({{"event": "step_update", "step_update": {{"thinking": "planning patch"}}}}), flush=True)
            print(json.dumps({{"event": "step_update", "step_update": {{"tool_name": "edit_file", "state": "ACTIVE"}}}}), flush=True)
            print(json.dumps({{
                "event": "control_request",
                "request_id": "perm-1",
                "request": {{
                    "tool_name": "Edit",
                    "input": {{"file_path": "src/app.rs", "diff": "--- /Users/secret/src/app.rs\n+++ b/src/app.rs"}}
                }}
            }}), flush=True)
            resp = json.loads(sys.stdin.readline())
            assert resp["event"] == "control_response" and resp["decision"] == "accept"
            print(json.dumps({{"event": "step_update", "step_update": {{"text_delta": "Turn1: " + content}}}}), flush=True)
            print(json.dumps({{
                "event": "result",
                "result": {{
                    "conversation_id": "real-ag-conv-1",
                    "status": "SUCCESS",
                    "response": "Turn1: " + content,
                    "usage": {{"input_tokens": 300, "cache_read_tokens": 700, "output_tokens": 40}}
                }}
            }}), flush=True)
        else:
            print(json.dumps({{"event": "step_update", "step_update": {{"text_delta": "Turn2: " + content}}}}), flush=True)
            print(json.dumps({{
                "event": "result",
                "result": {{
                    "conversation_id": "real-ag-conv-1",
                    "status": "SUCCESS",
                    "response": "Turn2: " + content,
                    "usage": {{"input_tokens": 500, "cache_read_tokens": 1000, "output_tokens": 50}}
                }}
            }}), flush=True)
"#,
        pid_file = pid_file.to_string_lossy().to_string()
    );
    fs::write(&script_path, script).unwrap();
    let mut perms = fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).unwrap();

    let mut transport = MultiProviderTransport::new(None);
    transport.antigravity_binary = script_path.clone();

    let created = transport
        .request(
            "thread/start",
            json!({ "agentType": "antigravity", "cwd": dir.path(), "model": "gemini-3.8-flash" }),
        )
        .unwrap();
    let temp_sid = created["thread"]["id"].as_str().unwrap().to_string();

    transport
        .request(
            "turn/start",
            json!({
                "threadId": temp_sid,
                "cwd": dir.path(),
                "sessionExists": false,
                "permissionMode": "acceptEdits",
                "input": [{ "type": "text", "text": "hello-1" }]
            }),
        )
        .unwrap();

    let drain_until = |tr: &mut MultiProviderTransport, pred: &dyn Fn(&Value) -> bool| {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut all = Vec::new();
        while Instant::now() < deadline {
            let batch = tr.drain().unwrap();
            let hit = batch.iter().any(pred);
            all.extend(batch);
            if hit {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        all
    };

    let before_approve = drain_until(&mut transport, &|m| {
        m.get("method").and_then(Value::as_str) == Some("item/fileChange/requestApproval")
    });
    assert!(
        before_approve
            .iter()
            .any(|m| m["method"] == "item/reasoning/delta"),
        "missing reasoning delta: {before_approve:?}"
    );
    let req_msg = before_approve
        .iter()
        .find(|m| m["method"] == "item/fileChange/requestApproval")
        .unwrap();
    assert_eq!(req_msg["id"], "antigravity_req_perm-1");
    assert!(
        req_msg["params"]["diff"]
            .as_str()
            .unwrap()
            .contains("[local_path_redacted]")
    );

    transport
        .respond(
            json!("antigravity_req_perm-1"),
            json!({ "decision": "accept" }),
        )
        .unwrap();

    let after_approve = drain_until(&mut transport, &|m| {
        m.get("method").and_then(Value::as_str) == Some("turn/completed")
    });
    assert!(
        after_approve
            .iter()
            .any(|m| m["method"] == "thread/tokenUsage/updated"
                && m["params"]["tokenUsage"]["used"] == 1000),
        "missing token usage update: {after_approve:?}"
    );
    let done1 = after_approve
        .iter()
        .find(|m| m["method"] == "turn/completed")
        .unwrap();
    assert_eq!(done1["params"]["turn"]["status"], "completed");
    assert_eq!(
        done1["params"]["realSessionId"],
        "antigravity_real-ag-conv-1"
    );
    transport.reconcile_native_id(&temp_sid, done1["params"]["realSessionId"].as_str());

    transport
        .request(
            "turn/start",
            json!({
                "threadId": "antigravity_real-ag-conv-1",
                "cwd": dir.path(),
                "permissionMode": "acceptEdits",
                "input": [{ "type": "text", "text": "hello-2" }]
            }),
        )
        .unwrap();
    let turn2_events = drain_until(&mut transport, &|m| {
        m.get("method").and_then(Value::as_str) == Some("turn/completed")
    });
    let done2 = turn2_events
        .iter()
        .find(|m| m["method"] == "turn/completed")
        .unwrap();
    assert_eq!(done2["params"]["turn"]["output"], "Turn2: hello-2");
    let spawn_count = fs::read_to_string(&pid_file).unwrap().lines().count();
    assert_eq!(
        spawn_count, 1,
        "Turn 2 must reuse the live persistent process without respawning"
    );

    let turn3 = transport
        .request(
            "turn/start",
            json!({
                "threadId": "antigravity_real-ag-conv-1",
                "cwd": dir.path(),
                "permissionMode": "acceptEdits",
                "input": [{ "type": "text", "text": "SLEEP" }]
            }),
        )
        .unwrap();
    let turn3_id = turn3["turn"]["id"].as_str().unwrap().to_string();
    let _ = drain_until(&mut transport, &|m| {
        m.get("method").and_then(Value::as_str) == Some("item/reasoning/delta")
    });
    transport
        .request(
            "turn/interrupt",
            json!({ "threadId": "antigravity_real-ag-conv-1" }),
        )
        .unwrap();
    let turn3_events = drain_until(&mut transport, &|m| {
        m.get("method").and_then(Value::as_str) == Some("turn/completed")
    });
    let done3 = turn3_events
        .iter()
        .find(|m| m["method"] == "turn/completed")
        .unwrap();
    assert_eq!(done3["params"]["turn"]["id"], turn3_id);
    assert_eq!(done3["params"]["turn"]["status"], "interrupted");
}

#[test]
fn antigravity_multibyte_utf8_diff_truncates_safely_and_deduplicates_full_message() {
    let mut transport = MultiProviderTransport::new(None);
    let sid = "antigravity_utf8_test";
    let mut messages = Vec::new();

    // Non-ASCII diff exceeding 65536 bytes must never panic at a char boundary.
    let big_cjk_diff = "中".repeat(30_000);
    let approval_ev = json!({
        "event": "control_request",
        "request_id": "req-utf8",
        "request": {
            "tool_name": "edit_file",
            "input": { "file_path": "src/lib.rs", "diff": big_cjk_diff }
        }
    });
    transport.normalize_antigravity_stream_msg(sid, "turn-1", &approval_ev, "", &mut messages);
    let req = messages
        .iter()
        .find(|m| m["method"] == "item/fileChange/requestApproval")
        .expect("approval emitted");
    assert_eq!(
        transport
            .antigravity_pending_requests
            .get("req-utf8")
            .map(String::as_str),
        Some(sid)
    );
    let truncated_diff = req["params"]["diff"].as_str().unwrap();
    assert!(truncated_diff.len() <= 65536);

    // Once text_delta streams in this turn, a summary assistant full-text frame is skipped.
    messages.clear();
    transport.normalize_antigravity_stream_msg(
        sid,
        "turn-1",
        &json!({ "event": "step_update", "step_update": { "text_delta": "hello " } }),
        "",
        &mut messages,
    );
    transport.normalize_antigravity_stream_msg(
        sid,
        "turn-1",
        &json!({ "event": "assistant", "content": "hello world" }),
        "",
        &mut messages,
    );
    let deltas: Vec<_> = messages
        .iter()
        .filter(|m| m["method"] == "item/agentMessage/delta")
        .collect();
    assert_eq!(deltas.len(), 1);
    assert_eq!(deltas[0]["params"]["delta"], "hello ");
}

#[test]
fn antigravity_approval_routing_fails_closed_and_does_not_broadcast_unknown_requests() {
    assert_eq!(
        crate::remote_host::multi_transport::resolve_antigravity_control_decision(&json!({})),
        "decline"
    );
    assert_eq!(
        crate::remote_host::multi_transport::resolve_antigravity_control_decision(&json!({
            "decision": 123
        })),
        "decline"
    );
    assert_eq!(
        crate::remote_host::multi_transport::resolve_antigravity_control_decision(&json!({
            "decision": "accept"
        })),
        "accept"
    );
    assert_eq!(
        crate::remote_host::multi_transport::resolve_antigravity_control_decision(&json!({
            "answers": { "q": "yes" }
        })),
        "answer"
    );

    let mut transport = MultiProviderTransport::new(None);
    transport
        .antigravity_pending_requests
        .insert("known-1".to_string(), "antigravity_sess_a".to_string());

    // Missing owning session must reject with pending_request_not_found and retain mapping.
    let missing_owner = transport
        .respond(json!("antigravity_req_known-1"), json!({}))
        .unwrap_err();
    assert_eq!(missing_owner.code, "pending_request_not_found");
    assert!(!missing_owner.outcome_unknown);
    assert!(
        transport
            .antigravity_pending_requests
            .contains_key("known-1"),
        "failed respond must not drop pending request mapping"
    );

    // Unknown request id must also fail closed.
    let unknown_err = transport
        .respond(
            json!("antigravity_req_unknown-99"),
            json!({ "decision": "accept" }),
        )
        .unwrap_err();
    assert_eq!(unknown_err.code, "pending_request_not_found");

    // Malformed daemon request id must reject with invalid_daemon_request_id.
    let bad_daemon = transport
        .respond(
            json!("antigravity_daemon_req_badformat"),
            json!({ "decision": "accept" }),
        )
        .unwrap_err();
    assert_eq!(bad_daemon.code, "invalid_daemon_request_id");

    // Absent Codex transport returns rejected codex_provider_lost (not uncertain host_lost).
    let codex_err = transport
        .respond(json!(42), json!({ "decision": "accept" }))
        .unwrap_err();
    assert_eq!(codex_err.code, "codex_provider_lost");
    assert!(!codex_err.outcome_unknown);
}

#[cfg(unix)]
#[test]
fn antigravity_create_turn_interrupt_after_init_still_emits_real_session_id_and_evicts_dead_session()
 {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let script_path = dir.path().join("mock-agy-int.sh");
    let script = r#"#!/usr/bin/env python3
import json, sys, time
if "--version" in sys.argv[1:]:
    print("2.35.0")
    sys.exit(0)
print(json.dumps({"event": "init", "conversation_id": "init-only-conv-7"}), flush=True)
for raw in sys.stdin:
    if raw.strip():
        print(json.dumps({"event": "step_update", "step_update": {"thinking": "working"}}), flush=True)
        time.sleep(10)
"#;
    fs::write(&script_path, script).unwrap();
    let mut perms = fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).unwrap();

    let mut transport = MultiProviderTransport::new(None);
    transport.antigravity_binary = script_path;

    let created = transport
        .request(
            "thread/start",
            json!({ "agentType": "antigravity", "cwd": dir.path(), "model": "gemini-3.8-flash" }),
        )
        .unwrap();
    let temp_sid = created["thread"]["id"].as_str().unwrap().to_string();

    transport
        .request(
            "turn/start",
            json!({
                "threadId": temp_sid,
                "cwd": dir.path(),
                "sessionExists": false,
                "input": [{ "type": "text", "text": "hello" }]
            }),
        )
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut saw_reasoning = false;
    while Instant::now() < deadline {
        let msgs = transport.drain().unwrap();
        if msgs.iter().any(|m| m["method"] == "item/reasoning/delta") {
            saw_reasoning = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    assert!(saw_reasoning);

    transport
        .request("turn/interrupt", json!({ "threadId": temp_sid }))
        .unwrap();

    let mut events = Vec::new();
    let deadline2 = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline2 {
        let batch = transport.drain().unwrap();
        let done = batch.iter().any(|m| m["method"] == "turn/completed");
        events.extend(batch);
        if done {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let done = events
        .iter()
        .find(|m| m["method"] == "turn/completed")
        .expect("turn/completed emitted");
    assert_eq!(done["params"]["turn"]["status"], "interrupted");
    assert_eq!(
        done["params"]["realSessionId"],
        "antigravity_init-only-conv-7"
    );
    transport.reconcile_native_id(&temp_sid, done["params"]["realSessionId"].as_str());
    assert!(!transport.antigravity_sessions.contains_key(&temp_sid));
    assert!(
        !transport
            .antigravity_sessions
            .contains_key("antigravity_init-only-conv-7"),
        "dead interrupted session must be evicted even after key promotion"
    );
    assert!(
        transport
            .antigravity_known_real_ids
            .contains("antigravity_init-only-conv-7")
    );
}

#[test]
fn codex_transport_loss_drains_active_turns_and_pending_requests_without_killing_host() {
    let mut transport = MultiProviderTransport::new(None);
    transport
        .codex_active_turns
        .insert("codex-thread-1".into(), "turn-codex-1".into());
    transport
        .codex_pending_requests
        .insert("7".into(), ("codex-thread-1".into(), json!(7)));

    transport.handle_codex_transport_loss();
    let drained = transport.drain().unwrap();
    assert!(drained.iter().any(|m| {
        m["method"] == "serverRequest/resolved"
            && m["params"]["threadId"] == "codex-thread-1"
            && m["params"]["requestId"] == 7
    }));
    assert!(drained.iter().any(|m| {
        m["method"] == "error"
            && m["params"]["threadId"] == "codex-thread-1"
            && m["params"]["turnId"] == "turn-codex-1"
    }));
    assert!(drained.iter().any(|m| {
        m["method"] == "turn/completed"
            && m["params"]["threadId"] == "codex-thread-1"
            && m["params"]["turn"]["id"] == "turn-codex-1"
            && m["params"]["turn"]["status"] == "failed"
    }));
}

#[cfg(unix)]
#[test]
fn persistent_antigravity_silent_exit_emits_error_and_turn_completed() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let script_path = dir.path().join("mock-agy-silent-crash.sh");
    let script = r#"#!/usr/bin/env python3
import sys
if "--version" in sys.argv[1:]:
    print("2.35.0")
    sys.exit(0)
# Exit immediately after reading one line without emitting a result frame.
sys.stdin.readline()
sys.exit(1)
"#;
    fs::write(&script_path, script).unwrap();
    let mut perms = fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).unwrap();

    let mut transport = MultiProviderTransport::new(None);
    transport.antigravity_binary = script_path;
    transport.skip_antigravity_daemon = true;

    let created = transport
        .request(
            "thread/start",
            json!({ "agentType": "antigravity", "cwd": dir.path() }),
        )
        .unwrap();
    let sid = created["thread"]["id"].as_str().unwrap().to_string();
    transport
        .request(
            "turn/start",
            json!({
                "threadId": sid,
                "cwd": dir.path(),
                "sessionExists": false,
                "input": [{ "type": "text", "text": "crash now" }]
            }),
        )
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut saw_error = false;
    let mut saw_failed_done = false;
    while Instant::now() < deadline && !(saw_error && saw_failed_done) {
        for msg in transport.drain().unwrap() {
            if msg["method"] == "error" && msg["params"]["threadId"] == sid {
                saw_error = true;
            }
            if msg["method"] == "turn/completed"
                && msg["params"]["threadId"] == sid
                && msg["params"]["turn"]["status"] == "failed"
            {
                saw_failed_done = true;
            }
        }
        if !(saw_error && saw_failed_done) {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    assert!(saw_error, "silent exit must emit error");
    assert!(
        saw_failed_done,
        "silent exit must emit failed turn/completed"
    );
    assert!(!transport.antigravity_active_turns.contains_key(&sid));
}

#[test]
fn stale_turn_id_interrupt_does_not_cancel_newer_turn_across_providers() {
    let mut transport = MultiProviderTransport::new(None);
    let claude_cancel = Arc::new(AtomicBool::new(false));
    transport
        .claude_active_turns
        .insert("claude_s1".into(), "turn-new".into());
    transport
        .claude_cancels
        .insert("claude_s1".into(), claude_cancel.clone());
    let resp = transport
        .request(
            "turn/interrupt",
            json!({"threadId": "claude_s1", "turnId": "turn-old"}),
        )
        .unwrap();
    assert_eq!(resp["stale_turn"], json!(true));
    assert!(!claude_cancel.load(Ordering::SeqCst));

    let agy_cancel = Arc::new(AtomicBool::new(false));
    transport
        .antigravity_active_turns
        .insert("antigravity_s1".into(), "turn-new".into());
    transport
        .antigravity_cancels
        .insert("antigravity_s1".into(), agy_cancel.clone());
    let resp2 = transport
        .request(
            "turn/interrupt",
            json!({"threadId": "antigravity_s1", "turnId": "turn-old"}),
        )
        .unwrap();
    assert_eq!(resp2["stale_turn"], json!(true));
    assert!(!agy_cancel.load(Ordering::SeqCst));

    // When active turn is already gone, interrupt with turnId returns already_completed.
    let resp3 = transport
        .request(
            "turn/interrupt",
            json!({"threadId": "claude_done", "turnId": "turn-old"}),
        )
        .unwrap();
    assert_eq!(resp3["already_completed"], json!(true));
}

#[test]
fn atomic_connect_with_initial_prompt_starts_turn_and_rolls_back_on_failure() {
    #[derive(Default)]
    struct StubTransport {
        fail_turn: bool,
        history_reads: usize,
        started_turns: usize,
    }
    impl NativeTransport for StubTransport {
        fn request(&mut self, method: &str, params: Value) -> Result<Value, NativeError> {
            match method {
                "thread/start" => Ok(json!({
                    "thread": {
                        "id": "antigravity_real-123",
                        "cwd": params["cwd"],
                        "status": { "type": "idle" }
                    }
                })),
                "thread/read" => {
                    self.history_reads += 1;
                    Ok(json!({
                        "thread": {
                            "id": params["threadId"],
                            "cwd": params["cwd"],
                            "status": { "type": "idle" }
                        }
                    }))
                }
                "thread/resume" => Ok(json!({
                    "thread": {
                        "id": params["threadId"],
                        "cwd": params["cwd"],
                        "status": { "type": "idle" }
                    }
                })),
                "turn/start" => {
                    if self.fail_turn {
                        return Err(NativeError::rejected("external_session_not_resumable"));
                    }
                    self.started_turns += 1;
                    Ok(json!({
                        "turn": {
                            "id": format!("turn-{}", self.started_turns),
                            "status": { "type": "inProgress" }
                        }
                    }))
                }
                _ => Ok(json!({})),
            }
        }
        fn respond(&mut self, _: Value, _: Value) -> Result<(), NativeError> {
            Ok(())
        }
        fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
            Ok(Vec::new())
        }
    }

    let workspace = tempfile::tempdir().unwrap();
    let ws_id = crate::privacy::workspace_id_for_path(&workspace.path().to_string_lossy());

    // 1. Atomic Create + initial_prompt succeeds in one command and emits userMessage
    let mut host =
        NativeSessionHost::new(StubTransport::default(), vec![workspace.path().to_owned()])
            .unwrap();
    let generation = host.generation().to_owned();
    let receipt = host.handle_command(RemoteCommand {
        client_cmd_id: "cmd-atomic-ok".into(),
        hub_session_id: "hub-atomic".into(),
        host_generation: Some(generation.clone()),
        command: RemoteAction::Connect {
            mode: ConnectMode::Create,
            workspace_path: ws_id.clone().into(),
            provider_session_id: None,
            model: None,
            sandbox: CodexSandbox::WorkspaceWrite,
            approval_policy: CodexApprovalPolicy::OnRequest,
            agent_type: Some("antigravity".into()),
            permission_mode: None,
            initial_prompt: Some(Box::new(InitialPrompt {
                text: "optimize parser".into(),
                effort: None,
                model: None,
                permission_mode: None,
                attachments: Vec::new(),
            })),
        },
    });
    assert_eq!(receipt.status, "accepted", "{:?}", receipt.code);
    let result = receipt.result.expect("receipt result");
    assert_eq!(result["turn"]["id"], json!("turn-1"));
    assert_eq!(result["binding"]["execution_state"], json!("running"));
    assert_eq!(result["binding"]["current_turn_id"], json!("turn-1"));
    let polled = host.poll().unwrap();
    assert!(polled.iter().any(|e| {
        e.kind == "item/completed"
            && e.raw["params"]["item"]["type"] == json!("userMessage")
            && e.raw["params"]["item"]["text"] == json!("optimize parser")
    }));

    // 2. Atomic Create + failing initial_prompt rolls back empty binding so no orphan leaks
    let mut fail_host = NativeSessionHost::new(
        StubTransport {
            fail_turn: true,
            ..Default::default()
        },
        vec![workspace.path().to_owned()],
    )
    .unwrap();
    let fail_gen = fail_host.generation().to_owned();
    let fail_receipt = fail_host.handle_command(RemoteCommand {
        client_cmd_id: "cmd-atomic-fail".into(),
        hub_session_id: "hub-fail".into(),
        host_generation: Some(fail_gen),
        command: RemoteAction::Connect {
            mode: ConnectMode::Create,
            workspace_path: ws_id.into(),
            provider_session_id: None,
            model: None,
            sandbox: CodexSandbox::WorkspaceWrite,
            approval_policy: CodexApprovalPolicy::OnRequest,
            agent_type: Some("antigravity".into()),
            permission_mode: None,
            initial_prompt: Some(Box::new(InitialPrompt {
                text: "must not be swallowed".into(),
                effort: None,
                model: None,
                permission_mode: None,
                attachments: Vec::new(),
            })),
        },
    });
    assert_eq!(fail_receipt.status, "rejected");
    assert_eq!(
        fail_receipt.code.as_deref(),
        Some("external_session_not_resumable")
    );
    assert!(fail_host.sessions().is_empty());
}
