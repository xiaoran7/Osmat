use super::*;
use std::io::Write;

fn message(role: &str, text: &str) -> Value {
    json!({"type":"response_item","payload":{"type":"message","role":role,"content":[{"type":"output_text","text":text}]}})
}

#[test]
fn codex_child_accepts_only_its_declared_inherited_parent() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("rollout-child.jsonl");
    let child = json!({"type":"session_meta","payload":{"id":"child","forked_from_id":"root","source":{"subagent":{"thread_spawn":{"parent_thread_id":"root"}}}}});
    let ancestor = json!({"type":"session_meta","payload":{"id":"root"}});
    let start = json!({"type":"event_msg","payload":{"type":"task_started","turn_attribution":{"parent_turn_id":"root-turn"}}});
    let log = format!(
        "{child}\n{ancestor}\n{}\n{start}\n{}\n",
        message("user", "inherited"),
        message("assistant", "child result")
    );
    fs::write(&path, &log).unwrap();
    let read = || load_session_conversation(home.path(), AgentType::Codex, "child");
    let items = read();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["text"], "child result");
    fs::write(&path, log.split(&start.to_string()).next().unwrap()).unwrap();
    assert!(read().is_empty());
    fs::write(
        &path,
        log.replace("\"id\":\"root\"", "\"id\":\"different\""),
    )
    .unwrap();
    assert!(read().is_empty());
}

#[test]
fn claude_fork_uses_the_folder_that_owns_the_subagent() {
    let fork = "395026cc-0793-49d1-b8fc-078c33ee0810";
    let home = tempfile::tempdir().unwrap();
    let project = home.path().join(".claude/projects/demo");
    let dir = project.join(fork).join("subagents");
    fs::create_dir_all(&dir).unwrap();
    let prompt =
        json!({"type":"user","isSidechain":true,"message":{"role":"user","content":"review"}});
    fs::write(dir.join("agent-worker.jsonl"), format!("{prompt}\n")).unwrap();
    let path = project.join(format!("{fork}.jsonl"));
    let parent = crate::collectors::claude_subagent_owner(&path, "inherited");
    let child = crate::collectors::claude_subagent_session_id(parent, "worker");
    let read = |id| load_session_conversation(home.path(), AgentType::ClaudeCode, id);
    assert_eq!(read(&child)[0]["text"], "review");
    assert!(read("claude_sub_inherited__worker").is_empty());
}

#[test]
fn claude_child_reads_sidechain_on_cold_load_and_append_but_parent_ignores_it() {
    let home = tempfile::tempdir().unwrap();
    let project = home.path().join(".claude/projects/demo");
    let dir = project.join("root/subagents");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("agent-worker.jsonl");
    let prompt =
        json!({"type":"user","isSidechain":true,"message":{"role":"user","content":"inspect"}});
    let reply = json!({"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"verified"}]}});
    fs::write(&path, format!("{prompt}\n")).unwrap();
    fs::write(project.join("root.jsonl"), format!("{prompt}\n")).unwrap();
    let read = |id| load_session_conversation(home.path(), AgentType::ClaudeCode, id);
    assert!(read("claude_root").is_empty());
    assert_eq!(read("claude_sub_root__worker")[0]["text"], "inspect");
    writeln!(
        fs::OpenOptions::new().append(true).open(&path).unwrap(),
        "{reply}"
    )
    .unwrap();
    assert_eq!(read("claude_sub_root__worker")[1]["text"], "verified");
}

#[test]
fn codex_reads_uuid_segments_alongside_the_original_rollout() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let thread = "11111111-2222-3333-4444-555555555555";
    let segment = "22222222-3333-4444-5555-666666666666";
    let first = dir.join(format!("rollout-2026-12-19T20-47-39-{thread}.jsonl"));
    let next = dir.join(format!(
        "rollout-2026-12-19T20-48-12-{thread}_{segment}.jsonl"
    ));
    let meta = json!({"type":"session_meta","payload":{"id":thread}});
    let prompt = message("user", "check");
    let answer = message("assistant", "done");
    fs::write(&first, format!("{meta}\n{prompt}\n")).unwrap();
    fs::write(&next, format!("{meta}\n{prompt}\n{answer}\n")).unwrap();

    // A mirror restored after restart only knows the unchanged original file.
    let previous = first.metadata().unwrap();
    let saved = [(first, previous.len(), previous.modified().ok())];
    let (files, items) =
        load_session_conversation_if_changed(home.path(), AgentType::Codex, thread, None, &saved)
            .unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["text"], "check");
    assert_eq!(items[1]["text"], "done");
    assert!(
        load_session_conversation_if_changed(home.path(), AgentType::Codex, thread, None, &files)
            .is_none()
    );
    assert!(load_session_conversation(home.path(), AgentType::Codex, segment).is_empty());
}

#[test]
fn codex_watcher_adds_a_segment_to_an_open_date_only_rollout() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let thread = "11111111-2222-3333-4444-555555555555";
    let segment = "22222222-3333-4444-5555-666666666666";
    let meta = json!({"type":"session_meta","payload":{"id":thread}});
    fs::write(
        dir.join(format!("rollout-2026-12-18-{thread}.jsonl")),
        format!("{meta}\n{}\n", message("user", "first")),
    )
    .unwrap();
    let load = |known: &[TranscriptFileFingerprint]| {
        load_session_conversation_if_changed(home.path(), AgentType::Codex, thread, None, known)
    };
    let (saved, initial) = load(&[]).unwrap();
    assert_eq!(initial.len(), 1);
    fs::write(
        dir.join(format!(
            "rollout-2026-12-19T20-48-12-{thread}_{segment}.jsonl"
        )),
        format!("{meta}\n{}\n", message("assistant", "new")),
    )
    .unwrap();
    crate::live_watcher::bump_for_test();
    let (files, items) = load(&saved).unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(items[0]["text"], "first");
    assert_eq!(items[1]["text"], "new");
    assert!(load(&files).is_none());
}

#[test]
fn codex_short_continuation_keeps_middle_of_large_original_within_budget() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let mut first = fs::File::create(dir.join("rollout-2026-12-18-parts.jsonl")).unwrap();
    let padding = " ".repeat(6 * 1024 * 1024);
    writeln!(first, "{}", message("user", "opening")).unwrap();
    writeln!(first, "{padding}\n{}", message("assistant", "middle")).unwrap();
    writeln!(first, "{padding}\n{padding}\n{}", message("user", "end")).unwrap();
    drop(first);
    fs::write(
        dir.join("rollout-2026-12-19T20-48-12-parts_continuation.jsonl"),
        message("assistant", "answer").to_string(),
    )
    .unwrap();
    let items = load_session_conversation(home.path(), AgentType::Codex, "parts");
    assert_eq!(items.len(), 4);
    assert_eq!(items[1]["text"], "middle");
    assert_eq!(items[3]["text"], "answer");
}

#[test]
fn codex_turn_duration_survives_append_and_full_reload() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let mut file = fs::File::create(dir.join("rollout-duration.jsonl")).unwrap();
    let mut answer = message("assistant", "完成");
    answer["payload"]["phase"] = json!("final_answer");
    let done = json!({"type":"event_msg","payload":{"type":"task_complete","duration_ms":1434539}});
    let read = || load_session_conversation(home.path(), AgentType::Codex, "duration");
    writeln!(file, "{}", message("user", "检查")).unwrap();
    writeln!(file, "{answer}").unwrap();
    assert!(read()[1].get("duration_ms").is_none());
    writeln!(file, "{done}").unwrap();
    let items = read();
    assert_eq!(items[1]["duration_ms"], 1434539);
    writeln!(file, "{}", message("user", "继续")).unwrap();
    writeln!(file, "{}", message("assistant", "进行中")).unwrap();
    writeln!(file, "{done}").unwrap();
    let items = read();
    assert_eq!(items.len(), 4);
    assert!(items[3].get("duration_ms").is_none());
    fs::copy(
        dir.join("rollout-duration.jsonl"),
        dir.join("rollout-full.jsonl"),
    )
    .unwrap();
    assert_eq!(
        load_session_conversation(home.path(), AgentType::Codex, "full"),
        items
    );
}

#[test]
fn codex_compaction_retracts_only_its_own_final_on_append_and_reopen() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let mut file = fs::File::create(dir.join("rollout-handoff.jsonl")).unwrap();
    let answer = |text: &str| {
        let mut item = message("assistant", text);
        item["payload"]["phase"] = json!("final_answer");
        item
    };
    let compact =
        json!({"type":"compacted","payload":{"message":"summary:\n交接目标\n继续处理\n"}});
    let read = || load_session_conversation(home.path(), AgentType::Codex, "handoff");
    writeln!(file, "{}", message("user", "请总结")).unwrap();
    writeln!(file, "{}", answer("交接目标\n继续处理")).unwrap();
    writeln!(
        file,
        "{}",
        json!({"type":"event_msg","payload":{"type":"task_complete"}})
    )
    .unwrap();
    writeln!(file, "{compact}").unwrap();
    writeln!(file, "{}", message("user", "继续")).unwrap();
    writeln!(
        file,
        "{}",
        answer("交接目标\n继续处理\n<oai-mem-citation>note</oai-mem-citation>")
    )
    .unwrap();
    assert_eq!(read().len(), 4);
    writeln!(file, "{}", json!({"type":"token_usage_record"})).unwrap();
    writeln!(file, "{compact}").unwrap();
    writeln!(file, "{}", answer("正常回复")).unwrap();
    writeln!(file, "{compact}").unwrap();
    let items = read();
    assert_eq!(items.len(), 4);
    assert_eq!(items[1]["text"], "交接目标\n继续处理");
    assert_eq!(items[3]["text"], "正常回复");
    fs::copy(
        dir.join("rollout-handoff.jsonl"),
        dir.join("rollout-reopened.jsonl"),
    )
    .unwrap();
    assert_eq!(
        load_session_conversation(home.path(), AgentType::Codex, "reopened"),
        items
    );
}

#[test]
fn codex_large_inline_screenshots_share_one_frame_without_dropping_the_prompt() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mut png = std::io::Cursor::new(Vec::new());
    let image = image::RgbImage::from_fn(640, 480, |col, row| {
        let color = (col + row * 640).wrapping_mul(2654435761).to_le_bytes();
        image::Rgb([color[3], color[1], color[2]])
    });
    image.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let encoded = STANDARD.encode(png.into_inner());
    assert!(encoded.len() > images::MAX_IMAGE_B64_CHARS);
    let mut prompt = message("user", "看图");
    let blocks = prompt["payload"]["content"].as_array_mut().unwrap();
    for index in 0..17 {
        blocks.push(json!({"type":"input_image","image_url":format!("data:image/png;base64,{encoded}"),"name":format!("screen-{index}.png")}));
    }
    blocks.push(json!({"type":"input_image","image_url":"data:image/png;base64,invalid"}));
    let items = normalize_local_conversation_items(&prompt);
    let previews = items[0]["images"].as_array().unwrap();
    assert_eq!(items[0]["text"], "看图");
    assert_eq!(previews.len(), 17);
    assert!(serde_json::to_vec(previews).unwrap().len() <= images::HISTORY_IMAGE_BUDGET);
    for (index, preview) in previews.iter().enumerate() {
        assert!(images::is_verified_image_object(
            preview.as_object().unwrap()
        ));
        assert_eq!(preview["name"], format!("screen-{index}.png"));
        let bytes = STANDARD.decode(preview["data"].as_str().unwrap()).unwrap();
        assert!(image::load_from_memory(&bytes).is_ok());
    }
}

#[test]
fn oversized_rollout_keeps_real_opening_and_latest_answer_after_tool_flood() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let mut file = fs::File::create(dir.join("rollout-large.jsonl")).unwrap();
    writeln!(file, "{}", message("user", "actual opening")).unwrap();
    let padding = json!({"type":"turn_context","payload":{"type":"turn_context","padding":"x".repeat(18000)}}).to_string();
    for _ in 0..2200 {
        writeln!(file, "{padding}").unwrap();
    }
    writeln!(
        file,
        "{}",
        message("assistant", "final natural language answer")
    )
    .unwrap();
    for i in 0..500 {
        writeln!(file, "{}", json!({"type":"response_item","payload":{"type":"function_call","name":"Read","arguments":format!("tool-{i}")}})).unwrap();
    }
    drop(file);
    let items = load_session_conversation(home.path(), AgentType::Codex, "large");
    assert_eq!(items[0]["content"], "actual opening");
    assert!(
        items
            .iter()
            .any(|i| i["content"] == "final natural language answer")
    );
    assert!(items.iter().any(|i| i["label"] == "历史记录折叠"));
    assert!(serde_json::to_vec(&items).unwrap().len() < MAX_CONVERSATION_RESPONSE_BYTES);
}

#[test]
fn verified_fragments_merge_by_record_time_not_file_mtime_and_deduplicate_overlap() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join(".codex/sessions");
    fs::create_dir_all(&dir).unwrap();
    let mut first = message("user", "opening");
    first["timestamp"] = json!("2026-01-01T00:00:00Z");
    let mut last = message("assistant", "latest");
    last["timestamp"] = json!("2026-01-02T00:00:00Z");
    let meta =
        json!({"type":"session_meta","timestamp":"2026-01-01T00:00:00Z","payload":{"id":"parts"}});
    fs::write(
        dir.join("a-parts.jsonl"),
        format!("{meta}\n{first}\n{last}\n"),
    )
    .unwrap();
    fs::write(dir.join("z-parts.jsonl"), format!("{meta}\n{first}\n")).unwrap();
    let wrong = json!({"type":"session_meta","payload":{"id":"another"}});
    fs::write(
        dir.join("other-parts.jsonl"),
        format!("{wrong}\n{}\n", message("assistant", "wrong session")),
    )
    .unwrap();
    let items = load_session_conversation(home.path(), AgentType::Codex, "parts");
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["content"], "opening");
    assert_eq!(items[1]["content"], "latest");
}

#[test]
fn partial_lines_are_not_misparsed_and_single_message_keeps_both_ends() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("window.jsonl");
    fs::write(
        &path,
        format!(
            "{}\n{}\n{}\n{{unfinished",
            message("user", "start"),
            message("assistant", &"x".repeat(2000)),
            message("assistant", "end")
        ),
    )
    .unwrap();
    let (values, omitted) = read_transcript_windows(&path, 512);
    assert!(omitted);
    let texts = values
        .iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>();
    assert!(texts.iter().any(|l| l.contains("start")));
    assert!(texts.iter().any(|l| l.contains("end")));
    // Every returned record is already-parsed JSON, so a truncated line can
    // never reach the caller.
    assert!(values.iter().all(Value::is_object));
    let item = conversation_item(
        "assistant",
        "message",
        "",
        &format!("FIRST{}LAST", "中".repeat(30000)),
        "completed",
    );
    assert!(item["content"].as_str().unwrap().starts_with("FIRST"));
    assert!(item["content"].as_str().unwrap().ends_with("LAST"));
}

#[test]
fn claude_internal_injection_is_not_a_user_turn_but_genuine_text_is_preserved() {
    for text in [
        "Base directory for this skill: C:/skills/playwright\n# Playwright CLI Skill",
        "<local-command-stdout>done</local-command-stdout>",
    ] {
        let value = json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":text}]}});
        assert!(normalize_local_conversation_items(&value).is_empty());
    }
    let real = json!({"type":"user","message":{"role":"user","content":"请修复 Playwright CLI Skill 的文档\n<system-reminder>internal</system-reminder>"}});
    let items = normalize_local_conversation_items(&real);
    assert_eq!(items[0]["content"], "请修复 Playwright CLI Skill 的文档");
    let meta = json!({"type":"user","isMeta":true,"message":{"role":"user","content":"injected"}});
    assert!(normalize_local_conversation_items(&meta).is_empty());
}

#[test]
fn serialized_budget_counts_json_escapes_and_unicode() {
    let mut items = vec![conversation_item(
        "user",
        "message",
        "",
        "FIRST",
        "completed",
    )];
    for _ in 0..500 {
        items.push(conversation_item(
            "assistant",
            "message",
            "",
            &"\"\\\n中文".repeat(4000),
            "completed",
        ));
    }
    items.push(conversation_item(
        "assistant",
        "message",
        "",
        "LAST",
        "completed",
    ));
    let output = budget_conversation(items, false);
    assert_eq!(output[0]["content"], "FIRST");
    assert_eq!(output.last().unwrap()["content"], "LAST");
    assert!(serde_json::to_vec(&output).unwrap().len() <= MAX_CONVERSATION_RESPONSE_BYTES);
}
