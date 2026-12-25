use std::{collections::HashMap, fs};

use rusqlite::Connection;
use tempfile::tempdir;

use super::*;

#[test]
fn decodes_file_uris_across_platforms() {
    let win_uri = decode_file_uri_to_path("file:///d%3A/WorkSpace/Project%20A").unwrap();
    #[cfg(windows)]
    assert_eq!(win_uri, r"D:\WorkSpace\Project A");
    #[cfg(not(windows))]
    assert_eq!(win_uri, "D:/WorkSpace/Project A");

    assert_eq!(
        decode_file_uri_to_path("file:///Users/dev/workspace/"),
        Some("/Users/dev/workspace".to_owned())
    );
    assert_eq!(
        decode_file_uri_to_path("file://localhost/home/alice/app"),
        Some("/home/alice/app".to_owned())
    );
}

#[test]
fn parses_flexible_antigravity_timestamps() {
    let space_sep = parse_flexible_timestamp_ms("2026-10-19 13:23:15.7603919+00:00");
    let iso_sep = parse_flexible_timestamp_ms("2026-10-19T13:23:15.7603919+00:00");
    assert!(space_sep.is_some());
    assert_eq!(space_sep, iso_sep);
}

#[test]
fn reads_bom_config_and_state_without_failing() {
    let dir = tempdir().unwrap();
    let user_home = dir.path();
    let cfg_dir = user_home.join(".gemini").join("config");
    let ag_dir = user_home.join(".gemini").join("antigravity");
    fs::create_dir_all(&cfg_dir).unwrap();
    fs::create_dir_all(&ag_dir).unwrap();

    fs::write(
        cfg_dir.join("config.json"),
        "\u{feff}{\"plugins\":{\"p1\":{\"enabled\":true}},\"userSettings\":{\"autoExecutionPolicy\":\"CASCADE_COMMANDS_AUTO_EXECUTION_EAGER\"}}",
    )
    .unwrap();
    fs::write(
        ag_dir.join("antigravity_state.pbtxt"),
        "last_selected_agent_model: MODEL_PLACEHOLDER_M528\ninstallation_uuid: \"uuid-123\"\n",
    )
    .unwrap();
    fs::write(
        ag_dir.join("settings.json"),
        "\u{feff}{\"model\":\"gemini-3-pro\"}",
    )
    .unwrap();

    let cfg = load_antigravity_local_config_from(user_home, Some(&ag_dir));
    assert_eq!(cfg.enabled_plugins_count, 1);
    assert_eq!(
        cfg.auto_execution_policy.as_deref(),
        Some("CASCADE_COMMANDS_AUTO_EXECUTION_EAGER")
    );
    assert_eq!(cfg.installation_uuid.as_deref(), Some("uuid-123"));
    assert_eq!(cfg.state_model.as_deref(), Some("MODEL_PLACEHOLDER_M528"));
    assert_eq!(cfg.resolved_model.as_deref(), Some("gemini-3-pro"));
}

#[test]
fn detailed_collection_combines_sqlite_projects_and_subagents() {
    let dir = tempdir().unwrap();
    let user_home = dir.path();
    let ag_dir = user_home.join(".gemini").join("antigravity");
    let proj_dir = user_home.join(".gemini").join("config").join("projects");
    let parent_logs = ag_dir
        .join("brain")
        .join("sess-root")
        .join(".system_generated")
        .join("logs");
    let child_logs = ag_dir
        .join("brain")
        .join("sess-child")
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&proj_dir).unwrap();
    fs::create_dir_all(&parent_logs).unwrap();
    fs::create_dir_all(&child_logs).unwrap();

    fs::write(
        proj_dir.join("proj-1.json"),
        "\u{feff}{\"id\":\"proj-1\",\"projectResources\":{\"resources\":[{\"folderUri\":\"file:///Users/dev/demo-repo\"}]}}",
    )
    .unwrap();

    let db_path = ag_dir.join("conversation_summaries.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT,
            preview TEXT,
            step_count INTEGER,
            last_modified_time TEXT,
            workspace_uris TEXT,
            status TEXT,
            project_id TEXT,
            agent_name TEXT,
            parent_conversation_id TEXT,
            nesting_depth INTEGER,
            not_fully_idle INTEGER,
            killed INTEGER
        );
        INSERT INTO conversation_summaries VALUES
            ('sess-root', 'Refactor API', 'Refactor API routes', 12, '2026-11-15 10:00:00+00:00', '', 'CASCADE_RUN_STATUS_RUNNING', 'proj-1', '', '', 0, 1, 0),
            ('sess-child', 'Subtask Inspect', 'Check handlers', 4, '2026-11-15 10:01:00+00:00', '[\"file:///Users/dev/demo-repo\"]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', 'research', 'sess-root', 1, 0, 0);",
    )
    .unwrap();
    drop(conn);

    // transcript_full.jsonl preferred over transcript.jsonl
    fs::write(
        parent_logs.join("transcript_full.jsonl"),
        concat!(
            r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-11-15T10:00:00Z","content":"<USER_REQUEST>Ignored fallback title</USER_REQUEST>"}"#,
            "\n",
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-11-15T10:00:05Z","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":300,"tool_calls":[{"name":"run_command","args":{"CommandLine":"cargo test"}}]}"#,
            "\n"
        ),
    )
    .unwrap();
    fs::write(
        child_logs.join("transcript.jsonl"),
        r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-11-15T10:01:02Z","input_tokens":500,"cache_read_tokens":100,"output_tokens":150}"#,
    )
    .unwrap();

    let entries =
        collect_antigravity_sessions_detailed_from(user_home, std::slice::from_ref(&ag_dir))
            .unwrap();
    assert_eq!(entries.len(), 1);
    let root = &entries[0];
    assert_eq!(root.session_id, "sess-root");
    assert_eq!(root.title.as_deref(), Some("Refactor API"));
    assert_eq!(root.cwd, "/Users/dev/demo-repo");
    assert!(root.is_running);
    // Subagent tokens & requests are folded into the parent session while
    // context_used_tokens remains the parent's own latest context window.
    assert_eq!(root.prompt_tokens, 3600);
    assert_eq!(root.cache_read_tokens, 2100);
    assert_eq!(root.completion_tokens, 450);
    assert_eq!(root.context_used_tokens, 3000);
    assert_eq!(root.context_window_tokens, 1_000_000);
    assert_eq!(root.request_count, 2);
    assert_eq!(root.subagents.len(), 1);
    assert_eq!(root.subagents[0].id, "sess-child");
    assert_eq!(root.subagents[0].kind, "research");
    assert_eq!(root.subagents[0].prompt_tokens, 600);

    // Check contexts also expose resolved model & tokens
    let contexts = collect_antigravity_session_contexts_from(&ag_dir, 10).unwrap();
    let root_ctx = contexts
        .iter()
        .find(|c| c.agent_session_id == "sess-root")
        .unwrap();
    assert_eq!(root_ctx.title.as_deref(), Some("Refactor API"));
    assert_eq!(root_ctx.context_used_tokens, Some(3000));
    assert_eq!(root_ctx.model.as_deref(), Some("gemini-3.8-flash"));

    let _ = HashMap::<String, String>::new();
}

#[test]
fn build_stream_args_maps_permissions_and_filters_model_placeholders() {
    assert_eq!(
        process::build_antigravity_stream_args(
            Some("conv-1"),
            Some("MODEL_PLACEHOLDER_M528"),
            Some("bypassPermissions"),
        ),
        vec![
            "-p=",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--conversation",
            "conv-1",
            "--dangerously-skip-permissions",
        ]
    );
    assert_eq!(
        process::build_antigravity_stream_args(None, Some("gemini-3.8-flash"), Some("acceptEdits")),
        vec![
            "-p=",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--model",
            "gemini-3.8-flash",
            "--mode",
            "accept-edits",
        ]
    );
}

#[test]
fn install_probe_recognizes_agy_binary_under_local_bin() {
    let dir = tempdir().unwrap();
    let local_bin = dir.path().join(".local").join("bin");
    fs::create_dir_all(&local_bin).unwrap();
    let agy = local_bin.join("agy");
    fs::write(&agy, "#!/bin/sh\n").unwrap();

    let (installed, path) = config::check_antigravity_installed_at(Some(dir.path()));
    assert!(installed);
    assert_eq!(path.as_deref(), Some(agy.to_string_lossy().as_ref()));
}

#[test]
fn parses_antigravity_stream_json_events_usage_and_final_message() {
    let ndjson = concat!(
        r#"{"event":"init","conversation_id":"conv-999","model":"gemini-3.8-flash"}"#,
        "\n",
        r#"{"event":"step_update","step_update":{"thinking":"planning fix","step_type":"thinking"}}"#,
        "\n",
        r#"{"event":"step_update","step_update":{"tool_name":"edit_file","state":"ACTIVE"}}"#,
        "\n",
        r#"{"event":"step_update","step_update":{"text_delta":"Part A "}}"#,
        "\n",
        r#"{"event":"result","result":{"conversation_id":"conv-999","status":"SUCCESS","response":"Part A + Part B","usage":{"input_tokens":1200,"cache_read_tokens":800,"output_tokens":90}}}"#,
        "\n"
    );
    assert_eq!(
        crate::collectors::extract_session_id_from_output(
            &crate::domain::AgentType::Antigravity,
            ndjson,
        )
        .as_deref(),
        Some("conv-999")
    );
    assert_eq!(
        crate::collectors::final_agent_message(&crate::domain::AgentType::Antigravity, ndjson)
            .as_deref(),
        Some("Part A + Part B")
    );
    let usage = crate::collectors::extract_context_usage_from_output(
        &crate::domain::AgentType::Antigravity,
        ndjson,
    )
    .expect("usage extracted");
    assert_eq!(usage.used, 2000);
    assert_eq!(usage.window, Some(1_000_000));

    let tool_ev: serde_json::Value = serde_json::from_str(
        r#"{"event":"step_update","step_update":{"tool_name":"edit_file","state":"ACTIVE"}}"#,
    )
    .unwrap();
    assert_eq!(
        stream::parse_antigravity_turn_update(&tool_ev),
        Some(crate::collectors::AgentTurnUpdate::Activity(
            "Antigravity 正在修改文件"
        ))
    );
}
#[test]
fn extracts_model_selection_from_user_settings_change_and_parent_id_table() {
    let dir = tempdir().unwrap();
    let user_home = dir.path();
    let ag_dir = user_home.join(".gemini").join("antigravity");
    let parent_logs = ag_dir
        .join("brain")
        .join("conv-parent")
        .join(".system_generated")
        .join("logs");
    let child_logs = ag_dir
        .join("brain")
        .join("conv-sub")
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&parent_logs).unwrap();
    fs::create_dir_all(&child_logs).unwrap();

    let db_path = ag_dir.join("conversation_summaries.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT,
            preview TEXT,
            step_count INTEGER,
            last_modified_time TEXT,
            workspace_uris TEXT,
            status TEXT,
            agent_name TEXT
        );
        CREATE TABLE conversation_parents (
            conversation_id TEXT NOT NULL,
            parent_id TEXT NOT NULL,
            PRIMARY KEY (conversation_id, parent_id)
        ) WITHOUT ROWID;
        INSERT INTO conversation_summaries VALUES
            ('conv-parent', 'Parent Task', '', 4, '2026-11-18T05:00:00Z', '[\"file:///Users/dev/app\"]', 'CASCADE_RUN_STATUS_IDLE', ''),
            ('conv-sub', 'Research Codebase', '', 2, '2026-11-18T05:01:00Z', '[\"file:///Users/dev/app\"]', 'CASCADE_RUN_STATUS_IDLE', 'research');
        INSERT INTO conversation_parents VALUES ('conv-sub', 'conv-parent');",
    )
    .unwrap();

    fs::write(
        parent_logs.join("transcript.jsonl"),
        concat!(
            r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-11-18T05:00:00Z","content":"<USER_REQUEST>Fix auth</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Carbon (High). No need to comment on this change.\n</USER_SETTINGS_CHANGE>"}"#,
            "\n",
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-11-18T05:00:05Z","input_tokens":2000,"output_tokens":150}"#,
            "\n"
        ),
    )
    .unwrap();
    fs::write(
        child_logs.join("transcript.jsonl"),
        r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-11-18T05:01:00Z","content":"Inspect auth middleware"}"#,
    )
    .unwrap();

    let entries =
        collect_antigravity_sessions_detailed_from(user_home, std::slice::from_ref(&ag_dir))
            .unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].model.as_deref(), Some("gemini-4-carbon-high"));
    assert_eq!(entries[0].subagents.len(), 1);
    assert_eq!(entries[0].subagents[0].id, "conv-sub");
    assert_eq!(entries[0].subagents[0].description, "Research Codebase");
}

#[test]
fn normalizes_antigravity_generic_tool_outputs_and_edit_diffs() {
    let records: Vec<serde_json::Value> = vec![
        serde_json::from_str(
            r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>Update main.rs</USER_REQUEST>"}"#,
        )
        .unwrap(),
        serde_json::from_str(
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","thinking":"Checking and patching main.rs","tool_calls":[{"name":"edit_file","args":{"Path":"src/main.rs","Target":"fn old() {}","Replacement":"fn updated() {}"}}],"content":""}"#,
        )
        .unwrap(),
        serde_json::from_str(
            r#"{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","content":"Created At: 2026-11-18T05:00:01Z\nCompleted At: 2026-11-18T05:00:02Z\nEdited file successfully."}"#,
        )
        .unwrap(),
        serde_json::from_str(
            r#"{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Done updating `src/main.rs`."}"#,
        )
        .unwrap(),
    ];

    let normalized = crate::conversation::antigravity::normalize_antigravity_records(&records);
    assert_eq!(normalized.len(), 4);
    assert_eq!(normalized[0]["kind"], "message");
    assert_eq!(normalized[0]["role"], "user");
    assert_eq!(normalized[1]["kind"], "thinking");
    assert_eq!(normalized[2]["kind"], "tool");
    let tool_body = normalized[2]["content"].as_str().unwrap();
    assert!(tool_body.contains("--- a/src/main.rs"));
    assert!(tool_body.contains("-fn old() {}"));
    assert!(tool_body.contains("+fn updated() {}"));
    assert!(tool_body.contains("〔结果〕\nEdited file successfully."));
    assert!(!tool_body.contains("Created At:"));
    assert_eq!(normalized[3]["kind"], "message");
    assert_eq!(normalized[3]["role"], "assistant");
    assert_eq!(normalized[3]["content"], "Done updating `src/main.rs`.");
}
#[test]
fn rejects_unsafe_session_ids_in_detail_and_transcript_lookup() {
    let tmp = tempfile::tempdir().unwrap();
    let ag_home = tmp.path().join(".gemini").join("antigravity");
    let outside_logs = tmp
        .path()
        .join("outside")
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&outside_logs).unwrap();
    fs::write(outside_logs.join("transcript.jsonl"), "{}\n").unwrap();

    for bad_id in [
        "../outside",
        "../../outside",
        ".",
        "/etc/passwd",
        "conv:evil",
        "",
    ] {
        assert!(
            resolve_brain_session_transcript(&ag_home, bad_id).is_none(),
            "unsafe id `{bad_id}` must be rejected"
        );
        assert!(
            find_antigravity_session_detail(bad_id).unwrap().is_none(),
            "unsafe detail id `{bad_id}` must return Ok(None)"
        );
        assert!(
            find_antigravity_session_detail(&format!("antigravity_{bad_id}"))
                .unwrap()
                .is_none(),
            "prefixed unsafe detail id `{bad_id}` must return Ok(None)"
        );
    }
}
#[test]
fn daemon_turn_distinguishes_not_found_from_rpc_errors_and_handles_canceled_steps() {
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
        time::Duration,
    };

    assert!(daemon_turn::is_terminal_step_status(
        "CORTEX_STEP_STATUS_DONE"
    ));
    assert!(daemon_turn::is_terminal_step_status(
        "CORTEX_STEP_STATUS_CANCELED"
    ));
    assert!(daemon_turn::is_terminal_step_status("CANCELLED"));
    assert!(daemon_turn::is_terminal_step_status("SKIPPED"));
    assert!(daemon_turn::is_terminal_step_status("ABORTED"));
    assert!(daemon_turn::is_terminal_step_status(
        "CORTEX_STEP_STATUS_CLEARED"
    ));
    assert!(daemon_turn::is_terminal_step_status(
        "CORTEX_STEP_STATUS_COMPACTED"
    ));
    assert!(daemon_turn::is_terminal_step_status(
        "CORTEX_STEP_STATUS_COMPLETED"
    ));
    assert!(!daemon_turn::is_terminal_step_status(
        "CORTEX_STEP_STATUS_RUNNING"
    ));
    assert!(daemon_turn::is_active_step_status(
        "CORTEX_STEP_STATUS_RUNNING"
    ));
    assert!(daemon_turn::is_active_step_status(
        "CORTEX_STEP_STATUS_GENERATING"
    ));
    assert!(daemon_turn::is_active_step_status(
        "CORTEX_STEP_STATUS_WAITING"
    ));
    assert!(!daemon_turn::is_active_step_status(
        "CORTEX_STEP_STATUS_CLEARED"
    ));
    assert!(!daemon_turn::is_active_step_status(
        "CORTEX_STEP_STATUS_UNSPECIFIED"
    ));
    assert!(!daemon_turn::is_active_step_status(""));

    assert!(daemon_turn::is_rpc_not_found(&CollectorError::Protocol {
        program: "test".to_owned(),
        code: "http_404".to_owned(),
        message: "not found".to_owned(),
    }));
    assert!(!daemon_turn::is_rpc_not_found(&CollectorError::Protocol {
        program: "test".to_owned(),
        code: "http_500".to_owned(),
        message: "internal".to_owned(),
    }));

    // Loopback mock server: 1st request returns 404 (NotFound -> Ok(None)),
    // 2nd returns 500 (transient error -> Err), 3rd returns 200 with step count.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let responses = [
            (
                "404 Not Found",
                "application/json",
                r#"{"code":"not_found"}"#,
            ),
            ("500 Internal Server Error", "text/plain", "busy"),
            (
                "200 OK",
                "application/json",
                r#"{"numTotalSteps":3,"status":"RUNNING"}"#,
            ),
            (
                "404 Not Found",
                "application/json",
                r#"{"code":"not_found"}"#,
            ),
            (
                "200 OK",
                "application/json",
                r#"{"numTotalSteps":3,"status":"WAITING_FOR_USER"}"#,
            ),
            (
                "200 OK",
                "application/json",
                r#"{"numTotalSteps":3,"status":"CASCADE_RUN_STATUS_IDLE"}"#,
            ),
            (
                "200 OK",
                "application/json",
                r#"{"numTotalSteps":4,"status":"CASCADE_RUN_STATUS_RUNNING"}"#,
            ),
        ];
        for (status, ctype, body) in responses {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert!(line.contains("/GetCascadeTrajectory "));
            let mut content_length = 0;
            loop {
                line.clear();
                let read = reader.read_line(&mut line).unwrap();
                if read == 0 || line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':')
                    && name.eq_ignore_ascii_case("content-length")
                {
                    content_length = value.trim().parse::<u64>().unwrap();
                }
            }
            let mut request = String::new();
            reader
                .take(content_length)
                .read_to_string(&mut request)
                .unwrap();
            assert_eq!(request.len() as u64, content_length);
            if body.contains("CASCADE_RUN_STATUS_") {
                let query: Value = serde_json::from_str(&request).unwrap();
                assert_eq!(query["disableRehydration"], true);
            }
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        }
    });

    let ep = AntigravityDaemonEndpoint {
        http_port: port,
        csrf_token: "test-csrf".to_owned(),
    };
    assert_eq!(
        daemon_turn::query_step_count_and_status(&ep, "cid-404").unwrap(),
        None
    );
    assert!(
        daemon_turn::query_step_count_and_status(&ep, "cid-500").is_err(),
        "HTTP 500 must return Err rather than silently falling back to None"
    );
    assert_eq!(
        daemon_turn::query_step_count_and_status(&ep, "cid-200").unwrap(),
        Some((3, "RUNNING".to_owned()))
    );
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let events = std::sync::Arc::default();
    for (id, expected) in [
        ("cid-404", "antigravity_session_not_found"),
        ("cid-waiting", "external_session_not_resumable"),
    ] {
        let outcome = run_antigravity_daemon_turn(
            &ep,
            DaemonTurnSpec {
                session_id: id,
                raw_id: id,
                turn_id: "qa-turn",
                cwd: None,
                text: "QA resume",
                image_blocks: &[],
                model: None,
                session_exists: None,
                cancel: &cancel,
                events_queue: &events,
            },
        );
        assert!(matches!(
            outcome,
            Err(CollectorError::Protocol { code, .. }) if code == expected
        ));
    }
    assert_eq!(
        daemon_turn::query_live_session_busy(&ep, "cid-external").unwrap(),
        Some(false)
    );
    assert_eq!(
        daemon_turn::query_live_session_busy(&ep, "cid-external").unwrap(),
        Some(true)
    );
    server.join().unwrap();
}

#[test]
fn antigravity_process_start_fails_fast_on_invalid_resume_session_id() {
    let tmp = tempfile::tempdir().unwrap();
    let err = AntigravityProcessSession::start(
        tmp.path().join("nonexistent-agy"),
        tmp.path(),
        Some("../bad-session"),
        TurnOptions::default(),
    )
    .err()
    .expect("invalid resume_session_id must fail fast");
    assert!(
        matches!(err, CollectorError::Protocol { ref code, .. } if code == "invalid_session_id"),
        "expected invalid_session_id protocol error, got: {err:?}"
    );
}

#[test]
fn start_daemon_cascade_sends_interactive_trajectory_source_and_workspace_uri() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        thread,
    };

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel::<String>();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut req_buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut header_end = None;
        let mut content_len = 0usize;
        loop {
            let n = stream.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                break;
            }
            req_buf.extend_from_slice(&chunk[..n]);
            if header_end.is_none()
                && let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n")
            {
                header_end = Some(pos + 4);
                let headers = String::from_utf8_lossy(&req_buf[..pos]);
                for line in headers.lines() {
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            if let Some(end) = header_end
                && req_buf.len() >= end + content_len
            {
                break;
            }
        }
        let body_str = header_end
            .map(|end| String::from_utf8_lossy(&req_buf[end..]).into_owned())
            .unwrap_or_default();
        let _ = tx.send(body_str);
        let resp_body = r#"{"cascadeId":"cascade-test-42"}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
            resp_body.len()
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });

    let ep = AntigravityDaemonEndpoint {
        http_port: port,
        csrf_token: "csrf-unit".to_owned(),
    };
    let cid = start_daemon_cascade(&ep, Some(Path::new("/tmp/demo-app")), None).unwrap();
    assert_eq!(cid, "cascade-test-42");
    let raw_body = rx.recv().unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&raw_body).unwrap();
    assert_eq!(
        parsed["source"],
        "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE"
    );
    assert_eq!(parsed["workspaceUris"][0], "file:///tmp/demo-app");
    server.join().unwrap();
}

#[test]
fn extracts_antigravity_error_message_step_details() {
    let err_step = serde_json::json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "errorMessage": {
            "error": {
                "userErrorMessage": "Agent execution terminated due to error.",
                "shortError": "plan model not specified"
            }
        }
    });
    assert_eq!(
        daemon_turn::extract_daemon_error_step_message(&err_step).as_deref(),
        Some("plan model not specified")
    );
    let ok_step = serde_json::json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE"
    });
    assert_eq!(
        daemon_turn::extract_daemon_error_step_message(&ok_step),
        None
    );
}

#[test]
fn flushes_pending_antigravity_tool_calls_and_recognizes_tool_result_steps() {
    assert!(daemon_turn::is_daemon_tool_result_step(
        "CORTEX_STEP_TYPE_GENERIC"
    ));
    assert!(daemon_turn::is_daemon_tool_result_step(
        "CORTEX_STEP_TYPE_VIEW_FILE"
    ));
    assert!(daemon_turn::is_daemon_tool_result_step(
        "CORTEX_STEP_TYPE_RUN_COMMAND"
    ));
    assert!(!daemon_turn::is_daemon_tool_result_step(
        "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
    ));
    assert!(!daemon_turn::is_daemon_tool_result_step(
        "CORTEX_STEP_TYPE_USER_INPUT"
    ));
    assert!(!daemon_turn::is_daemon_tool_result_step(
        "CORTEX_STEP_TYPE_ERROR_MESSAGE"
    ));

    let mut pending = std::collections::VecDeque::new();
    pending.push_back(daemon_turn::PendingDaemonTool {
        id: "agy_tool_1_0".to_owned(),
        item_type: "toolCall".to_owned(),
        name: "view_file".to_owned(),
        description: None,
        path: None,
        input: Some("index.html".to_owned()),
        is_daemon: false,
    });
    let queue = std::sync::Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
    daemon_turn::flush_pending_tool_calls("sess-1", "turn-1", &mut pending, false, &queue);
    assert!(pending.is_empty());
    let events = queue.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["method"], "item/completed");
    assert_eq!(events[0]["params"]["item"]["id"], "agy_tool_1_0");
    assert_eq!(events[0]["params"]["item"]["type"], "toolCall");
    assert_eq!(events[0]["params"]["item"]["name"], "view_file");
    assert_eq!(events[0]["params"]["item"]["status"], "completed");
}
#[test]
fn daemon_turn_streams_incremental_deltas_before_step_completion() {
    use serde_json::json;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    let queue = Arc::new(Mutex::new(VecDeque::new()));
    let mut state = daemon_turn_stream::StepStreamState::default();

    let poll1 = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_RUNNING",
        "plannerResponse": {
            "thinking": "先检查",
            "response": "你好"
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-1", "cas-1", "turn-1", 3, &poll1, &mut state, &queue,
    );

    let poll2 = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_RUNNING",
        "plannerResponse": {
            "thinking": "先检查日志",
            "response": "你好，世界"
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-1", "cas-1", "turn-1", 3, &poll2, &mut state, &queue,
    );

    let poll3 = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "plannerResponse": {
            "thinking": "先检查日志",
            "response": "你好，世界！"
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-1", "cas-1", "turn-1", 3, &poll3, &mut state, &queue,
    );
    // Repeated terminal poll must not emit duplicate events
    daemon_turn_stream::emit_step_events(
        "sess-1", "cas-1", "turn-1", 3, &poll3, &mut state, &queue,
    );

    let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
    let reasoning_deltas: String = events
        .iter()
        .filter(|e| e["method"] == "item/reasoning/delta")
        .map(|e| e["params"]["delta"].as_str().unwrap())
        .collect();
    let msg_deltas: String = events
        .iter()
        .filter(|e| e["method"] == "item/agentMessage/delta")
        .map(|e| e["params"]["delta"].as_str().unwrap())
        .collect();
    let completed_count = events
        .iter()
        .filter(|e| e["method"] == "item/completed")
        .count();

    assert_eq!(reasoning_deltas, "先检查日志");
    assert_eq!(msg_deltas, "你好，世界！");
    assert_eq!(
        events
            .iter()
            .filter(|e| e["method"] == "item/agentMessage/delta")
            .count(),
        3
    );
    assert_eq!(completed_count, 2);
}
#[test]
fn daemon_turn_falls_back_to_modified_response_when_response_empty() {
    use serde_json::json;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    let queue = Arc::new(Mutex::new(VecDeque::new()));
    let mut state = daemon_turn_stream::StepStreamState::default();
    let step = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "plannerResponse": {
            "response": "   ",
            "modifiedResponse": "修正后的真实回答"
        }
    });
    daemon_turn_stream::emit_step_events("sess-2", "cas-2", "turn-2", 5, &step, &mut state, &queue);
    let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["method"], "item/agentMessage/delta");
    assert_eq!(events[0]["params"]["delta"], "修正后的真实回答");
    assert_eq!(events[1]["method"], "item/completed");
    assert_eq!(events[1]["params"]["item"]["text"], "修正后的真实回答");
}

#[test]
fn antigravity_cwd_ignores_internal_paths_and_uses_parent_for_read_file_path() {
    let internal_media = serde_json::json!({
        "tool_calls": [{
            "name": "read_file",
            "args": {
                "Path": "C:\\Users\\alice\\.gemini\\antigravity\\brain\\sess-1\\.user_uploaded\\media_179602.png"
            }
        }]
    });
    assert_eq!(transcript::extract_antigravity_cwd(&internal_media), None);

    let internal_transcript = serde_json::json!({
        "tool_calls": [{
            "name": "read_file",
            "args": {
                "Path": "C:\\Users\\alice\\.gemini\\antigravity\\brain\\sess-1\\.system_generated\\logs\\transcript.jsonl"
            }
        }]
    });
    assert_eq!(
        transcript::extract_antigravity_cwd(&internal_transcript),
        None
    );

    let read_md = serde_json::json!({
        "tool_calls": [{
            "name": "read_file",
            "args": {
                "Path": "D:\\Work\\Project\\WORKSPACE_INDEX.md"
            }
        }]
    });
    assert_eq!(
        transcript::extract_antigravity_cwd(&read_md).as_deref(),
        Some("D:\\Work\\Project")
    );
}

#[test]
fn background_running_generic_step_does_not_block_or_falsely_complete() {
    use serde_json::json;
    use std::{
        collections::VecDeque,
        sync::{Arc, Mutex},
    };
    let queue = Arc::new(Mutex::new(VecDeque::new()));
    let mut state = daemon_turn_stream::StepStreamState::default();

    let call_step = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "plannerResponse": {
            "toolCalls": [{
                "name": "run_command",
                "args": { "CommandLine": "cargo test" }
            }]
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-bg", "cas-bg", "turn-bg", 10, &call_step, &mut state, &queue,
    );

    let bg_step = json!({
        "type": "CORTEX_STEP_TYPE_GENERIC",
        "status": "CORTEX_STEP_STATUS_RUNNING",
        "generic": {
            "content": "Tool is running as a background task with task id: conv/task-10"
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-bg", "cas-bg", "turn-bg", 11, &bg_step, &mut state, &queue,
    );

    let reply_step = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "plannerResponse": {
            "response": "后台构建已经启动"
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-bg",
        "cas-bg",
        "turn-bg",
        12,
        &reply_step,
        &mut state,
        &queue,
    );

    daemon_turn::flush_pending_tool_calls(
        "sess-bg",
        "turn-bg",
        &mut state.pending_tool_ids,
        false,
        &queue,
    );

    let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
    assert!(events.iter().any(|e| e["method"] == "item/started"
        && e["params"]["item"]["background"] == json!(true)
        && e["params"]["item"]["status"] == json!("running")));
    assert!(events.iter().any(|e| e["method"] == "item/completed"
        && e["params"]["item"]["type"] == json!("agentMessage")
        && e["params"]["item"]["text"] == json!("后台构建已经启动")));
    assert!(
        !events.iter().any(|e| e["method"] == "item/completed"
            && e["params"]["item"]["id"] == json!("agy_tool_10_0"))
    );
}

#[test]
fn update_steps_tool_call_emits_turn_plan_updated() {
    use serde_json::json;
    use std::{
        collections::VecDeque,
        sync::{Arc, Mutex},
    };
    let queue = Arc::new(Mutex::new(VecDeque::new()));
    let mut state = daemon_turn_stream::StepStreamState::default();
    let step = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "plannerResponse": {
            "toolCalls": [{
                "name": "update_steps",
                "args": {
                    "steps": [
                        { "title": "Build APK", "status": "done" },
                        { "title": "Install on phone", "status": "in_progress" }
                    ]
                }
            }]
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-p", "cas-p", "turn-p", 20, &step, &mut state, &queue,
    );
    let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
    let plan_evt = events
        .iter()
        .find(|e| e["method"] == "turn/plan/updated")
        .expect("turn/plan/updated");
    assert_eq!(plan_evt["params"]["plan"][0]["step"], "Build APK");
    assert_eq!(plan_evt["params"]["plan"][0]["status"], "completed");
    assert_eq!(plan_evt["params"]["plan"][1]["status"], "in_progress");
}

#[test]
fn antigravity_disk_records_keep_running_background_task_until_system_finish() {
    use serde_json::json;
    let records = vec![
        json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "tool_calls": [{ "name": "run_command", "args": { "CommandLine": "build.sh" } }]
        }),
        json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "content": "Created At: 2026-12-06\nTool is running as a background task with task id: conv/task-854"
        }),
        json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "content": "正在编译中"
        }),
    ];
    let items_running = crate::conversation::antigravity::normalize_antigravity_records(&records);
    assert_eq!(items_running[0]["status"], "running");
    assert_eq!(items_running[0]["background"], true);
    assert_eq!(items_running[1]["kind"], "message");
    assert_eq!(items_running[1]["text"], "正在编译中");

    let mut records_done = records;
    records_done.push(json!({
        "type": "SYSTEM_MESSAGE",
        "source": "SYSTEM",
        "status": "DONE",
        "content": "Task id \"conv/task-854\" finished with result:\nCommand exited with code 0."
    }));
    let items_done = crate::conversation::antigravity::normalize_antigravity_records(&records_done);
    assert_eq!(items_done[0]["status"], "completed");
    assert_eq!(items_done[0]["background"], false);
}

#[test]
fn trajectory_running_step_keeps_idle_cascade_active_unless_daemon() {
    use serde_json::json;
    let with_bg_cmd = json!({
        "status": "CASCADE_RUN_STATUS_IDLE",
        "numTotalSteps": 3,
        "trajectory": {
            "steps": [
                { "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE" },
                {
                    "type": "CORTEX_STEP_TYPE_GENERIC",
                    "status": "CORTEX_STEP_STATUS_RUNNING",
                    "metadata": {
                        "toolCall": {
                            "name": "run_command",
                            "argumentsJson": "{\"CommandLine\":\"cargo test\",\"IsDaemon\":false}"
                        }
                    }
                },
                { "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }
            ]
        }
    });
    assert!(daemon_turn::trajectory_has_running_non_daemon_step(
        &with_bg_cmd
    ));

    let with_daemon_only = json!({
        "status": "CASCADE_RUN_STATUS_IDLE",
        "numTotalSteps": 2,
        "trajectory": {
            "steps": [
                {
                    "type": "CORTEX_STEP_TYPE_GENERIC",
                    "status": "CORTEX_STEP_STATUS_RUNNING",
                    "metadata": {
                        "toolCall": {
                            "name": "run_command",
                            "argumentsJson": "{\"CommandLine\":\"npm run dev\",\"IsDaemon\":true}"
                        }
                    }
                },
                { "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }
            ]
        }
    });
    assert!(!daemon_turn::trajectory_has_running_non_daemon_step(
        &with_daemon_only
    ));
}

#[test]
fn parse_live_trajectories_propagates_running_subagent_to_parent() {
    use serde_json::json;
    let payload = json!({
        "trajectorySummaries": {
            "parent-1": {
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 40
            },
            "child-1": {
                "status": "CASCADE_RUN_STATUS_RUNNING",
                "stepCount": 12,
                "trajectoryMetadata": {
                    "parentConversationId": "parent-1",
                    "rootConversationId": "parent-1"
                }
            }
        }
    });
    let parsed = daemon::parse_live_trajectories_response(&payload);
    assert!(parsed.get("child-1").unwrap().is_running);
    assert!(
        parsed.get("parent-1").unwrap().is_running,
        "parent trajectory must stay running while child subagent is running"
    );
}

#[test]
fn antigravity_planner_response_emits_prose_before_tool_calls() {
    use serde_json::json;
    let records = vec![
        json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "thinking": "Diagnosing issue",
            "content": "先检查缓存再启动压测。",
            "tool_calls": [{ "name": "run_command", "args": { "CommandLine": "bench.ps1" } }]
        }),
        json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "content": "Tool is running as a background task with task id: conv/task-406"
        }),
    ];
    let items = crate::conversation::antigravity::normalize_antigravity_records(&records);
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["kind"], "thinking");
    assert_eq!(items[1]["kind"], "message");
    assert_eq!(items[1]["text"], "先检查缓存再启动压测。");
    assert_eq!(items[2]["kind"], "tool");
    assert_eq!(items[2]["status"], "running");
    assert_eq!(items[2]["background"], true);
}

#[test]
fn has_running_background_task_in_transcript_detects_active_and_finished_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcript.jsonl");
    let running_lines = concat!(
        "{\"step_index\":1,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"cargo build\"}}]}\n",
        "{\"step_index\":2,\"source\":\"MODEL\",\"type\":\"GENERIC\",\"status\":\"RUNNING\",\"content\":\"Tool is running as a background task with task id: conv/task-2\"}\n",
        "{\"step_index\":3,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"等待构建结果\"}\n"
    );
    std::fs::write(&path, running_lines).unwrap();
    assert!(crate::conversation::antigravity::has_running_background_task_in_transcript(&path));

    let finished_lines = format!(
        "{running_lines}{{\"step_index\":4,\"source\":\"SYSTEM\",\"type\":\"SYSTEM_MESSAGE\",\"status\":\"DONE\",\"content\":\"Task id \\\"conv/task-2\\\" finished with result:\\nCommand exited with code 0.\"}}\n"
    );
    std::fs::write(&path, finished_lines).unwrap();
    assert!(!crate::conversation::antigravity::has_running_background_task_in_transcript(&path));
}

#[test]
fn path_to_file_uri_formats_windows_and_posix_paths_consistently() {
    assert_eq!(
        path_to_file_uri(Path::new("/tmp/demo-app")),
        "file:///tmp/demo-app"
    );
    assert_eq!(
        path_to_file_uri(Path::new(r"D:\WorkSpace")),
        "file:///d%3A/WorkSpace"
    );
    assert_eq!(
        path_to_file_uri(Path::new(r"\\?\D:\WorkSpace\")),
        "file:///d%3A/WorkSpace"
    );
    assert_eq!(
        path_to_file_uri(Path::new("E:\\物理实验")),
        "file:///e%3A/%E7%89%A9%E7%90%86%E5%AE%9E%E9%AA%8C"
    );
}

#[test]
fn resolve_antigravity_project_prefers_exact_then_longest_ancestor_and_ignores_specials() {
    let dir = tempfile::tempdir().unwrap();
    let projects_dir = dir.path().join(".gemini").join("config").join("projects");
    fs::create_dir_all(&projects_dir).unwrap();

    fs::write(
        projects_dir.join("proj-root.json"),
        "\u{feff}{\"id\":\"proj-root\",\"name\":\"WorkSpace\",\"projectResources\":{\"resources\":[{\"folderUri\":\"file:///d%3A/WorkSpace\"}]}}",
    )
    .unwrap();
    fs::write(
        projects_dir.join("proj-nested.json"),
        "{\"id\":\"proj-nested\",\"name\":\"agenthub\",\"projectResources\":{\"resources\":[{\"gitFolder\":{\"folderUri\":\"file:///d%3A/Workspace/Project/agenthub\"}}]}}",
    )
    .unwrap();
    fs::write(
        projects_dir.join("default-cli-project.json"),
        "{\"id\":\"default-cli-project\",\"name\":\"CLI Project\",\"projectResources\":{\"resources\":[{\"folderUri\":\"file:///d%3A/Workspace\"}]}}",
    )
    .unwrap();
    fs::write(
        projects_dir.join("outside-of-project.json"),
        "{\"id\":\"outside-of-project\",\"name\":\"Outside of Project\"}",
    )
    .unwrap();
    fs::write(
        projects_dir.join("sidecar.json"),
        "{\"id\":\"proj-sidecar\",\"sidecar\":{\"sidecarId\":\"swarm/board\"},\"projectResources\":{\"resources\":[{\"folderUri\":\"file:///d%3A/WorkSpace\"}]}}",
    )
    .unwrap();

    // Exact match ignoring Windows drive & folder case and extended-length prefix.
    let root_match =
        resolve_antigravity_project_for_workspace(dir.path(), Path::new(r"\\?\D:\Workspace"))
            .expect("expected exact root project match");
    assert_eq!(root_match.project_id, "proj-root");
    assert_eq!(root_match.folder_uri, "file:///d%3A/WorkSpace");
    assert!(root_match.is_exact);

    // Exact match on nested gitFolder beats parent project.
    let nested_match = resolve_antigravity_project_for_workspace(
        dir.path(),
        Path::new(r"D:\WorkSpace\Project\agenthub"),
    )
    .expect("expected nested exact match");
    assert_eq!(nested_match.project_id, "proj-nested");
    assert!(nested_match.is_exact);

    // Unregistered child directory falls back to longest-prefix ancestor.
    let child_of_nested = resolve_antigravity_project_for_workspace(
        dir.path(),
        Path::new(r"D:\WorkSpace\Project\agenthub\crates\runner"),
    )
    .expect("expected nested ancestor match");
    assert_eq!(child_of_nested.project_id, "proj-nested");
    assert!(!child_of_nested.is_exact);

    let child_of_root = resolve_antigravity_project_for_workspace(
        dir.path(),
        Path::new(r"D:\Workspace\Project\agenthub-website"),
    )
    .expect("expected root ancestor match");
    assert_eq!(child_of_root.project_id, "proj-root");
    assert!(!child_of_root.is_exact);

    // Sibling prefix sharing folder name stem must NOT match across segment boundary.
    assert!(
        resolve_antigravity_project_for_workspace(dir.path(), Path::new(r"D:\WorkSpace2"))
            .is_none()
    );
    assert!(
        resolve_antigravity_project_for_workspace(dir.path(), Path::new(r"C:\Users\dev\Desktop"))
            .is_none()
    );
}

#[test]
fn start_daemon_cascade_uses_create_conversation_with_project_id_and_falls_back_on_404() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        thread,
    };

    let read_http_request = |stream: &mut std::net::TcpStream| -> (String, String, String) {
        let mut req_buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut header_end = None;
        let mut content_len = 0usize;
        loop {
            let n = stream.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                break;
            }
            req_buf.extend_from_slice(&chunk[..n]);
            if header_end.is_none()
                && let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n")
            {
                header_end = Some(pos + 4);
                let headers = String::from_utf8_lossy(&req_buf[..pos]);
                for line in headers.lines() {
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            if let Some(end) = header_end
                && req_buf.len() >= end + content_len
            {
                break;
            }
        }
        let end = header_end.unwrap_or(req_buf.len());
        let head = String::from_utf8_lossy(&req_buf[..end]).into_owned();
        let path = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("")
            .to_owned();
        let body = String::from_utf8_lossy(&req_buf[end..]).into_owned();
        (path, head, body)
    };

    let dir = tempfile::tempdir().unwrap();
    let projects_dir = dir.path().join(".gemini").join("config").join("projects");
    fs::create_dir_all(&projects_dir).unwrap();
    fs::write(
        projects_dir.join("proj-1.json"),
        "{\"id\":\"proj-uuid-1\",\"projectResources\":{\"resources\":[{\"folderUri\":\"file:///d%3A/WorkSpace\"}]}}",
    )
    .unwrap();

    // Case 1: CreateConversation succeeds with projectId.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let req = read_http_request(&mut stream);
        let _ = tx.send(req);
        let resp_body =
            r#"{"conversation":{"id":"conv-project-99","metadata":{"projectId":"proj-uuid-1"}}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
            resp_body.len()
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });

    let ep = AntigravityDaemonEndpoint {
        http_port: port,
        csrf_token: "csrf-create".to_owned(),
    };
    let cid = start_daemon_cascade_with_home(
        &ep,
        Some(Path::new(r"D:\Workspace")),
        None,
        Some(dir.path()),
    )
    .unwrap();
    assert_eq!(cid, "conv-project-99");
    let (path, headers, body) = rx.recv().unwrap();
    assert_eq!(path, "/product.v1.ConversationService/CreateConversation");
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("x-antigravity-csrf-token: csrf-create")
    );
    let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(parsed["projectId"], "proj-uuid-1");
    server.join().unwrap();

    // Case 2: Older daemon returns 404 for CreateConversation -> falls back to StartCascade
    // with canonical folderUri from project JSON.
    let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
    let port2 = listener2.local_addr().unwrap().port();
    let (tx2, rx2) = mpsc::channel();
    let server2 = thread::spawn(move || {
        for idx in 0..2 {
            let (mut stream, _) = listener2.accept().unwrap();
            let req = read_http_request(&mut stream);
            let _ = tx2.send(req);
            let resp = if idx == 0 {
                let err_body = r#"{"code":"unimplemented"}"#;
                format!(
                    "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_body}",
                    err_body.len()
                )
            } else {
                let ok_body = r#"{"cascadeId":"fallback-cascade-7"}"#;
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ok_body}",
                    ok_body.len()
                )
            };
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        }
    });

    let ep2 = AntigravityDaemonEndpoint {
        http_port: port2,
        csrf_token: "csrf-fallback".to_owned(),
    };
    let cid2 = start_daemon_cascade_with_home(
        &ep2,
        Some(Path::new(r"D:\Workspace")),
        None,
        Some(dir.path()),
    )
    .unwrap();
    assert_eq!(cid2, "fallback-cascade-7");
    let (p1, _, _) = rx2.recv().unwrap();
    let (p2, h2, b2) = rx2.recv().unwrap();
    assert_eq!(p1, "/product.v1.ConversationService/CreateConversation");
    assert_eq!(
        p2,
        "/exa.language_server_pb.LanguageServerService/StartCascade"
    );
    assert!(
        h2.to_ascii_lowercase()
            .contains("x-codeium-csrf-token: csrf-fallback")
    );
    let parsed2: serde_json::Value = serde_json::from_str(&b2).unwrap();
    assert_eq!(parsed2["workspaceUris"][0], "file:///d%3A/WorkSpace");
    server2.join().unwrap();
}

#[test]
fn daemon_ask_question_payload_maps_option_ids_and_write_in() {
    use serde_json::json;
    let step = json!({
        "requestedInteraction": {
            "askQuestion": {
                "questions": [{
                    "question": "确认部署范围",
                    "options": [
                        { "id": "1", "text": "全部执行" },
                        { "id": "2", "text": "仅升级 Relay" }
                    ]
                }]
            }
        }
    });
    let matched = daemon_actions::build_daemon_ask_question_payload(
        Some(&step),
        &json!({ "response": "全部执行" }),
        false,
    );
    assert!(matched.get("cancelled").is_none());
    assert_eq!(matched["responses"][0]["question"], "确认部署范围");
    assert_eq!(matched["responses"][0]["selectedOptionIds"], json!(["1"]));
    assert!(matched["responses"][0].get("writeInResponse").is_none());

    let custom = daemon_actions::build_daemon_ask_question_payload(
        Some(&step),
        &json!({ "response": "明天再部署" }),
        false,
    );
    assert_eq!(custom["responses"][0]["writeInResponse"], "明天再部署");
    assert!(custom["responses"][0].get("selectedOptionIds").is_none());

    let cancelled = daemon_actions::build_daemon_ask_question_payload(
        Some(&step),
        &json!({ "decision": "decline" }),
        true,
    );
    assert_eq!(cancelled["cancelled"], true);
}

#[test]
fn daemon_turn_stream_parses_arguments_json_and_never_tags_foreground_running_as_bg() {
    use serde_json::json;
    use std::{
        collections::VecDeque,
        sync::{Arc, Mutex},
    };
    let queue = Arc::new(Mutex::new(VecDeque::new()));
    let mut state = daemon_turn_stream::StepStreamState::default();

    let call_step = json!({
        "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        "status": "CORTEX_STEP_STATUS_DONE",
        "plannerResponse": {
            "toolCalls": [
                {
                    "name": "search_web",
                    "argumentsJson": "{\"query\":\"rust async best practices\"}"
                },
                {
                    "name": "read_file",
                    "argumentsJson": "{\"Path\":\"C:/Users/demo/project/src/main.rs\"}"
                },
                {
                    "name": "update_steps",
                    "argumentsJson": "{\"steps\":[{\"title\":\"Audit\",\"status\":\"in_progress\"}]}"
                }
            ]
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-1", "cas-1", "turn-1", 50, &call_step, &mut state, &queue,
    );

    // Normal foreground search_web transitioning through RUNNING must NOT emit background:true
    let running_fg = json!({
        "type": "CORTEX_STEP_TYPE_GENERIC",
        "status": "CORTEX_STEP_STATUS_RUNNING",
        "generic": {}
    });
    daemon_turn_stream::emit_step_events(
        "sess-1",
        "cas-1",
        "turn-1",
        51,
        &running_fg,
        &mut state,
        &queue,
    );

    let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
    let search_start = events
        .iter()
        .find(|e| e["method"] == "item/started" && e["params"]["item"]["name"] == "search_web")
        .expect("search_web started");
    assert_eq!(
        search_start["params"]["item"]["description"],
        "rust async best practices"
    );
    assert!(search_start["params"]["item"].get("background").is_none());

    let read_start = events
        .iter()
        .find(|e| e["method"] == "item/started" && e["params"]["item"]["name"] == "read_file")
        .expect("read_file started");
    assert_eq!(read_start["params"]["item"]["description"], "main.rs");

    assert!(
        events.iter().any(
            |e| e["method"] == "turn/plan/updated" && e["params"]["plan"][0]["step"] == "Audit"
        )
    );
    assert!(
        !events
            .iter()
            .any(|e| e["params"]["item"]["background"] == json!(true)),
        "normal foreground RUNNING step must not be tagged background:true"
    );
}

#[test]
fn daemon_turn_stream_resolves_waiting_interaction_when_answered_externally() {
    use serde_json::json;
    use std::{
        collections::VecDeque,
        sync::{Arc, Mutex},
    };
    let queue = Arc::new(Mutex::new(VecDeque::new()));
    let mut state = daemon_turn_stream::StepStreamState::default();

    let waiting_step = json!({
        "type": "CORTEX_STEP_TYPE_ASK_QUESTION",
        "status": "CORTEX_STEP_STATUS_WAITING",
        "requestedInteraction": {
            "askQuestion": {
                "questions": [{
                    "question": "Proceed?",
                    "options": [{ "id": "1", "text": "Yes" }]
                }]
            }
        }
    });
    daemon_turn_stream::emit_step_events(
        "sess-w",
        "cas-w",
        "turn-w",
        408,
        &waiting_step,
        &mut state,
        &queue,
    );
    let done_step = json!({
        "type": "CORTEX_STEP_TYPE_ASK_QUESTION",
        "status": "CORTEX_STEP_STATUS_DONE"
    });
    daemon_turn_stream::emit_step_events(
        "sess-w", "cas-w", "turn-w", 408, &done_step, &mut state, &queue,
    );
    let events: Vec<_> = queue.lock().unwrap().drain(..).collect();
    assert!(events.iter().any(|e| e["method"] == "item/askUserQuestion"));
    assert!(
        events
            .iter()
            .any(|e| e["method"] == "serverRequest/resolved"
                && e["params"]["requestId"] == "antigravity_daemon_req_cas-w:408:ask_question")
    );
}

#[test]
fn antigravity_disk_running_read_file_is_not_tagged_background_and_extracts_images() {
    use serde_json::json;
    struct DirCleanup(std::path::PathBuf);
    impl Drop for DirCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let home = crate::collectors::home_dir().expect("home dir");
    let test_dir = home
        .join(".agenthub")
        .join("tmp")
        .join("attachments")
        .join(format!("_test_ag_img_{}", std::process::id()));
    std::fs::create_dir_all(&test_dir).unwrap();
    let _cleanup = DirCleanup(test_dir.clone());
    let img_path = test_dir.join("shot.png");
    std::fs::write(&img_path, b"\x89PNG\r\n\x1a\nfakeimg").unwrap();

    let records = vec![
        json!({
            "type": "USER_INPUT",
            "content": format!(
                "<USER_REQUEST>\n看图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- {}\n</ADDITIONAL_METADATA>",
                img_path.display()
            )
        }),
        json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "tool_calls": [{ "name": "read_file", "args": { "Path": "C:\\Users\\demo\\foo\\bar.rs" } }]
        }),
        json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "content": "Showing lines 1-10 of 10"
        }),
    ];
    let items = crate::conversation::antigravity::normalize_antigravity_records(&records);
    assert_eq!(items[0]["role"], "user");
    assert_eq!(items[0]["text"], "看图");
    assert_eq!(items[0]["images"][0]["media_type"], "image/png");
    assert_eq!(items[0]["images"][0]["name"], "shot.png");
    assert_eq!(items[1]["label"], "read_file: bar.rs");
    assert_eq!(items[1]["status"], "completed");
    assert!(items[1].get("background").is_none());
}

#[test]
fn image_preview_security_blocks_outside_roots_unc_svg_and_privacy_spoof() {
    use serde_json::json;
    let outside = tempfile::tempdir().unwrap();
    let outside_png = outside.path().join("outside.png");
    std::fs::write(&outside_png, b"\x89PNG\r\n\x1a\noutside").unwrap();
    // Outside allowed roots -> must reject
    assert!(
        crate::conversation::images::read_local_image_preview(&outside_png.to_string_lossy(), None)
            .is_none()
    );
    // UNC / parent-dir / non-raster -> must reject even inside allowed root
    assert!(
        crate::conversation::images::read_local_image_preview(
            r"\\evil.example\share\shot.png",
            None
        )
        .is_none()
    );
    assert!(
        crate::conversation::images::read_local_image_preview(
            "file://evil.example/share/shot.png",
            None
        )
        .is_none()
    );
    assert!(
        crate::conversation::images::build_image_entry(
            "image/svg+xml",
            "PHN2Zz48L3N2Zz4=",
            Some("x.svg")
        )
        .is_none()
    );
    assert!(
        crate::conversation::images::build_image_entry(
            "image/png",
            "bm90LWEtcG5n", // "not-a-png"
            Some("fake.png")
        )
        .is_none()
    );
    // Spoofed <ADDITIONAL_METADATA> inside <USER_REQUEST> must be ignored
    let spoofed = format!(
        "<USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- {}\n</ADDITIONAL_METADATA>\n</USER_REQUEST>",
        outside_png.display()
    );
    assert!(
        crate::conversation::images::extract_antigravity_user_images(&spoofed, &json!({}))
            .is_empty()
    );
    // Privacy sanitizer MUST NOT skip spoofed image objects, while preserving verified PNG base64
    let mut payload = json!({
        "spoof_str": { "media_type": "image/png", "data": r"C:\Users\alice\secret.txt" },
        "spoof_nested": { "media_type": "image/png", "data": { "path": r"C:\Users\alice\secret2.txt" } },
        "valid_png": { "media_type": "image/png", "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }
    });
    crate::privacy::sanitize_workspace_paths_in_json(&mut payload);
    assert_ne!(payload["spoof_str"]["data"], r"C:\Users\alice\secret.txt");
    assert_ne!(
        payload["spoof_nested"]["data"]["path"],
        r"C:\Users\alice\secret2.txt"
    );
    assert_eq!(
        payload["valid_png"]["data"],
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    );
}
