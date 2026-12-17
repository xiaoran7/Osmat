use super::*;

#[test]
fn session_id_validation_rejects_paths() {
    assert!(validate_session_id("019abc-session_1").is_ok());
    assert!(validate_session_id("../auth.json").is_err());
    assert!(validate_session_id("bad\nvalue").is_err());
}

#[test]
fn tool_call_label_extracts_key_arguments_and_questions() {
    let bash_input = json!({"command": "cargo test -p runner"});
    assert_eq!(
        tool_call_label("Bash", Some(&bash_input)),
        "Bash: cargo test -p runner"
    );

    let question_input = json!({
        "questions": [
            {
                "question": "Which framework to use?",
                "header": "Framework"
            }
        ]
    });
    assert_eq!(
        tool_call_label("AskUserQuestion", Some(&question_input)),
        "AskUserQuestion: Which framework to use?"
    );

    let todo_input = json!({
        "todos": ["task 1", "task 2", "task 3"]
    });
    assert_eq!(
        tool_call_label("TodoWrite", Some(&todo_input)),
        "TodoWrite: 3 项待办"
    );
}

#[test]
fn local_conversation_parser_supports_provider_native_message_shapes() {
    let claude = json!({"type":"user","message":{"content":[{"type":"text","text":"你好"}]}});
    let codex = json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"已完成"}]}});
    let antigravity =
        json!({"type":"USER_INPUT","content":"<USER_REQUEST>修复乱码</USER_REQUEST>"});

    assert_eq!(
        local_conversation_message(&claude),
        Some(("user", "你好".into()))
    );
    assert_eq!(
        local_conversation_message(&codex),
        Some(("assistant", "已完成".into()))
    );
    assert_eq!(
        local_conversation_message(&antigravity),
        Some(("user", "<USER_REQUEST>修复乱码</USER_REQUEST>".into()))
    );
}

#[test]
fn compact_summary_never_reaches_the_conversation() {
    // Exactly what Claude Code writes when it auto-compacts: a `user`
    // record holding the condensed history of everything said so far.
    let summary = json!({
        "type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,
        "turnOrigin":"sdk","message":{"role":"user","content":
        "This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n1. Primary Request and Intent:\n   - SECRET_CONDENSED_HISTORY"}
    });
    let boundary = json!({
        "type":"system","subtype":"compact_boundary","level":"info",
        "content":"Conversation compacted",
        "compactMetadata":{"trigger":"auto","preTokens":177701,"postTokens":14111,
            "cumulativeDroppedTokens":163590,"durationMs":104470}
    });

    assert!(normalize_local_conversation_items(&summary).is_empty());

    // The boundary itself is a status row, not leaked content.
    let items = normalize_local_conversation_items(&boundary);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["kind"], "status");
    assert_eq!(items[0]["role"], "system");
    assert_eq!(items[0]["label"], "上下文压缩");
    assert!(items[0]["content"].as_str().unwrap().contains("163k"));
    assert!(
        !items[0]["content"]
            .as_str()
            .unwrap()
            .contains("SECRET_CONDENSED_HISTORY")
    );

    // A boundary without a reported token count still renders.
    let bare =
        json!({"type":"system","subtype":"compact_boundary","content":"Conversation compacted"});
    assert_eq!(normalize_local_conversation_items(&bare).len(), 1);

    // An ordinary user turn is unaffected by the filter.
    let prompt = json!({"type":"user","message":{"content":"你好"}});
    assert_eq!(normalize_local_conversation_items(&prompt).len(), 1);
}

#[test]
fn token_counts_format_like_the_official_client() {
    assert_eq!(format_token_count(999), "999");
    assert_eq!(format_token_count(1_000), "1k");
    assert_eq!(format_token_count(163_590), "163k");
    assert_eq!(format_token_count(1_500_000), "1.5M");
}

#[test]
fn local_conversation_normalizer_filters_control_markup_and_keeps_tools() {
    let caveat = json!({"type":"user","message":{"content":"<local-command-caveat>internal only</local-command-caveat>"}});
    let command = json!({"type":"user","message":{"content":"<command-name>/compact</command-name><command-message>compact</command-message>"}});
    let claude = json!({"type":"assistant","message":{"content":[
        {"type":"text","text":"- 完成一项\n- 完成二项"},
        {"type":"tool_use","name":"Read","input":{"file_path":"README.md"}}
    ]}});
    let codex = json!({"type":"response_item","payload":{"type":"command_execution","command":"cargo test","status":"completed","aggregated_output":"ok"}});

    assert!(normalize_local_conversation_items(&caveat).is_empty());
    assert_eq!(
        normalize_local_conversation_items(&command)[0]["kind"],
        "command"
    );
    let claude_items = normalize_local_conversation_items(&claude);
    assert_eq!(claude_items[0]["kind"], "message");
    assert_eq!(claude_items[1]["kind"], "tool");
    assert_eq!(
        normalize_local_conversation_items(&codex)[0]["label"],
        "cargo test"
    );
}

#[test]
fn local_text_decoder_handles_utf8_and_utf16_without_mojibake() {
    assert_eq!(decode_local_text("会话内容".as_bytes()), "会话内容");
    let mut utf16 = vec![0xff, 0xfe];
    for unit in "会话内容".encode_utf16() {
        utf16.extend_from_slice(&unit.to_le_bytes());
    }
    assert_eq!(decode_local_text(&utf16), "会话内容");
    let utf16_without_bom = "session 内容"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>();
    assert_eq!(decode_local_text(&utf16_without_bom), "session 内容");
}

#[test]
fn load_session_conversation_caps_messages_and_returns_empty_without_transcript() {
    let home = tempfile::tempdir().unwrap();
    let codex_dir = home.path().join(".codex").join("sessions");
    fs::create_dir_all(&codex_dir).unwrap();
    let mut rollout = String::new();
    for index in 0..400 {
        rollout.push_str(&format!(
            "{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{{\"type\":\"output_text\",\"text\":\"msg-{index}\"}}]}}}}\n"
        ));
    }
    fs::write(codex_dir.join("thread-abc.jsonl"), rollout).unwrap();

    let messages = load_session_conversation(home.path(), AgentType::Codex, "thread-abc");
    assert_eq!(messages.len(), 300);
    // Head-and-tail budgeting retains the initial head (msg-0) and latest tail (msg-399)
    assert_eq!(messages[0]["content"], "msg-0");
    assert_eq!(messages[299]["content"], "msg-399");
    assert!(load_session_conversation(home.path(), AgentType::Codex, "missing").is_empty());
    assert!(load_session_conversation(home.path(), AgentType::Codex, "../escape").is_empty());
}

#[test]
fn load_session_conversation_stays_inside_one_ipc_frame() {
    let home = tempfile::tempdir().unwrap();
    let codex_dir = home.path().join(".codex").join("sessions");
    fs::create_dir_all(&codex_dir).unwrap();
    let mut rollout = String::new();
    for _ in 0..40 {
        rollout.push_str(&format!(
            "{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{{\"type\":\"output_text\",\"text\":\"{}\"}}]}}}}\n",
            "x".repeat(60_000)
        ));
    }
    fs::write(codex_dir.join("thread-big.jsonl"), rollout).unwrap();

    let messages = load_session_conversation(home.path(), AgentType::Codex, "thread-big");
    let approx: usize = messages
        .iter()
        .map(|item| item["content"].as_str().map(str::len).unwrap_or_default() + 128)
        .sum();
    assert!(messages.len() < 40);
    assert!(approx < 600 * 1024);
    // Head item is preserved even when the transcript is huge
    assert!(!messages.is_empty());
    assert_eq!(messages[0]["role"], "assistant");
}

#[test]
fn load_session_conversation_claude_preserves_opening_prompt() {
    let home = tempfile::tempdir().unwrap();
    let claude_dir = home.path().join(".claude").join("projects").join("proj-1");
    fs::create_dir_all(&claude_dir).unwrap();

    let mut lines = Vec::new();
    // Opening prompt
    lines.push(
        r#"{"type":"user","message":{"role":"user","content":"请开始重构代码架构"}}"#.to_string(),
    );
    // Lots of tool calls and outputs in between
    for i in 0..100 {
        lines.push(format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","content":[{{"type":"tool_use","id":"call_{i}","name":"Read","input":{{"file_path":"src/lib.rs"}}}}]}}}}"#
        ));
        lines.push(format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"call_{i}","content":"{}"}}]}}}}"#,
            "output_data_".repeat(200)
        ));
    }
    // Latest assistant turn
    lines.push(r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"重构已顺利完成！"}]}}"#.to_string());

    fs::write(claude_dir.join("sess-test.jsonl"), lines.join("\n")).unwrap();

    let messages = load_session_conversation(home.path(), AgentType::ClaudeCode, "sess-test");
    assert!(!messages.is_empty());
    // Opening prompt is ALWAYS preserved at the head!
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[0]["content"], "请开始重构代码架构");
    // Latest turn is at the tail
    assert_eq!(messages.last().unwrap()["role"], "assistant");
    assert_eq!(messages.last().unwrap()["content"], "重构已顺利完成！");
}

#[test]
fn clean_message_text_filters_codex_and_zcode_system_prompts() {
    let plugins = "<recommended_plugins>\n- Airtable\n- Granola\n</recommended_plugins>";
    assert!(clean_message_text(plugins).is_empty());

    let agents_md = "# AGENTS.md instructions for D:\\Workspace\n\n<INSTRUCTIONS>\n遵循 AGENT.md\n</INSTRUCTIONS>";
    assert!(clean_message_text(agents_md).is_empty());

    let env_ctx = "<environment_context>\n  <cwd>D:\\Workspace</cwd>\n  <shell>powershell</shell>\n  <timezone>Asia/Shanghai</timezone>\n</environment_context>";
    assert!(clean_message_text(env_ctx).is_empty());

    let mixed = format!("{plugins}\n\n{agents_md}\n\n{env_ctx}\n\n真实用户提问：请修复Bug");
    assert_eq!(clean_message_text(&mixed), "真实用户提问：请修复Bug");

    let zcode_reminder = "<system-reminder>\nContinue working toward the active session goal.\n<untrusted_objective>\n任务\n</untrusted_objective>\nBudget:\n- Time spent pursuing goal: 0 seconds\n</system-reminder>";
    assert!(clean_message_text(zcode_reminder).is_empty());

    let zcode_tool_inject = "Called the Read tool with the following input: {\"file_path\":\"test.rs\"}\nResult of calling the Read tool:\n1\tfn main() {}";
    assert!(clean_message_text(zcode_tool_inject).is_empty());
}

#[test]
fn find_provider_transcript_prefers_latest_modified_continuation_file() {
    let home = tempfile::tempdir().unwrap();
    let codex_dir = home.path().join(".codex").join("sessions");
    let day1 = codex_dir.join("2026").join("09").join("15");
    let day2 = codex_dir.join("2026").join("09").join("17");
    fs::create_dir_all(&day1).unwrap();
    fs::create_dir_all(&day2).unwrap();

    let session_id = "00000002-0000-4000-8000-000000000002";
    let file1 = day1.join(format!("rollout-2026-09-15T21-50-28-{session_id}.jsonl"));
    let file2 = day2.join(format!(
        "rollout-2026-09-17T10-18-25-{session_id}_continuation.jsonl"
    ));

    fs::write(&file1, "{\"type\":\"first\"}\n").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(50));
    fs::write(&file2, "{\"type\":\"latest\"}\n").unwrap();

    let matched = find_provider_transcript(&home.path().join(".codex"), session_id, 0);
    assert_eq!(matched, Some(file2));
}

#[test]
fn synthetic_error_and_placeholder_messages_are_not_rendered_as_assistant_bubbles() {
    let api_error = json!({
        "type": "assistant",
        "error": "rate_limit",
        "isApiErrorMessage": true,
        "apiErrorStatus": 429,
        "message": {
            "model": "<synthetic>",
            "role": "assistant",
            "content": [{"type": "text", "text": "API Error: Request rejected (429) · Resource has been exhausted."}]
        }
    });

    let placeholder = json!({
        "type": "assistant",
        "isApiErrorMessage": false,
        "message": {
            "model": "<synthetic>",
            "role": "assistant",
            "content": [{"type": "text", "text": "No response requested."}]
        }
    });

    let err_items = normalize_local_conversation_items(&api_error);
    assert_eq!(err_items.len(), 1);
    assert_eq!(err_items[0]["role"], "system");
    assert_eq!(err_items[0]["kind"], "status");
    assert_eq!(err_items[0]["status"], "failed");
    assert_eq!(err_items[0]["label"], "API 异常记录");
    assert!(err_items[0]["content"].as_str().unwrap().contains("429"));

    let placeholder_items = normalize_local_conversation_items(&placeholder);
    assert!(placeholder_items.is_empty());
}

#[test]
fn load_session_conversation_deduplicates_resume_replay_by_uuid() {
    let home = tempfile::tempdir().unwrap();
    let claude_dir = home
        .path()
        .join(".claude")
        .join("projects")
        .join("proj-dedup");
    fs::create_dir_all(&claude_dir).unwrap();

    let lines = [
        // Original prompt
        r#"{"uuid":"msg-u1","type":"user","message":{"role":"user","content":"第一次提问"}}"#,
        // Original reply
        r#"{"uuid":"msg-a1","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"第一次回复"}]}}"#,
        // Claude resume replay (same lines appended again with identical uuids)
        r#"{"uuid":"msg-u1","type":"user","message":{"role":"user","content":"第一次提问"}}"#,
        r#"{"uuid":"msg-a1","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"第一次回复"}]}}"#,
        // Second turn
        r#"{"uuid":"msg-u2","type":"user","message":{"role":"user","content":"第二次提问"}}"#,
        r#"{"uuid":"msg-a2","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"第二次回复"}]}}"#,
    ];

    fs::write(claude_dir.join("sess-dedup.jsonl"), lines.join("\n")).unwrap();

    let messages = load_session_conversation(home.path(), AgentType::ClaudeCode, "sess-dedup");
    // Duplicates should be filtered out; exactly 4 unique messages should remain.
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0]["content"], "第一次提问");
    assert_eq!(messages[1]["content"], "第一次回复");
    assert_eq!(messages[2]["content"], "第二次提问");
    assert_eq!(messages[3]["content"], "第二次回复");
}

#[test]
fn test_sanitize_claude_project_dir_and_workspace_lookup() {
    let win_path = Path::new(r"D:\Workspace\Project\agenthub");
    let unix_path = Path::new("/home/user/code/agenthub");

    assert_eq!(
        sanitize_claude_project_dir(win_path),
        "D--Workspace-Project-agenthub"
    );
    assert_eq!(
        sanitize_claude_project_dir(unix_path),
        "-home-user-code-agenthub"
    );

    let home = tempfile::tempdir().unwrap();
    let proj_dir = home
        .path()
        .join(".claude")
        .join("projects")
        .join("D--Workspace-Project-agenthub");
    fs::create_dir_all(&proj_dir).unwrap();
    let target_file = proj_dir.join("test-sess-123.jsonl");
    fs::write(&target_file, "{\"type\":\"user\"}\n").unwrap();

    let resolved = find_claude_workspace_transcript(home.path(), win_path, "test-sess-123");
    assert_eq!(resolved, Some(target_file));
}
#[test]
fn antigravity_native_steps_render_thinking_tools_clean_user_and_suppress_system() {
    let user = json!({
        "step_index": 0,
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "content": "<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA><USER_REQUEST>优化 Antigravity 支持</USER_REQUEST>"
    });
    let user_items = normalize_local_conversation_items(&user);
    assert_eq!(user_items.len(), 1);
    assert_eq!(user_items[0]["role"], "user");
    assert_eq!(user_items[0]["content"], "优化 Antigravity 支持");

    let planner = json!({
        "step_index": 1,
        "source": "MODEL",
        "type": "PLANNER_RESPONSE",
        "thinking": "Inspecting codebase...",
        "tool_calls": [
            { "name": "run_command", "args": { "CommandLine": "cargo test" } },
            { "name": "view_file", "args": { "AbsolutePath": "src/main.rs" } }
        ]
    });
    let planner_items = normalize_local_conversation_items(&planner);
    assert_eq!(planner_items.len(), 3);
    assert_eq!(planner_items[0]["kind"], "thinking");
    assert_eq!(planner_items[1]["kind"], "tool");
    assert_eq!(planner_items[1]["label"], "run_command: cargo test");
    assert_eq!(planner_items[2]["label"], "view_file: src/main.rs");

    let generic_reply = json!({
        "step_index": 2,
        "source": "MODEL",
        "type": "GENERIC",
        "content": "已完成第一轮检查。"
    });
    let reply_items = normalize_local_conversation_items(&generic_reply);
    assert_eq!(reply_items.len(), 1);
    assert_eq!(reply_items[0]["role"], "assistant");
    assert_eq!(reply_items[0]["content"], "已完成第一轮检查。");

    let sys_msg = json!({
        "step_index": 3,
        "source": "SYSTEM",
        "type": "SYSTEM_MESSAGE",
        "content": "<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>"
    });
    assert!(normalize_local_conversation_items(&sys_msg).is_empty());

    let checkpoint = json!({
        "step_index": 4,
        "source": "SYSTEM",
        "type": "CHECKPOINT"
    });
    let cp_items = normalize_local_conversation_items(&checkpoint);
    assert_eq!(cp_items.len(), 1);
    assert_eq!(cp_items[0]["kind"], "status");
}
#[test]
fn codex_rollout_renders_reasoning_apply_patch_diffs_and_folds_call_outputs() {
    let home = tempfile::tempdir().unwrap();
    let sess_dir = home
        .path()
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("11")
        .join("18");
    fs::create_dir_all(&sess_dir).unwrap();
    let lines = [
        r#"{"type":"session_meta","payload":{"id":"cx-sess-1"}}"#,
        r#"{"type":"event_msg","payload":{"type":"user_message","message":"Fix parser"}}"#,
        r#"{"type":"response_item","payload":{"type":"reasoning","summary":[{"type":"summary_text","text":"Analyzing parser edge cases"}]}}"#,
        r#"{"type":"response_item","payload":{"type":"custom_tool_call","call_id":"call_patch_1","name":"apply_patch","input":"*** Begin Patch\n*** Update File: src/lib.rs\n@@\n-pub fn old() {}\n+pub fn fixed() {}\n*** End Patch"}}"#,
        r#"{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_patch_1","output":"Success. Updated the following files:\nM src/lib.rs"}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Updated `src/lib.rs`."}]}}"#,
    ];
    fs::write(
        sess_dir.join("rollout-2026-11-18-cx-sess-1.jsonl"),
        lines.join("\n"),
    )
    .unwrap();

    let items = load_session_conversation(home.path(), AgentType::Codex, "cx-sess-1");
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["role"], "user");
    assert_eq!(items[0]["content"], "Fix parser");
    assert_eq!(items[1]["kind"], "thinking");
    assert_eq!(items[1]["content"], "Analyzing parser edge cases");
    assert_eq!(items[2]["kind"], "tool");
    assert_eq!(items[2]["label"], "apply_patch: src/lib.rs");
    let tool_text = items[2]["content"].as_str().unwrap();
    assert!(tool_text.contains("--- a/src/lib.rs"));
    assert!(tool_text.contains("+++ b/src/lib.rs"));
    assert!(tool_text.contains("-pub fn old() {}"));
    assert!(tool_text.contains("+pub fn fixed() {}"));
    assert!(tool_text.contains("〔结果〕\nSuccess. Updated the following files:"));
    assert_eq!(items[3]["role"], "assistant");
    assert_eq!(items[3]["content"], "Updated `src/lib.rs`.");
}

#[test]
fn codex_collab_agent_messages_drop_encrypted_and_secret_blobs_and_format_final_answers() {
    let home = tempfile::tempdir().unwrap();
    let sess_dir = home
        .path()
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("11")
        .join("30");
    fs::create_dir_all(&sess_dir).unwrap();
    let fernet = "gAAAAABqLP5G_A7bC5tLMfpX24Wa2BCCJ6oPvo3wloMT78VWJXRDUBCCUCALUeC4U1f92Tl82RjzOR0YqDMIuD1skO7nY-TXU5o2HViT0J2fCKmx0uoxP7YsO7vGsFpHct6-3KTkht9OolBT_BHkqwiu";
    let lines = [
        json!({"type": "session_meta", "payload": {"id": "cx-collab-1"}}).to_string(),
        json!({"type": "event_msg", "payload": {"type": "user_message", "message": "继续任务"}}).to_string(),
        json!({
            "type": "response_item",
            "payload": {
                "type": "agent_message",
                "author": "/root/cloud_readiness",
                "recipient": "/root",
                "content": [{"type": "input_text", "text": format!("Message Type: MESSAGE\nTask name: /root\nSender: /root/cloud_readiness\nPayload:\n{fernet}")}]
            }
        }).to_string(),
        json!({
            "type": "response_item",
            "payload": {
                "type": "agent_message",
                "author": "/root/pdf_cloud",
                "recipient": "/root",
                "content": [
                    {"type": "input_text", "text": "Message Type: MESSAGE\nTask name: /root\nSender: /root/pdf_cloud\nPayload:\n"},
                    {"type": "encrypted_content", "encrypted_content": fernet}
                ]
            }
        }).to_string(),
        json!({
            "type": "response_item",
            "payload": {
                "type": "agent_message",
                "author": "/root/atomic_delivery_tests",
                "recipient": "/root",
                "content": [{"type": "input_text", "text": "Message Type: MESSAGE\nTask name: /root\nSender: /root/atomic_delivery_tests\nPayload:\n{{SECRET_c8y47wf0}}"}]
            }
        }).to_string(),
        json!({
            "type": "response_item",
            "payload": {
                "type": "agent_message",
                "author": "/root/atomic_delivery_tests",
                "recipient": "/root",
                "content": [{"type": "input_text", "text": "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/atomic_delivery_tests\nPayload:\n已完成测试，全部通过。"}]
            }
        }).to_string(),
        json!({
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "call_id": "call_fu_1",
                "name": "followup_task",
                "arguments": json!({"target": "/root/atomic_delivery_tests", "message": fernet}).to_string()
            }
        }).to_string(),
        json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "云端回归已经稳定通过。"}]
            }
        }).to_string(),
    ];
    fs::write(
        sess_dir.join("rollout-2026-11-30-cx-collab-1.jsonl"),
        lines.join("\n"),
    )
    .unwrap();

    let items = load_session_conversation(home.path(), AgentType::Codex, "cx-collab-1");
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["role"], "user");
    assert_eq!(items[0]["content"], "继续任务");
    assert_eq!(items[1]["kind"], "tool");
    assert_eq!(items[1]["label"], "子代理回报 · atomic_delivery_tests");
    assert_eq!(items[1]["content"], "已完成测试，全部通过。");
    assert_eq!(items[2]["kind"], "tool");
    assert_eq!(items[2]["label"], "followup_task: （加密协作载荷）");
    assert!(!items[2]["content"].as_str().unwrap().contains("gAAAAAB"));
    assert_eq!(items[3]["role"], "assistant");
    assert_eq!(items[3]["content"], "云端回归已经稳定通过。");
    assert!(!crate::conversation::codex::is_opaque_encrypted_or_secret_payload(""));
    assert!(!crate::conversation::codex::is_opaque_encrypted_or_secret_payload("   \n  "));
}

#[test]
fn claude_blocks_preserve_chronological_thinking_text_tool_order() {
    let record = json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "Step 1 analysis"},
                {"type": "text", "text": "Running check now."},
                {"type": "tool_use", "id": "tu_1", "name": "Bash", "input": {"command": "cargo test"}},
                {"type": "text", "text": "After launching check."}
            ]
        }
    });
    let items = normalize_local_conversation_items(&record);
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["kind"], "thinking");
    assert_eq!(items[1]["kind"], "message");
    assert_eq!(items[1]["content"], "Running check now.");
    assert_eq!(items[2]["kind"], "tool");
    assert_eq!(items[3]["kind"], "message");
    assert_eq!(items[3]["content"], "After launching check.");
}

#[test]
fn claude_background_tool_stays_running_until_task_notification_closes_it() {
    let home = tempfile::tempdir().unwrap();
    let claude_dir = home.path().join(".claude").join("projects").join("proj-bg");
    fs::create_dir_all(&claude_dir).unwrap();

    let launch_lines = [
        r#"{"type":"user","message":{"role":"user","content":"Run benchmark in background"}}"#,
        r#"{"type":"assistant","message":{"role":"assistant","stop_reason":"tool_use","content":[{"type":"text","text":"Starting background bench."},{"type":"tool_use","id":"toolu_bg1","name":"Bash","input":{"command":"./bench.sh","run_in_background":true}}]}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_bg1","content":"Command running in background with ID: bg_42"}]}}"#,
        r#"{"type":"assistant","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Benchmark is running in background."}]}}"#,
    ];
    let path = claude_dir.join("sess-bg.jsonl");
    fs::write(&path, launch_lines.join("\n") + "\n").unwrap();

    let items = load_session_conversation(home.path(), AgentType::ClaudeCode, "sess-bg");
    let bg_tool = items
        .iter()
        .find(|i| i["kind"] == "tool" && i["label"].as_str().is_some_and(|l| l.contains("Bash")))
        .expect("background Bash tool present");
    assert_eq!(bg_tool["status"], "running");
    assert_eq!(bg_tool["background"], true);

    // Still running on disk even after main turn ended with end_turn!
    assert!(crate::collectors::claude::is_claude_jsonl_running(&path));

    // Append array-wrapped <task-notification> closing bg_42
    let mut completed_lines = launch_lines.join("\n") + "\n";
    completed_lines.push_str(
        r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"<task-notification><task-id>bg_42</task-id><status>completed</status><summary>Bench passed in 42s</summary></task-notification>"}]}}"#,
    );
    completed_lines.push('\n');
    completed_lines.push_str(
        r#"{"type":"assistant","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"All done!"}]}}"#,
    );
    completed_lines.push('\n');
    fs::write(&path, completed_lines).unwrap();

    let after = load_session_conversation(home.path(), AgentType::ClaudeCode, "sess-bg");
    let closed_tool = after
        .iter()
        .find(|i| i["kind"] == "tool" && i["label"].as_str().is_some_and(|l| l.contains("Bash")))
        .expect("closed Bash tool present");
    assert_eq!(closed_tool["status"], "completed");
    assert_eq!(closed_tool["background"], false);
    assert!(!crate::collectors::claude::is_claude_jsonl_running(&path));
}

#[test]
fn claude_active_subagent_keeps_parent_session_running() {
    let tmp = tempfile::tempdir().unwrap();
    let parent_path = tmp.path().join("sess-parent.jsonl");
    let sub_dir = tmp.path().join("sess-parent").join("subagents");
    fs::create_dir_all(&sub_dir).unwrap();

    // Parent already ended its turn
    fs::write(
        &parent_path,
        "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"stop_reason\":\"end_turn\",\"content\":[{\"type\":\"text\",\"text\":\"Delegated.\"}]}}\n",
    )
    .unwrap();
    // Subagent is mid-turn (stop_reason: tool_use)
    let sub_path = sub_dir.join("agent-a1.jsonl");
    fs::write(
        &sub_path,
        "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"stop_reason\":\"tool_use\",\"content\":[{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"Read\",\"input\":{}}]}}\n",
    )
    .unwrap();

    assert!(
        crate::collectors::claude::is_claude_transcript_path_running(&parent_path, "sess-parent")
    );

    // Once subagent finishes, parent becomes idle
    fs::write(
        &sub_path,
        "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"stop_reason\":\"end_turn\",\"content\":[{\"type\":\"text\",\"text\":\"Subagent done.\"}]}}\n",
    )
    .unwrap();
    assert!(
        !crate::collectors::claude::is_claude_transcript_path_running(&parent_path, "sess-parent")
    );
}

#[test]
fn codex_background_exec_closes_beyond_32_items_and_spawn_agent_tracks_lifecycle() {
    let home = tempfile::tempdir().unwrap();
    let sess_dir = home.path().join(".codex").join("sessions");
    fs::create_dir_all(&sess_dir).unwrap();

    let mut lines = vec![
        r#"{"type":"session_meta","payload":{"id":"cx-bg-long"}}"#.to_string(),
        r#"{"type":"event_msg","payload":{"type":"task_started"}}"#.to_string(),
        r#"{"type":"response_item","payload":{"type":"function_call","call_id":"bg_1","name":"exec_command","arguments":"{\"cmd\":\"long_bench\"}"}}"#.to_string(),
        r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"bg_1","output":"Process running with session ID 7788"}}"#.to_string(),
        r#"{"type":"response_item","payload":{"type":"function_call","call_id":"sp_1","name":"spawn_agent","arguments":"{\"message\":\"audit\"}"}}"#.to_string(),
        r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"sp_1","output":"{\"agent_id\":\"worker_9\"}"}}"#.to_string(),
    ];
    // Insert 40 intervening tool calls (> old 32-item lookback cap)
    for i in 0..40 {
        lines.push(format!(
            r#"{{"type":"response_item","payload":{{"type":"function_call","call_id":"mid_{i}","name":"read_file","arguments":"{{\"path\":\"f{i}.rs\"}}"}}}}"#
        ));
        lines.push(format!(
            r#"{{"type":"response_item","payload":{{"type":"function_call_output","call_id":"mid_{i}","output":"ok"}}}}"#
        ));
    }
    let path = sess_dir.join("rollout-2026-12-07-cx-bg-long.jsonl");
    fs::write(&path, lines.join("\n") + "\n").unwrap();

    let mid_items = load_session_conversation(home.path(), AgentType::Codex, "cx-bg-long");
    assert!(mid_items.iter().any(|i| {
        i["background"] == true
            && i["status"] == "running"
            && i["label"]
                .as_str()
                .is_some_and(|l| l.contains("exec_command"))
    }));
    assert!(mid_items.iter().any(|i| {
        i["background"] == true
            && i["status"] == "running"
            && i["label"]
                .as_str()
                .is_some_and(|l| l.starts_with("spawn_agent"))
    }));
    assert_eq!(
        crate::collectors::codex_rollout::codex_rollout_running_state(&path),
        Some(true)
    );

    // Close exec_command via write_stdin and subagent via FINAL_ANSWER + task_complete
    lines.push(
        r#"{"type":"response_item","payload":{"type":"function_call","call_id":"ws_1","name":"write_stdin","arguments":"{\"session_id\":7788,\"chars\":\"\"}"}}"#.to_string(),
    );
    lines.push(
        r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"ws_1","output":"Process exited with code 0"}}"#.to_string(),
    );
    lines.push(
        r#"{"type":"response_item","payload":{"type":"agent_message","author":"/root/worker_9","recipient":"/root","content":[{"type":"input_text","text":"Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/worker_9\nPayload:\nAudit clean."}]}}"#.to_string(),
    );
    lines.push(r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#.to_string());
    fs::write(&path, lines.join("\n") + "\n").unwrap();

    let done_items = load_session_conversation(home.path(), AgentType::Codex, "cx-bg-long");
    assert!(
        !done_items
            .iter()
            .any(|i| i["background"] == true && i["status"] == "running")
    );
    assert_eq!(
        crate::collectors::codex_rollout::codex_rollout_running_state(&path),
        Some(false)
    );
}

#[test]
fn claude_bg_id_respects_word_boundaries_and_empty_tool_result_alignment() {
    assert_eq!(
        super::claude::extract_claude_bg_task_id("valid: true, pid: 1234, grid: 2x2"),
        None
    );
    assert_eq!(
        super::claude::extract_claude_bg_task_id("Command running in background with ID: bg_42"),
        Some("bg_42".to_string())
    );

    let home = tempfile::tempdir().unwrap();
    let project_dir = home.path().join(".claude/projects/review-proj");
    fs::create_dir_all(&project_dir).unwrap();
    let path = project_dir.join("sess-align.jsonl");
    let lines = [
        r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t_empty","name":"Read","input":{"file_path":"a.txt"}},{"type":"tool_use","id":"t_bg","name":"Bash","input":{"command":"sleep 30","run_in_background":true}}]}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t_empty","content":""},{"type":"tool_result","tool_use_id":"t_bg","content":"Command running in background with ID: bg_align_1"}]}}"#,
    ];
    fs::write(&path, lines.join("\n") + "\n").unwrap();
    let items = load_session_conversation(home.path(), AgentType::ClaudeCode, "sess-align");
    assert!(items.iter().any(|it| {
        it["kind"] == "tool"
            && it["background"] == true
            && it["status"] == "running"
            && it["content"]
                .as_str()
                .is_some_and(|c| c.contains("bg_align_1"))
    }));
}

#[test]
fn codex_rollout_preserves_message_phase_and_turn_without_leaking_to_the_next_turn() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions/2026/05/03");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("rollout-2026-05-03T00-00-00-cx-phase.jsonl");
    let lines = [
        r#"{"type":"event_msg","payload":{"type":"task_started","turn_id":"first"}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"question"}]}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"checking"}]}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"done"}]}}"#,
        r#"{"type":"event_msg","payload":{"type":"task_complete","duration_ms":200}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"more"}]}}"#,
    ];
    fs::write(&path, lines.join("\n") + "\n").unwrap();
    let items = load_session_conversation(home.path(), AgentType::Codex, "cx-phase");
    assert_eq!(items[0]["turn_id"], "first");
    assert_eq!(items[1]["phase"], "commentary");
    assert_eq!(items[2]["phase"], "final_answer");
    assert_eq!(items[2]["duration_ms"], 200);
    assert!(items[3].get("turn_id").is_none());
}

#[test]
fn codex_final_answer_does_not_close_unrelated_parallel_subagent() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions/2026/05/03");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("rollout-2026-05-03T00-00-00-cx-par.jsonl");
    let lines = [
        r#"{"type":"event_msg","payload":{"type":"task_started"}}"#,
        r#"{"type":"response_item","payload":{"type":"function_call","call_id":"sp1","name":"spawn_agent","arguments":"{\"agent_type\":\"worker\",\"nickname\":\"alpha\"}"}}"#,
        r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"sp1","output":"{\"agent_id\":\"agent_alpha\"}"}}"#,
        r#"{"type":"response_item","payload":{"type":"function_call","call_id":"sp2","name":"spawn_agent","arguments":"{\"agent_type\":\"worker\",\"nickname\":\"beta\"}"}}"#,
        r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"sp2","output":"{\"agent_id\":\"agent_beta\"}"}}"#,
        r#"{"type":"response_item","payload":{"type":"agent_message","author":"/root/alpha","recipient":"/root","content":[{"type":"input_text","text":"Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/alpha\nPayload:\nDone alpha."}]}}"#,
    ];
    fs::write(&path, lines.join("\n") + "\n").unwrap();
    let items = load_session_conversation(home.path(), AgentType::Codex, "cx-par");
    let running_spawns: Vec<_> = items
        .iter()
        .filter(|i| {
            i["background"] == true
                && i["status"] == "running"
                && i["label"]
                    .as_str()
                    .is_some_and(|l| l.starts_with("spawn_agent"))
        })
        .collect();
    assert_eq!(running_spawns.len(), 1);
    assert!(
        running_spawns[0]["content"]
            .as_str()
            .unwrap_or("")
            .contains("agent_beta")
    );
}

#[test]
fn claude_subagent_preview_loads_direct_and_workflow_jsonl() {
    let home = tempfile::tempdir().unwrap();
    let proj = home
        .path()
        .join(".claude")
        .join("projects")
        .join("proj-sub");
    let sub_dir = proj.join("sess-root-1").join("subagents");
    fs::create_dir_all(&sub_dir).unwrap();
    let sub_file = sub_dir.join("agent-sub-alpha.jsonl");
    fs::write(
        &sub_file,
        concat!(
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"Inspect auth flow\"}}\n",
            "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"stop_reason\":\"end_turn\",\"content\":[{\"type\":\"text\",\"text\":\"Auth looks clean.\"}]}}\n"
        ),
    )
    .unwrap();
    let preview_id = crate::collectors::claude_subagent_session_id("sess-root-1", "sub-alpha");
    assert_eq!(preview_id, "claude_sub_sess-root-1__sub-alpha");
    let items = load_session_conversation(home.path(), AgentType::ClaudeCode, &preview_id);
    assert!(
        items.iter().any(|it| it["text"]
            .as_str()
            .is_some_and(|t| t.contains("Auth looks clean"))),
        "expected subagent assistant reply in loaded items: {items:?}"
    );
}
