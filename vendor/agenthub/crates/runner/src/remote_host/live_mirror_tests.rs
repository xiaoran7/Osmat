use super::*;
use std::io::Write;

#[test]
fn mirrors_desktop_transcript_append_without_duplicate_snapshots() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let thread_id = "11111111-2222-3333-4444-555555555555";
    let transcript = codex_sessions.join(format!("rollout-2026-11-23-{thread_id}.jsonl"));
    let line1 = json!({"type": "session_meta", "payload": {"id": thread_id}});
    let line2 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "hello desktop"}]
        }
    });
    std::fs::write(&transcript, format!("{line1}\n{line2}\n")).unwrap();

    let binding = SessionBinding {
        hub_session_id: "hub-mirror-1".into(),
        provider_session_id: thread_id.into(),
        workspace_path: workspace.path().to_path_buf(),
        control_connected: false,
        execution_state: ExecutionState::Unknown,
        current_turn_id: None,
        host_generation: "gen-1".into(),
    };
    let mut sessions = HashMap::new();
    sessions.insert(binding.hub_session_id.clone(), binding.clone());

    let initial_items = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        thread_id,
        Some(workspace.path()),
    );
    assert_eq!(initial_items.len(), 1);

    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_from_items(&binding.hub_session_id, &initial_items, None, t0);

    // No change yet -> nothing emitted and file fingerprints get cached.
    let t1 = t0 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t1)
            .is_empty()
    );
    assert!(
        !mirror.entries[&binding.hub_session_id]
            .file_fingerprints
            .is_empty()
    );

    // Desktop appends an assistant reply to the rollout JSONL file.
    let line3 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "live reply from desktop"}]
        }
    });
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap();
    writeln!(file, "{line3}").unwrap();
    file.flush().unwrap();

    let t2 = t1 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    let events = mirror.poll_sessions(home.path(), "gen-1", &sessions, t2);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "history/snapshot");
    assert!(events[0].binding.is_none());
    assert_eq!(events[0].raw["params"]["mirrored"], json!(true));
    let items = events[0].raw["params"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[1]["text"], json!("live reply from desktop"));

    // Polling again with no further writes emits nothing (active cadence checked too).
    let t3 = t2 + MIRROR_ACTIVE_INTERVAL + Duration::from_millis(10);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t3)
            .is_empty()
    );
}

#[test]
fn empty_seeded_session_mirrors_first_desktop_message_immediately() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let thread_id = "22222222-3333-4444-5555-666666666666";
    let transcript = codex_sessions.join(format!("rollout-2026-11-23-{thread_id}.jsonl"));

    let binding = SessionBinding {
        hub_session_id: "hub-mirror-empty".into(),
        provider_session_id: thread_id.into(),
        workspace_path: workspace.path().to_path_buf(),
        control_connected: false,
        execution_state: ExecutionState::Idle,
        current_turn_id: None,
        host_generation: "gen-1".into(),
    };
    let mut sessions = HashMap::new();
    sessions.insert(binding.hub_session_id.clone(), binding.clone());

    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_from_items(&binding.hub_session_id, &[], None, t0);

    let line1 = json!({"type": "session_meta", "payload": {"id": thread_id}});
    let line2 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "first turn on desktop"}]
        }
    });
    std::fs::write(&transcript, format!("{line1}\n{line2}\n")).unwrap();

    let t1 = t0 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    let events = mirror.poll_sessions(home.path(), "gen-1", &sessions, t1);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "history/snapshot");
    let items = events[0].raw["params"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["text"], json!("first turn on desktop"));
}

#[test]
fn persisted_hash_emits_snapshot_when_transcript_finished_during_restart() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let changed_id = "33333333-4444-5555-6666-777777777777";
    let unchanged_id = "44444444-5555-6666-7777-888888888888";
    let changed_file = codex_sessions.join(format!("rollout-2026-11-26-{changed_id}.jsonl"));
    let unchanged_file = codex_sessions.join(format!("rollout-2026-11-26-{unchanged_id}.jsonl"));

    let write_user = |id: &str, text: &str| {
        format!(
            "{}\n{}\n",
            json!({"type": "session_meta", "payload": {"id": id}}),
            json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": text}]
                }
            })
        )
    };
    std::fs::write(
        &changed_file,
        write_user(changed_id, "question before restart"),
    )
    .unwrap();
    std::fs::write(
        &unchanged_file,
        write_user(unchanged_id, "already up to date"),
    )
    .unwrap();

    let pre_changed = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        changed_id,
        Some(workspace.path()),
    );
    let pre_unchanged = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        unchanged_id,
        Some(workspace.path()),
    );
    let mut persisted = HashMap::new();
    persisted.insert(
        "hub-changed".to_owned(),
        crate::collectors::json_sha256(&Value::Array(pre_changed)),
    );
    persisted.insert(
        "hub-unchanged".to_owned(),
        crate::collectors::json_sha256(&Value::Array(pre_unchanged)),
    );

    // Desktop finishes the turn while Runner is down.
    let reply = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "completed while runner restarted"}]
        }
    });
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&changed_file)
        .unwrap();
    writeln!(file, "{reply}").unwrap();
    file.flush().unwrap();

    let mut sessions = HashMap::new();
    for (hub, native) in [("hub-changed", changed_id), ("hub-unchanged", unchanged_id)] {
        sessions.insert(
            hub.to_owned(),
            SessionBinding {
                hub_session_id: hub.to_owned(),
                provider_session_id: native.to_owned(),
                workspace_path: workspace.path().to_path_buf(),
                control_connected: false,
                execution_state: ExecutionState::Unknown,
                current_turn_id: None,
                host_generation: "gen-2".into(),
            },
        );
    }

    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_persisted_hashes(persisted, t0);

    let events = mirror.poll_sessions(home.path(), "gen-2", &sessions, t0);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].hub_session_id.as_deref(), Some("hub-changed"));
    assert_eq!(events[0].kind, "history/snapshot");
    let items = events[0].raw["params"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[1]["text"], json!("completed while runner restarted"));

    // Second poll emits nothing for either session.
    let t1 = t0 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-2", &sessions, t1)
            .is_empty()
    );
}

#[test]
fn detached_running_preview_still_mirrors_and_plugin_sessions_are_skipped() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let thread_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    let transcript = codex_sessions.join(format!("rollout-2026-11-26-{thread_id}.jsonl"));
    let line1 = json!({"type": "session_meta", "payload": {"id": thread_id}});
    let line2 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "initial prompt"}]
        }
    });
    std::fs::write(&transcript, format!("{line1}\n{line2}\n")).unwrap();

    let initial_items = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        thread_id,
        Some(workspace.path()),
    );
    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_from_items("hub-running-preview", &initial_items, None, t0);

    let line3 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "streamed while desktop running"}]
        }
    });
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap();
    writeln!(f, "{line3}").unwrap();
    f.flush().unwrap();

    let mut sessions = HashMap::new();
    sessions.insert(
        "hub-running-preview".to_owned(),
        SessionBinding {
            hub_session_id: "hub-running-preview".to_owned(),
            provider_session_id: thread_id.to_owned(),
            workspace_path: workspace.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Running,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        },
    );
    sessions.insert(
        "hub-acp-plugin".to_owned(),
        SessionBinding {
            hub_session_id: "hub-acp-plugin".to_owned(),
            provider_session_id: "acp_demo_1".to_owned(),
            workspace_path: workspace.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        },
    );

    assert_eq!(
        provider_for_session_id("acp_demo_1"),
        AgentType::Plugin("acp".to_string())
    );
    let t1 = t0 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    let events = mirror.poll_sessions(home.path(), "gen-1", &sessions, t1);
    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0].hub_session_id.as_deref(),
        Some("hub-running-preview")
    );
    assert!(!mirror.entries.contains_key("hub-acp-plugin"));
}

#[test]
fn fs_watcher_change_bypasses_calm_interval_for_instant_mirror() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let thread_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    let transcript = codex_sessions.join(format!("rollout-2026-12-05-{thread_id}.jsonl"));
    let line1 = json!({"type": "session_meta", "payload": {"id": thread_id}});
    let line2 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "hello"}]
        }
    });
    std::fs::write(&transcript, format!("{line1}\n{line2}\n")).unwrap();

    let initial_items = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        thread_id,
        Some(workspace.path()),
    );
    let mut sessions = HashMap::new();
    sessions.insert(
        "hub-fs-instant".to_owned(),
        SessionBinding {
            hub_session_id: "hub-fs-instant".to_owned(),
            provider_session_id: thread_id.to_owned(),
            workspace_path: workspace.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        },
    );

    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_from_items("hub-fs-instant", &initial_items, None, t0);
    // First poll caches fingerprints and schedules next_check_at = t0 + MIRROR_CALM_INTERVAL
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t0)
            .is_empty()
    );

    let line3 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "instant push"}]
        }
    });
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap();
    writeln!(f, "{line3}").unwrap();
    f.flush().unwrap();

    // Still well before MIRROR_CALM_INTERVAL, but bumping OS watcher seq triggers instant mirror.
    crate::live_watcher::bump_for_test();
    let events = mirror.poll_sessions(
        home.path(),
        "gen-1",
        &sessions,
        t0 + Duration::from_millis(5),
    );
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "history/snapshot");
    assert_eq!(
        events[0].raw["params"]["items"][1]["text"],
        json!("instant push")
    );
}

#[test]
fn idle_sessions_beyond_parse_budget_never_starve_dirty_session() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let mut sessions = HashMap::new();
    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    let mut target_file = PathBuf::new();

    for i in 0..8usize {
        let tid = format!("00000000-0000-0000-0000-00000000000{i}");
        let hub = format!("hub-many-{i}");
        let file = codex_sessions.join(format!("rollout-2026-12-06-{tid}.jsonl"));
        let line1 = json!({"type": "session_meta", "payload": {"id": tid}});
        let line2 = json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": format!("prompt {i}")}]
            }
        });
        std::fs::write(&file, format!("{line1}\n{line2}\n")).unwrap();
        if i == 7 {
            target_file = file.clone();
        }
        let items = crate::conversation::load_session_conversation_with_workspace(
            home.path(),
            AgentType::Codex,
            &tid,
            Some(workspace.path()),
        );
        mirror.seed_from_items(&hub, &items, None, t0);
        sessions.insert(
            hub.clone(),
            SessionBinding {
                hub_session_id: hub,
                provider_session_id: tid,
                workspace_path: workspace.path().to_path_buf(),
                control_connected: false,
                execution_state: ExecutionState::Idle,
                current_turn_id: None,
                host_generation: "gen-1".into(),
            },
        );
    }

    // Prime fingerprints for all 8 sessions (takes 2 ticks with parse budget 4).
    let t_prime = t0 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t_prime)
            .is_empty()
    );
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t_prime)
            .is_empty()
    );

    // Append to session #7 only; bump FS watcher seq and verify it is mirrored in 1 tick.
    let reply = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "not starved"}]
        }
    });
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&target_file)
        .unwrap();
    writeln!(f, "{reply}").unwrap();
    f.flush().unwrap();

    crate::live_watcher::bump_for_test();
    let events = mirror.poll_sessions(
        home.path(),
        "gen-1",
        &sessions,
        t_prime + Duration::from_millis(5),
    );
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].hub_session_id.as_deref(), Some("hub-many-7"));
    assert_eq!(
        events[0].raw["params"]["items"][1]["text"],
        json!("not starved")
    );
}

#[test]
fn snapshot_cooldown_throttles_rapid_fs_bursts_and_flushes_after_cooldown() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let thread_id = "cccccccc-dddd-eeee-ffff-000000000001";
    let transcript = codex_sessions.join(format!("rollout-2026-12-08-{thread_id}.jsonl"));
    let line1 = json!({"type": "session_meta", "payload": {"id": thread_id}});
    let line2 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "burst test"}]
        }
    });
    std::fs::write(&transcript, format!("{line1}\n{line2}\n")).unwrap();

    let initial_items = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        thread_id,
        Some(workspace.path()),
    );
    let mut sessions = HashMap::new();
    sessions.insert(
        "hub-burst".to_owned(),
        SessionBinding {
            hub_session_id: "hub-burst".to_owned(),
            provider_session_id: thread_id.to_owned(),
            workspace_path: workspace.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Running,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        },
    );

    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_from_items("hub-burst", &initial_items, None, t0);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t0)
            .is_empty()
    );

    // First write after calm mirrors immediately when FS watcher ticks.
    let append_reply = |text: &str| {
        let row = json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": text}]
            }
        });
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap();
        writeln!(f, "{row}").unwrap();
        f.flush().unwrap();
    };
    append_reply("first chunk");
    crate::live_watcher::bump_for_test();
    let t1 = t0 + Duration::from_millis(10);
    let ev1 = mirror.poll_sessions(home.path(), "gen-1", &sessions, t1);
    assert_eq!(ev1.len(), 1);
    assert_eq!(ev1[0].kind, "history/snapshot");

    // Rapid second write within snapshot cooldown must NOT emit a duplicate snapshot.
    append_reply("second chunk during cooldown");
    crate::live_watcher::bump_for_test();
    let t2 = t1 + Duration::from_millis(500);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t2)
            .is_empty()
    );

    // Once cooldown expires, ONE consolidated snapshot flushes the latest text.
    let t3 = t1 + MIRROR_SMALL_SNAPSHOT_COOLDOWN + Duration::from_millis(10);
    let ev3 = mirror.poll_sessions(home.path(), "gen-1", &sessions, t3);
    assert_eq!(ev3.len(), 1);
    assert_eq!(ev3[0].kind, "history/snapshot");
    let items = ev3[0].raw["params"]["items"].as_array().unwrap();
    assert_eq!(
        items.last().unwrap()["text"],
        json!("second chunk during cooldown")
    );
}

#[test]
fn unchanged_fingerprint_poll_transitions_quiet_mirrored_session_out_of_running() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let codex_sessions = home.path().join(".codex").join("sessions");
    std::fs::create_dir_all(&codex_sessions).unwrap();

    let thread_id = "dddddddd-eeee-ffff-0000-111111111111";
    let transcript = codex_sessions.join(format!("rollout-2026-12-23-{thread_id}.jsonl"));
    let line1 = json!({"type": "session_meta", "payload": {"id": thread_id}});
    let line2 = json!({
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "finish quietly"}]
        }
    });
    let line3 = json!({
        "type": "event_msg",
        "payload": {"type": "task_complete"}
    });
    std::fs::write(&transcript, format!("{line1}\n{line2}\n{line3}\n")).unwrap();

    let initial_items = crate::conversation::load_session_conversation_with_workspace(
        home.path(),
        AgentType::Codex,
        thread_id,
        Some(workspace.path()),
    );
    let mut sessions = HashMap::new();
    sessions.insert(
        "hub-quiet".to_owned(),
        SessionBinding {
            hub_session_id: "hub-quiet".to_owned(),
            provider_session_id: thread_id.to_owned(),
            workspace_path: workspace.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Idle,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        },
    );

    let mut mirror = LiveTranscriptMirror::default();
    let t0 = Instant::now();
    mirror.seed_from_items("hub-quiet", &initial_items, None, t0);

    // First poll populates cached file_fingerprints while file is unchanged.
    let t1 = t0 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    assert!(
        mirror
            .poll_sessions(home.path(), "gen-1", &sessions, t1)
            .is_empty()
    );
    assert!(!mirror.entries["hub-quiet"].file_fingerprints.is_empty());

    // Simulate a mirrored session still marked Running whose file stops changing.
    sessions.get_mut("hub-quiet").unwrap().execution_state = ExecutionState::Running;
    mirror.entries.get_mut("hub-quiet").unwrap().last_running = Some(true);

    // Next poll hits the unchanged-fingerprint fast path and must still emit Idle.
    let t2 = t1 + MIRROR_CALM_INTERVAL + Duration::from_millis(10);
    let events = mirror.poll_sessions(home.path(), "gen-1", &sessions, t2);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "thread/status/changed");
    assert_eq!(
        events[0].binding.as_ref().map(|b| b.execution_state),
        Some(ExecutionState::Idle)
    );
    assert_eq!(events[0].raw["params"]["status"]["type"], json!("idle"));
    assert_eq!(mirror.entries["hub-quiet"].last_running, Some(false));
}
