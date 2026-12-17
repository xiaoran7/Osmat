use super::claude_tool_normalize::*;
use super::multi_request_claude::ClaudePendingRequest;
use super::*;
use crate::remote_journal::projection::projected_event_raw;

fn make_host_event(kind: &str, raw: Value) -> HostEvent {
    HostEvent {
        event_id: "evt_1".into(),
        host_generation: "gen_1".into(),
        hub_session_id: Some("hub_1".into()),
        provider_session_id: Some("acp_1".into()),
        kind: kind.into(),
        raw,
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    }
}

#[test]
fn claude_tool_classification_maps_bash_edit_and_generic_tools() {
    let (ty, cmd, path, _) = classify_claude_tool("Bash", &json!({ "command": "cargo test" }));
    assert_eq!(ty, "commandExecution");
    assert_eq!(cmd.as_deref(), Some("cargo test"));
    assert_eq!(path, None);

    let (ty, cmd, path, _) = classify_claude_tool("Edit", &json!({ "file_path": "src/main.rs" }));
    assert_eq!(ty, "fileChange");
    assert_eq!(cmd, None);
    assert_eq!(path.as_deref(), Some("src/main.rs"));

    let (ty, cmd, path, inp) = classify_claude_tool("Read", &json!({ "file_path": "README.md" }));
    assert_eq!(ty, "toolCall");
    assert_eq!(cmd, None);
    assert_eq!(path, None);
    assert!(inp.unwrap_or_default().contains("README.md"));
}

#[test]
fn claude_tool_item_obeys_gateway_allowlist_for_file_change_and_tool_call() {
    let edit_tool = ClaudePendingTool {
        id: "toolu_edit_1".into(),
        turn_id: "turn_1".into(),
        item_type: "fileChange".into(),
        name: "Edit".into(),
        command: None,
        path: Some("src/lib.rs".into()),
        input: Some("{\"file_path\":\"src/lib.rs\"}".into()),
        description: None,
        background: false,
    };
    let item = build_claude_tool_item(&edit_tool, "completed", Some("Applied edit"));
    assert_eq!(item["type"], "fileChange");
    assert_eq!(item["path"], "src/lib.rs");
    assert_eq!(item["output"], "Applied edit");
    assert!(
        item.get("input").is_none(),
        "fileChange completed item must not include input (Gateway allowlist)"
    );

    let read_tool = ClaudePendingTool {
        id: "toolu_read_1".into(),
        turn_id: "turn_1".into(),
        item_type: "toolCall".into(),
        name: "Read".into(),
        command: None,
        path: None,
        input: Some("{\"file_path\":\"Cargo.toml\"}".into()),
        description: None,
        background: false,
    };
    let read_item = build_claude_tool_item(&read_tool, "completed", Some("[package]"));
    assert_eq!(read_item["type"], "toolCall");
    assert_eq!(read_item["name"], "Read");
    assert_eq!(read_item["tool"], "Read");
    assert_eq!(read_item["output"], "[package]");
}

#[test]
fn claude_tool_result_extracts_string_and_block_array() {
    assert_eq!(
        extract_claude_tool_result_text(Some(&json!("ok\nline2"))).as_deref(),
        Some("ok\nline2")
    );
    let blocks = json!([
        { "type": "text", "text": "first" },
        { "type": "text", "text": "second" }
    ]);
    assert_eq!(
        extract_claude_tool_result_text(Some(&blocks)).as_deref(),
        Some("first\nsecond")
    );
    assert_eq!(extract_claude_tool_result_text(Some(&json!("   "))), None);
}

#[test]
fn flush_claude_pending_tools_closes_open_tools_and_clears_bucket() {
    let mut map = HashMap::new();
    map.insert(
        "claude_s1".to_string(),
        vec![ClaudePendingTool {
            id: "toolu_1".into(),
            turn_id: "t1".into(),
            item_type: "commandExecution".into(),
            name: "Bash".into(),
            command: Some("ls".into()),
            path: None,
            input: None,
            description: None,
            background: false,
        }],
    );
    let mut out = Vec::new();
    flush_claude_pending_tools(&mut map, "claude_s1", false, &mut out);
    assert!(map.is_empty());
    assert_eq!(out.len(), 1);
    assert_eq!(out[0]["method"], "item/completed");
    assert_eq!(out[0]["params"]["item"]["type"], "commandExecution");
    assert_eq!(out[0]["params"]["item"]["status"], "completed");
}

#[test]
fn promote_claude_real_session_id_migrates_state_without_orphans() {
    let mut transport = MultiProviderTransport::new(None);
    let temp = "claude_temp-uuid".to_string();
    let real = "claude_real-uuid".to_string();
    transport
        .claude_cached_cwds
        .insert(temp.clone(), PathBuf::from("/tmp/ws"));
    transport
        .claude_cached_models
        .insert(temp.clone(), "claude-sonnet-5".into());
    transport.claude_desktop_sessions.insert(temp.clone());
    transport.claude_pending_tools.insert(
        temp.clone(),
        vec![ClaudePendingTool {
            id: "toolu_x".into(),
            turn_id: "turn_1".into(),
            item_type: "toolCall".into(),
            name: "Grep".into(),
            command: None,
            path: None,
            input: None,
            description: None,
            background: false,
        }],
    );
    transport.claude_pending_requests.insert(
        "req_1".into(),
        ClaudePendingRequest {
            session_id: temp.clone(),
            input: json!({"pattern": "needle"}),
        },
    );

    transport.promote_claude_real_session_id(&temp, &real);

    assert!(!transport.claude_cached_cwds.contains_key(&temp));
    assert_eq!(
        transport.claude_cached_cwds.get(&real),
        Some(&PathBuf::from("/tmp/ws"))
    );
    assert_eq!(
        transport
            .claude_cached_models
            .get(&real)
            .map(String::as_str),
        Some("claude-sonnet-5")
    );
    assert!(transport.claude_desktop_sessions.contains(&real));
    assert!(transport.claude_known_real_ids.contains(&real));
    assert_eq!(
        transport.claude_pending_tools.get(&real).map(Vec::len),
        Some(1)
    );
    assert_eq!(
        transport
            .claude_pending_requests
            .get("req_1")
            .map(|pending| pending.session_id.as_str()),
        Some(real.as_str())
    );
    assert_eq!(
        transport
            .claude_pending_requests
            .get("req_1")
            .unwrap()
            .input,
        json!({"pattern": "needle"})
    );
}

#[test]
fn claude_permission_response_preserves_tool_input_and_normalizes_choices() {
    let pending = ClaudePendingRequest {
        session_id: "claude_test".into(),
        input: json!({"questions": [{"question": "Colors?", "multiSelect": true}]}),
    };
    assert_eq!(
        pending.permission_response(json!({"answers": {"Colors?": ["Blue", "Green"]}})),
        json!({"behavior": "allow", "updatedInput": {
            "questions": [{"question": "Colors?", "multiSelect": true}],
            "answers": {"Colors?": "Blue, Green"}
        }})
    );
    assert_eq!(
        pending.permission_response(json!({"decision": "accept"}))["updatedInput"],
        pending.input
    );
    let declined = pending.permission_response(json!({"decision": "decline"}));
    assert_eq!(declined["behavior"], "deny");
    assert!(declined["message"].as_str().is_some());
}

#[test]
fn projection_accepts_both_string_and_object_turn_status_and_output_field() {
    let str_turn = make_host_event(
        "turn/completed",
        json!({
            "method": "turn/completed",
            "params": {
                "threadId": "acp_1",
                "turn": { "id": "turn_1", "status": "failed" }
            }
        }),
    );
    let proj_str = projected_event_raw(&str_turn).expect("string status projects");
    assert_eq!(proj_str["params"]["turn"]["status"], "failed");

    let obj_turn = make_host_event(
        "turn/completed",
        json!({
            "method": "turn/completed",
            "params": {
                "threadId": "acp_1",
                "turn": { "id": "turn_2", "status": { "type": "completed" } }
            }
        }),
    );
    let proj_obj = projected_event_raw(&obj_turn).expect("object status projects");
    assert_eq!(proj_obj["params"]["turn"]["status"], "completed");

    let cmd_done = make_host_event(
        "item/completed",
        json!({
            "method": "item/completed",
            "params": {
                "threadId": "acp_1",
                "turnId": "turn_1",
                "itemId": "tc_1",
                "item": {
                    "id": "tc_1",
                    "type": "commandExecution",
                    "command": "echo hi",
                    "output": "hi",
                    "status": "completed"
                }
            }
        }),
    );
    let proj_cmd = projected_event_raw(&cmd_done).expect("commandExecution projects");
    assert_eq!(proj_cmd["params"]["item"]["output"], "hi");
}

#[test]
fn promote_claude_real_session_id_migrates_active_turn_state_mid_turn() {
    let mut transport = MultiProviderTransport::new(None);
    let temp = "claude_temp_midturn".to_string();
    let real = "claude_real_midturn".to_string();
    transport
        .claude_active_turns
        .insert(temp.clone(), "turn_42".to_string());
    transport
        .claude_cancels
        .insert(temp.clone(), Arc::new(AtomicBool::new(false)));
    transport.claude_turn_emitted_text.insert(temp.clone());
    transport.claude_turn_streamed_deltas.insert(temp.clone());
    transport.claude_pending_tools.insert(
        temp.clone(),
        vec![ClaudePendingTool {
            id: "tool_old".into(),
            turn_id: "turn_42".into(),
            item_type: "toolCall".into(),
            name: "Read".into(),
            command: None,
            path: None,
            input: None,
            description: None,
            background: false,
        }],
    );
    transport.claude_pending_tools.insert(
        real.clone(),
        vec![ClaudePendingTool {
            id: "tool_new".into(),
            turn_id: "turn_42".into(),
            item_type: "fileChange".into(),
            name: "Write".into(),
            command: None,
            path: Some("pelican.html".into()),
            input: None,
            description: None,
            background: false,
        }],
    );

    transport.promote_claude_real_session_id(&temp, &real);

    assert!(!transport.claude_active_turns.contains_key(&temp));
    assert_eq!(
        transport.claude_active_turns.get(&real).map(String::as_str),
        Some("turn_42")
    );
    assert!(!transport.claude_cancels.contains_key(&temp));
    assert!(transport.claude_cancels.contains_key(&real));
    assert!(!transport.claude_turn_emitted_text.contains(&temp));
    assert!(transport.claude_turn_emitted_text.contains(&real));
    assert!(!transport.claude_turn_streamed_deltas.contains(&temp));
    assert!(transport.claude_turn_streamed_deltas.contains(&real));
    let tools = transport.claude_pending_tools.get(&real).unwrap();
    let ids: Vec<&str> = tools.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, vec!["tool_old", "tool_new"]);
}

#[test]
fn thread_reconciled_updates_binding_provider_id_mid_turn_without_ending_turn() {
    struct NoopTransport;
    impl NativeTransport for NoopTransport {
        fn request(&mut self, _method: &str, _params: Value) -> Result<Value, NativeError> {
            Ok(json!({}))
        }
        fn respond(&mut self, _id: Value, _result: Value) -> Result<(), NativeError> {
            Ok(())
        }
        fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
            Ok(Vec::new())
        }
    }

    let ws = std::env::temp_dir();
    let mut host = NativeSessionHost::new(NoopTransport, vec![ws.clone()]).expect("host");
    let temp = "claude_temp_1".to_string();
    let real = "claude_real_1".to_string();
    let binding = SessionBinding {
        hub_session_id: "hub_claude_1".into(),
        provider_session_id: temp.clone(),
        workspace_path: ws,
        host_generation: host.generation().to_string(),
        control_connected: true,
        execution_state: ExecutionState::Running,
        current_turn_id: Some("turn_1".into()),
    };
    host.sessions.insert("hub_claude_1".into(), binding);
    host.native_to_hub
        .insert(temp.clone(), "hub_claude_1".into());

    let evt = host.consume(json!({
        "method": "thread/reconciled",
        "params": {
            "threadId": temp,
            "realSessionId": real
        }
    }));

    assert_eq!(evt.kind, "thread/reconciled");
    assert_eq!(evt.provider_session_id.as_deref(), Some("claude_real_1"));
    let updated = evt.binding.expect("reconciled binding");
    assert_eq!(updated.provider_session_id, "claude_real_1");
    assert_eq!(updated.execution_state, ExecutionState::Running);
    assert_eq!(updated.current_turn_id.as_deref(), Some("turn_1"));
    assert_eq!(
        host.native_to_hub.get("claude_real_1").map(String::as_str),
        Some("hub_claude_1")
    );
    assert!(!host.native_to_hub.contains_key("claude_temp_1"));

    // Subsequent approval event using the promoted real ID must resolve to the same hub session!
    let appr_evt = host.consume(json!({
        "id": "claude_req_1",
        "method": "item/fileChange/requestApproval",
        "params": {
            "threadId": "claude_real_1",
            "turnId": "turn_1",
            "toolName": "Write",
            "filePath": "pelican.html",
            "availableDecisions": ["accept", "decline"]
        }
    }));
    assert_eq!(appr_evt.kind, "approval_requested");
    assert_eq!(appr_evt.hub_session_id.as_deref(), Some("hub_claude_1"));
    assert_eq!(host.pending_approvals().len(), 1);
}

#[test]
fn flush_claude_pending_tools_preserves_running_background_task() {
    let mut map = HashMap::new();
    map.insert(
        "claude_bg".to_string(),
        vec![ClaudePendingTool {
            id: "toolu_bg".into(),
            turn_id: "t1".into(),
            item_type: "commandExecution".into(),
            name: "Bash".into(),
            command: Some("sleep 60".into()),
            path: None,
            input: None,
            description: None,
            background: true,
        }],
    );
    let mut out = Vec::new();
    flush_claude_pending_tools(&mut map, "claude_bg", false, &mut out);
    assert!(
        out.is_empty(),
        "running background tools must stay running after turn end"
    );
}

#[test]
fn claude_segmented_item_ids_and_bg_task_completion_lifecycle() {
    assert_eq!(
        claude_segmented_item_id("claude_msg", "t1", 0),
        "claude_msg:t1"
    );
    assert_eq!(
        claude_segmented_item_id("claude_msg", "t1", 1),
        "claude_msg:t1:1"
    );

    let mut bg_map = HashMap::new();
    let active_turns = HashMap::new();
    let tool = ClaudePendingTool {
        id: "toolu_bg_1".into(),
        turn_id: "t1".into(),
        item_type: "commandExecution".into(),
        name: "Bash".into(),
        command: Some("cargo bench".into()),
        path: None,
        input: None,
        description: Some("Run bench".into()),
        background: true,
    };
    record_claude_bg_launch(
        &mut bg_map,
        "claude_s1",
        tool,
        Some("Command running in background with ID: b_99"),
    );
    assert!(has_active_claude_bg_tools(
        &bg_map,
        "claude_s1",
        "claude_s1"
    ));

    let sys_event = json!({
        "type": "system",
        "subtype": "task_notification",
        "task_id": "b_99",
        "status": "completed",
        "summary": "Benchmark finished"
    });
    let (tid, failed, summary) = parse_claude_system_task_event(&sys_event).expect("parsed");
    assert_eq!(tid.as_deref(), Some("b_99"));
    assert!(!failed);

    let mut out = Vec::new();
    let closed = handle_claude_task_completion(
        &mut bg_map,
        &active_turns,
        "claude_s1",
        "claude_s1",
        tid.as_deref(),
        failed,
        summary.as_deref(),
        &mut out,
    );
    assert!(closed);
    assert!(!has_active_claude_bg_tools(
        &bg_map,
        "claude_s1",
        "claude_s1"
    ));
    assert_eq!(out.len(), 2);
    assert_eq!(out[0]["method"], "item/completed");
    assert_eq!(out[0]["params"]["item"]["status"], "completed");
    assert_eq!(out[0]["params"]["item"]["background"], false);
    assert_eq!(out[1]["method"], "thread/status/changed");
    assert_eq!(out[1]["params"]["status"]["type"], "idle");
}

#[test]
fn codex_live_bg_process_rewrites_started_keeps_active_and_closes_on_exit() {
    let mut bg_map = HashMap::new();
    let active_turns = HashMap::new();

    // 1. Codex app-server emits item/completed with "Process running with session ID 4455" + turn/completed
    let mut batch1 = vec![
        json!({
            "method": "item/completed",
            "params": {
                "threadId": "cx-1",
                "turnId": "turn-1",
                "itemId": "cmd-1",
                "item": {
                    "id": "cmd-1",
                    "type": "commandExecution",
                    "command": "cargo test --release",
                    "status": "completed",
                    "aggregatedOutput": "Process running with session ID 4455"
                }
            }
        }),
        json!({
            "method": "turn/completed",
            "params": {
                "threadId": "cx-1",
                "turn": { "id": "turn-1", "status": "completed" }
            }
        }),
    ];
    super::multi_drain::normalize_codex_live_bg_events(&mut bg_map, &active_turns, &mut batch1);
    assert_eq!(batch1[0]["method"], "item/started");
    assert_eq!(batch1[0]["params"]["item"]["status"], "running");
    assert_eq!(batch1[0]["params"]["item"]["background"], true);
    assert_eq!(batch1.last().unwrap()["method"], "thread/status/changed");
    assert_eq!(batch1.last().unwrap()["params"]["status"]["type"], "active");

    // 2. Subsequent write_stdin reports exit code 0 -> closes cmd-1 and marks thread idle
    let mut batch2 = vec![json!({
        "method": "item/completed",
        "params": {
            "threadId": "cx-1",
            "turnId": "turn-2",
            "itemId": "cmd-2",
            "item": {
                "id": "cmd-2",
                "type": "commandExecution",
                "command": "{\"session_id\": 4455}",
                "status": "completed",
                "aggregatedOutput": "Process exited with code 0"
            }
        }
    })];
    super::multi_drain::normalize_codex_live_bg_events(&mut bg_map, &active_turns, &mut batch2);
    assert!(bg_map.is_empty());
    assert!(batch2.iter().any(|e| {
        e["method"] == "item/completed"
            && e["params"]["itemId"] == "cmd-1"
            && e["params"]["item"]["status"] == "completed"
            && e["params"]["item"]["background"] == false
    }));
    assert!(batch2.iter().any(|e| {
        e["method"] == "thread/status/changed" && e["params"]["status"]["type"] == "idle"
    }));
}

#[test]
fn codex_enrich_propagates_active_child_subagent_status_to_parent() {
    let mut items = vec![
        json!({
            "id": "parent-1",
            "provider": "codex",
            "status": { "type": "idle" }
        }),
        json!({
            "id": "child-1",
            "provider": "codex",
            "parentThreadId": "parent-1",
            "status": { "type": "active" }
        }),
    ];
    crate::collectors::codex_enrich::enrich_codex_thread_items_with_index(
        &mut items,
        &HashMap::new(),
    );
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "parent-1");
    assert_eq!(items[0]["status"]["type"], "active");
}

#[test]
fn codex_live_bg_closes_on_json_object_input_and_updates_output() {
    let mut bg_map = HashMap::new();
    let active_turns = HashMap::new();
    let mut batch1 = vec![json!({
        "method": "item/completed",
        "params": {
            "threadId": "thr-obj",
            "turnId": "t1",
            "itemId": "cmd-obj-1",
            "item": {
                "id": "cmd-obj-1",
                "type": "commandExecution",
                "command": ["bash", "-lc", "sleep 30"],
                "status": "completed",
                "aggregatedOutput": "Process running with session ID 9091"
            }
        }
    })];
    super::multi_drain::normalize_codex_live_bg_events(&mut bg_map, &active_turns, &mut batch1);
    assert_eq!(batch1[0]["method"], "item/started");
    assert_eq!(bg_map.get("thr-obj").map(Vec::len), Some(1));

    // write_stdin with JSON object input (not string)
    let mut batch2 = vec![json!({
        "method": "item/completed",
        "params": {
            "threadId": "thr-obj",
            "turnId": "t2",
            "itemId": "ws-obj-1",
            "item": {
                "id": "ws-obj-1",
                "type": "toolCall",
                "input": { "session_id": 9091, "chars": "" },
                "status": "completed",
                "output": "Process exited with code 0\nall green"
            }
        }
    })];
    super::multi_drain::normalize_codex_live_bg_events(&mut bg_map, &active_turns, &mut batch2);
    assert!(bg_map.is_empty());
    let closed = batch2
        .iter()
        .find(|e| e["method"] == "item/completed" && e["params"]["itemId"] == "cmd-obj-1")
        .expect("paired background item closed");
    assert_eq!(closed["params"]["item"]["background"], false);
    assert!(
        closed["params"]["item"]["output"]
            .as_str()
            .is_some_and(|s| s.contains("Process exited with code 0"))
    );
    assert!(closed["params"]["item"].get("aggregatedOutput").is_none());
}
