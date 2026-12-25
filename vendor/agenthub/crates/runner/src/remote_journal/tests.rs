use super::*;

#[cfg(test)]
#[test]
fn remote_receipt_projection_keeps_only_hub_results() {
    let receipt = CommandReceipt {
        client_cmd_id: "command-one".into(),
        hub_session_id: "hub-one".into(),
        status: "accepted".into(),
        code: None,
        result: Some(json!({
            "binding": {
                "hub_session_id": "hub-one",
                "provider_session_id": "native-one",
                "workspace_path": "C:\\Users\\alice\\private",
                "host_generation": "generation-one",
                "control_connected": true,
                "execution_state": "idle",
                "current_turn_id": null
            },
            "turn": {"id":"turn-one","status":{"type":"inProgress"}},
            "provider_response": {
                "thread":{"id":"native-one","cwd":"C:\\Users\\alice\\private"},
                "access_token":"usable-secret"
            }
        })),
    };

    let projected = projected_remote_receipt(&receipt);

    assert_eq!(projected["result"]["turn"], json!({"id":"turn-one"}));
    assert!(projected["result"].get("provider_response").is_none());
    assert!(
        projected["result"]["binding"]["workspace_path"]
            .as_str()
            .is_some_and(|workspace| workspace.starts_with("ws-"))
    );
    let serialized = projected.to_string();
    for forbidden in ["alice", "usable-secret", "provider_response", "inProgress"] {
        assert!(!serialized.contains(forbidden));
    }
    assert_eq!(
        receipt.result.as_ref().unwrap()["provider_response"]["access_token"],
        "usable-secret"
    );
}

#[cfg(test)]
#[test]
fn approval_remote_projection_omits_provider_request_payload() {
    let approval = PendingApprovalSnapshot {
        approval_id: format!("approval-{}", "a".repeat(64)),
        hub_session_id: "hub-one".into(),
        host_generation: "generation-one".into(),
        turn_id: "turn-one".into(),
        can_approve: true,
        can_decline: false,
        tool_name: Some("Bash".into()),
        command_preview: Some("cargo test".into()),
        path: None,
        diff: None,
        description: Some("Run unit tests".into()),
        risk_level: Some("high".into()),
    };
    let event = crate::remote_host::HostEvent {
        event_id: "event-one".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("native-one".into()),
        kind: "approval_requested".into(),
        raw: json!({
            "id": 7,
            "method": "item/commandExecution/requestApproval",
            "params": {"command":"private","reason":"secret","diff":"sensitive"}
        }),
        binding: None,
        approval_id: Some(approval.approval_id.clone()),
        approval: Some(approval.clone()),
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    assert!(projected["event"].get("raw").is_none());
    assert_eq!(projected["event"]["approval"], json!(approval));
    for forbidden in ["private", "secret", "sensitive", "\"id\":7"] {
        assert!(!projected.to_string().contains(forbidden));
    }
    let local = json!({"type":"event","event":event});
    assert_eq!(local["event"]["raw"]["id"], 7);
    assert_eq!(local["event"]["raw"]["params"]["command"], "private");
}

#[cfg(test)]
#[test]
fn history_snapshot_projects_normalized_items_without_raw_paths() {
    let event = crate::remote_host::HostEvent {
        event_id: "history-one".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("sess-one".into()),
        kind: "history/snapshot".into(),
        raw: json!({"method":"history/snapshot","params":{
            "items":[{"role":"user","kind":"message","text":"检查 C:\\Users\\alice\\secret.txt","status":"completed"}],
            "provider_private":"do-not-send"
        }}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    assert_eq!(
        projected["event"]["raw"]["params"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let encoded = projected.to_string();
    assert!(!encoded.contains("alice"));
    assert!(!encoded.contains("do-not-send"));
}

#[cfg(test)]
#[test]
fn history_snapshot_projects_conversation_content_as_text() {
    // `load_session_conversation` writes the body under `content`; clients read
    // `text`. The projection is the one place allowed to bridge the two.
    let event = crate::remote_host::HostEvent {
        event_id: "history-two".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("sess-one".into()),
        kind: "history/snapshot".into(),
        raw: json!({"method":"history/snapshot","params":{
            "items":[
                {"role":"user","kind":"message","label":"","status":"completed","content":"开始"},
                {"role":"assistant","kind":"tool","label":"Bash · 结果","status":"completed","content":"ok"}
            ]
        }}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    let items = projected["event"]["raw"]["params"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items[0]["text"], "开始");
    assert_eq!(items[1]["text"], "ok");
    assert_eq!(items[1]["label"], "Bash · 结果");
    assert!(items[0].get("content").is_none());
}

#[cfg(test)]
#[test]
fn agent_message_projects_content_blocks_as_text() {
    let event = crate::remote_host::HostEvent {
        event_id: "agent-msg-one".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("sess-one".into()),
        kind: "item/completed".into(),
        raw: json!({"method":"item/completed","params":{
            "item": {
                "id": "msg-123",
                "type": "agentMessage",
                "content": [
                    {"type": "output_text", "text": "第一段回复"},
                    {"type": "output_text", "text": "第二段回复"}
                ]
            }
        }}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    let item = &projected["event"]["raw"]["params"]["item"];
    assert_eq!(item["type"], "agentMessage");
    assert_eq!(item["id"], "msg-123");
    assert_eq!(item["text"], "第一段回复\n第二段回复");
}

#[cfg(test)]
#[test]
fn started_tool_items_project_only_render_fields() {
    let event = crate::remote_host::HostEvent {
        event_id: "started-one".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("native-one".into()),
        kind: "item/started".into(),
        raw: json!({"method":"item/started","params":{"item":{
            "id":"tool-one","type":"commandExecution","command":"cargo test",
            "input":{"secret":"do-not-send"}
        }}}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    assert_eq!(
        projected["event"]["raw"]["params"]["item"],
        json!({"id":"tool-one","type":"commandExecution","command":"cargo test"})
    );
    assert!(!projected.to_string().contains("do-not-send"));
}

#[cfg(test)]
#[test]
fn codex_token_usage_projects_a_canonical_pair() {
    let event = crate::remote_host::HostEvent {
        event_id: "usage-one".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("native-one".into()),
        kind: "thread/tokenUsage/updated".into(),
        raw: json!({"method":"thread/tokenUsage/updated","params":{
            "threadId":"native-one",
            "turnId":"turn-one",
            "tokenUsage":{
                "last":{"inputTokens":42000,"cachedInputTokens":9000,"outputTokens":100},
                "total":{"inputTokens":88000,"totalTokens":90000},
                "modelContextWindow":200000,
                "internalBreakdown":"do-not-send"
            }
        }}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    assert_eq!(
        projected["event"]["raw"]["params"]["tokenUsage"],
        json!({"used":42000,"window":200000})
    );
    assert!(!projected.to_string().contains("do-not-send"));
}

#[cfg(test)]
#[test]
fn token_usage_without_a_window_still_reports_consumption() {
    let event = crate::remote_host::HostEvent {
        event_id: "usage-two".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("native-one".into()),
        kind: "thread/tokenUsage/updated".into(),
        raw: json!({"method":"thread/tokenUsage/updated","params":{
            "tokenUsage":{"last":{"inputTokens":12345}}
        }}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };
    let projected = projected_remote_event(&event).unwrap();
    assert_eq!(
        projected["event"]["raw"]["params"]["tokenUsage"],
        json!({"used":12345})
    );
}

#[cfg(test)]
#[test]
fn error_events_project_the_cause_without_raw_provider_fields() {
    let event = crate::remote_host::HostEvent {
        event_id: "error-one".into(),
        host_generation: "generation-one".into(),
        hub_session_id: Some("hub-one".into()),
        provider_session_id: Some("native-one".into()),
        kind: "error".into(),
        raw: json!({"method":"error","params":{
            "threadId":"native-one",
            "turnId":"turn-one",
            "willRetry":false,
            "error":{
                "message":"The 'gpt-6-luna' model is not supported; check C:\\Users\\alice\\codex\\config.toml",
                "codexErrorInfo":{"usageLimitReached":{"httpStatusCode":429,"internalStack":"do-not-send"}},
                "additionalDetails":{"internalStack":"do-not-send"}
            }
        }}),
        binding: None,
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    };

    let projected = projected_remote_event(&event).unwrap();

    // The console can now explain the failure instead of showing a bare state.
    let params = &projected["event"]["raw"]["params"];
    assert_eq!(params["turnId"], json!("turn-one"));
    assert_eq!(params["willRetry"], json!(false));
    let message = params["error"]["message"].as_str().unwrap();
    assert!(message.contains("gpt-6-luna"));
    // `codexErrorInfo` is an object keyed by kind, not a string: the kind survives
    // along with the one scalar that says what to do, and nothing else.
    assert_eq!(
        params["error"]["codexErrorInfo"],
        json!({"usageLimitReached":{"httpStatusCode":429}})
    );
    // Absolute paths in the provider text are rewritten, never forwarded raw.
    assert!(!message.contains("alice"));
    assert!(!message.contains("config.toml"));
    // Fields outside the allowlist stay on the machine.
    let encoded = projected.to_string();
    assert!(!encoded.contains("do-not-send"));
    assert!(!encoded.contains("internalStack"));
    assert!(!encoded.contains("additionalDetails"));
    // The local copy keeps the original for the operator's own diagnostics.
    assert_eq!(
        event.raw["params"]["error"]["additionalDetails"]["internalStack"],
        json!("do-not-send")
    );
}

#[cfg(test)]
#[test]
fn error_events_without_a_known_shape_are_dropped_rather_than_guessed() {
    for kind in [
        json!({"method":"error"}),                       // no params
        json!({"method":"error","params":{}}),           // no error object
        json!({"method":"error","params":{"error":{}}}), // no message
    ] {
        let event = crate::remote_host::HostEvent {
            event_id: "error-one".into(),
            host_generation: "generation-one".into(),
            hub_session_id: Some("hub-one".into()),
            provider_session_id: Some("native-one".into()),
            kind: "error".into(),
            raw: kind,
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let projected = projected_remote_event(&event).unwrap();
        assert!(
            projected["event"].get("raw").is_none(),
            "an unrecognised error must not invent a cause"
        );
    }
}

#[cfg(test)]
mod inbound_journal_tests {
    use super::*;
    use crate::remote_host::{ConnectMode, NativeError, RemoteAction};
    use std::path::PathBuf;

    fn command(id: &str, generation: &str) -> RemoteCommand {
        RemoteCommand {
            client_cmd_id: id.into(),
            hub_session_id: "hub-one".into(),
            host_generation: Some(generation.into()),
            command: crate::remote_host::RemoteAction::Connect {
                mode: crate::remote_host::ConnectMode::Resume,
                workspace_path: "ws-example-0123456789abcdef".into(),
                provider_session_id: Some("claude_native-one".into()),
                model: None,
                sandbox: crate::remote_host::CodexSandbox::ReadOnly,
                approval_policy: crate::remote_host::CodexApprovalPolicy::Untrusted,
                agent_type: None,
                permission_mode: None,
                initial_prompt: None,
            },
        }
    }

    fn receipt(id: &str) -> CommandReceipt {
        CommandReceipt {
            client_cmd_id: id.into(),
            hub_session_id: "hub-one".into(),
            status: "accepted".into(),
            code: None,
            result: None,
        }
    }

    fn open() -> (tempfile::TempDir, RemoteJournal) {
        let dir = tempfile::tempdir().unwrap();
        let journal = RemoteJournal::open(dir.path().join("remote.db")).unwrap();
        (dir, journal)
    }

    /// Applies `seq` end to end so the journal records both the intent and the
    /// receipt, exactly as a live command does.
    fn apply(journal: &mut RemoteJournal, seq: i64, command: &RemoteCommand) {
        assert!(matches!(
            journal.begin_inbound_command(seq, command).unwrap(),
            BeginInboundCommand::New
        ));
        journal
            .finish_inbound_command(seq, &receipt(&command.client_cmd_id), &[])
            .unwrap();
    }

    #[test]
    fn a_reissued_sequence_from_a_rebuilt_gateway_replaces_the_old_command() {
        // The state a rebuilt Gateway leaves behind: the applied watermark was
        // rewound, but the rows of the commands it no longer knows about stayed.
        // Sequence 1 then arrives carrying a different command, and rejecting it
        // fenced the transport on every reconnect.
        let (_dir, mut journal) = open();
        let stale = command("cmd-stale", "generation-old");
        apply(&mut journal, 1, &stale);
        journal
            .connection
            .execute("UPDATE remote_inbound SET received=0 WHERE singleton=1", [])
            .expect("emulate the watermark a rebuilt Gateway leaves behind");

        let current = command("cmd-current", "generation-new");
        assert!(matches!(
            journal.begin_inbound_command(1, &current).unwrap(),
            BeginInboundCommand::New
        ));
        journal
            .finish_inbound_command(1, &receipt("cmd-current"), &[])
            .unwrap();
        assert_eq!(journal.received_command_seq().unwrap(), 1);
    }

    #[test]
    fn a_reissued_sequence_never_overrides_an_unconfirmed_intent() {
        // An intent without a receipt may already have run. Replacing it would
        // let a different command at the same sequence execute a second time,
        // so the mismatch must keep failing even above the watermark.
        let (_dir, mut journal) = open();
        journal
            .begin_inbound_command(1, &command("cmd-stale", "generation-old"))
            .unwrap();
        assert!(matches!(
            journal.begin_inbound_command(1, &command("cmd-other", "generation-new")),
            Err(JournalError::InvalidAck)
        ));
    }

    #[test]
    fn restart_after_a_native_write_before_receipt_never_runs_it_twice() {
        struct NativeWrite(PathBuf);

        impl NativeTransport for NativeWrite {
            fn request(
                &mut self,
                method: &str,
                _: Value,
            ) -> std::result::Result<Value, NativeError> {
                use std::io::Write;
                assert_eq!(method, "thread/start");
                let mut output = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.0)
                    .unwrap();
                writeln!(output, "synthetic native history").unwrap();
                output.sync_all().unwrap();
                Ok(json!({"thread": {"id": "claude_fixture-native", "status": {"type": "idle"}}}))
            }

            fn respond(&mut self, _: Value, _: Value) -> std::result::Result<(), NativeError> {
                unreachable!()
            }

            fn drain(&mut self) -> std::result::Result<Vec<Value>, NativeError> {
                Ok(Vec::new())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let workspace = dunce::canonicalize(dir.path()).unwrap();
        let history = workspace.join("fixture-native.txt");
        let journal_path = workspace.join("fixture-remote.db");
        let mut host =
            NativeSessionHost::new(NativeWrite(history.clone()), vec![workspace.clone()]).unwrap();
        let mut journal = RemoteJournal::open(&journal_path).unwrap();
        let mut command = command("receipt-lost", host.generation());
        let RemoteAction::Connect {
            mode,
            workspace_path,
            provider_session_id,
            agent_type,
            ..
        } = &mut command.command
        else {
            unreachable!()
        };
        *mode = ConnectMode::Create;
        *workspace_path =
            crate::privacy::workspace_id_for_path(&workspace.to_string_lossy()).into();
        *provider_session_id = None;
        *agent_type = Some("claude_code".into());

        assert!(matches!(
            journal.begin_inbound_command(1, &command).unwrap(),
            BeginInboundCommand::New
        ));
        assert_eq!(host.handle_command(command.clone()).status, "accepted");
        drop(host);
        drop(journal);

        let host = NativeSessionHost::new(NativeWrite(history.clone()), vec![workspace]).unwrap();
        let journal = RemoteJournal::open(&journal_path).unwrap();
        let mut recovered = DurableHost::new(host, journal).unwrap();
        let receipt = recovered
            .handle_inbound_command(1, command.clone())
            .unwrap();
        assert_eq!(receipt.status, "indeterminate");
        assert_eq!(
            receipt.code.as_deref(),
            Some("previous_execution_unconfirmed")
        );
        assert_eq!(
            recovered.handle_inbound_command(1, command).unwrap(),
            receipt
        );
        assert_eq!(recovered.journal.received_command_seq().unwrap(), 1);
        assert_eq!(
            std::fs::read_to_string(history).unwrap(),
            "synthetic native history\n"
        );
    }

    #[test]
    fn a_different_command_inside_the_applied_range_still_fails() {
        // A mismatch the Host has already acknowledged is a real protocol
        // fault, not a rebuilt journal, and must keep fencing the transport.
        let (_dir, mut journal) = open();
        apply(&mut journal, 1, &command("cmd-one", "generation-one"));
        let conflict = command("cmd-other", "generation-one");
        assert!(matches!(
            journal.begin_inbound_command(1, &conflict),
            Err(JournalError::InvalidAck)
        ));
    }

    #[test]
    fn receipt_replay_only_enqueues_the_durable_outcome_once() {
        let (_dir, mut journal) = open();
        let original = command("cmd-applied", "generation-one");
        apply(&mut journal, 1, &original);
        journal.replay_inbound_receipt(1, &original).unwrap();
        assert_eq!(journal.pending(0, 10).unwrap().len(), 1);
        journal.mark_sent_through(1).unwrap();
        journal.acknowledge(1).unwrap();

        for _ in 0..2 {
            journal.replay_inbound_receipt(1, &original).unwrap();
        }
        let frames = journal.pending(1, 10).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].1["receipt_replay"], true);
        assert_eq!(
            frames[0].1["receipt"],
            projected_remote_receipt(&receipt("cmd-applied"))
        );
        assert!(matches!(
            journal.replay_inbound_receipt(2, &original),
            Err(JournalError::InvalidAck)
        ));
        assert!(matches!(
            journal.replay_inbound_receipt(1, &command("cmd-other", "generation-one")),
            Err(JournalError::InvalidAck)
        ));
        assert_eq!(journal.received_command_seq().unwrap(), 1);
    }

    #[test]
    fn resetting_the_inbound_sequence_forgets_rows_above_it() {
        let (_dir, mut journal) = open();
        apply(&mut journal, 1, &command("cmd-one", "generation-one"));
        apply(&mut journal, 2, &command("cmd-two", "generation-one"));
        apply(&mut journal, 3, &command("cmd-three", "generation-one"));
        assert_eq!(journal.received_command_seq().unwrap(), 3);

        journal.reset_inbound_command_seq(1).unwrap();
        assert_eq!(journal.received_command_seq().unwrap(), 1);

        // Replaying the forgotten sequences applies them again instead of
        // colliding with rows from the vanished journal.
        let replayed = command("cmd-replayed", "generation-two");
        assert!(matches!(
            journal.begin_inbound_command(2, &replayed).unwrap(),
            BeginInboundCommand::New
        ));
        journal
            .finish_inbound_command(2, &receipt("cmd-replayed"), &[])
            .unwrap();
        assert_eq!(journal.received_command_seq().unwrap(), 2);
    }

    #[test]
    fn replaying_same_client_cmd_id_across_host_generations_is_idempotent() {
        let (_dir, mut journal) = open();
        let gen1_cmd = command("cmd-A-gen1-buffered", "gen-1");
        let gen1_receipt = receipt("cmd-A-gen1-buffered");
        apply(&mut journal, 1, &gen1_cmd);

        // Same seq (<= received) replayed with new host_generation returns AlreadyCompleted.
        let gen2_replay = command("cmd-A-gen1-buffered", "gen-2");
        let same_seq = journal.begin_inbound_command(1, &gen2_replay).unwrap();
        assert!(matches!(
            same_seq,
            BeginInboundCommand::AlreadyCompleted(ref r) if *r == gen1_receipt
        ));

        // New seq (received + 1) replayed with new host_generation returns CompleteExisting(cached receipt).
        let next_seq = journal.begin_inbound_command(2, &gen2_replay).unwrap();
        assert!(matches!(
            next_seq,
            BeginInboundCommand::CompleteExisting(ref r) if *r == gen1_receipt
        ));
        journal
            .finish_recovered_inbound_command(2, &gen1_receipt)
            .unwrap();
        assert_eq!(journal.received_command_seq().unwrap(), 2);

        // Conflicting payload (different hub_session_id) for same client_cmd_id at new seq returns
        // rejected command_id_conflict without clobbering the original durable receipt.
        let mut conflicting = command("cmd-A-gen1-buffered", "gen-2");
        conflicting.hub_session_id = "hub-B".into();
        let conflict_res = journal.begin_inbound_command(3, &conflicting).unwrap();
        assert!(matches!(
            conflict_res,
            BeginInboundCommand::CompleteExisting(ref r)
                if r.status == "rejected" && r.code.as_deref() == Some("command_id_conflict")
        ));
        let BeginInboundCommand::CompleteExisting(conflict_receipt) = conflict_res else {
            unreachable!()
        };
        journal
            .finish_recovered_inbound_command(3, &conflict_receipt)
            .unwrap();

        // The Gateway may ask for that rejection again after it was acknowledged.
        let newest = journal.pending(0, 10).unwrap().last().unwrap().0;
        journal.mark_sent_through(newest).unwrap();
        journal.acknowledge(newest).unwrap();
        journal.replay_inbound_receipt(3, &conflicting).unwrap();
        let frames = journal.pending(newest, 10).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(
            frames[0].1["receipt"],
            projected_remote_receipt(&conflict_receipt)
        );

        // Original durable receipt remains intact on subsequent replay.
        let still_original = journal.begin_inbound_command(1, &gen1_cmd).unwrap();
        assert!(matches!(
            still_original,
            BeginInboundCommand::AlreadyCompleted(ref r) if *r == gen1_receipt
        ));
    }

    #[test]
    fn journal_migrates_legacy_db_to_incremental_vacuum_and_reclaims_trimmed_pages() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy_journal.sqlite");

        // Pre-create a legacy database without incremental auto_vacuum.
        {
            let legacy = Connection::open(&db_path).unwrap();
            legacy
                .execute_batch(
                    "PRAGMA auto_vacuum = NONE;
                     CREATE TABLE remote_commands (cmd_id TEXT PRIMARY KEY, command_json TEXT NOT NULL, receipt_json TEXT);
                     CREATE TABLE remote_sessions (hub_id TEXT PRIMARY KEY, native_id TEXT NOT NULL UNIQUE, binding_json TEXT NOT NULL);
                     CREATE TABLE remote_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL);
                     CREATE TABLE local_events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL);
                     CREATE TABLE remote_watermarks (singleton INTEGER PRIMARY KEY CHECK(singleton=1), sent INTEGER NOT NULL, acked INTEGER NOT NULL);
                     INSERT OR IGNORE INTO remote_watermarks VALUES (1,0,0);
                     CREATE TABLE remote_inbound (singleton INTEGER PRIMARY KEY CHECK(singleton=1), received INTEGER NOT NULL);
                     INSERT OR IGNORE INTO remote_inbound VALUES (1,0);
                     CREATE TABLE remote_inbound_commands (seq INTEGER PRIMARY KEY, cmd_id TEXT NOT NULL, command_json TEXT NOT NULL);
                     CREATE TABLE remote_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), device_id TEXT NOT NULL, server TEXT NOT NULL);",
                )
                .unwrap();
        }

        let mut journal = RemoteJournal::open_with_event_retention(&db_path, 4).unwrap();
        let av: i64 = journal
            .connection
            .query_row("PRAGMA auto_vacuum;", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            av, 2,
            "opening a legacy journal must migrate it to PRAGMA auto_vacuum = INCREMENTAL"
        );

        let large_text = "x".repeat(4_096);
        let batch: Vec<_> = (0..40)
            .map(|_| json!({ "event": "burst", "blob": large_text }))
            .collect();
        for payload in &batch {
            journal.append(payload, &[]).unwrap();
        }
        for seq in 1..=batch.len() {
            journal.mark_sent(seq as i64).unwrap();
        }
        journal.acknowledge(batch.len() as i64).unwrap();
        journal.reclaim_space(512).unwrap();
        let freelist: i64 = journal
            .connection
            .query_row("PRAGMA freelist_count;", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            freelist, 0,
            "incremental vacuum should reclaim trimmed/acked pages"
        );
    }

    #[test]
    fn journal_rejects_negative_watermark_and_inbound_resets() {
        let (_dir, mut journal) = open();
        assert!(matches!(
            journal.rebase_outbox_after_gateway_rewind(-1, &json!({"type":"ready"})),
            Err(JournalError::InvalidAck)
        ));
        assert!(matches!(
            journal.reset_inbound_command_seq(-1),
            Err(JournalError::InvalidAck)
        ));
        assert_eq!(journal.watermarks().unwrap(), (0, 0));
        assert_eq!(journal.received_command_seq().unwrap(), 0);
    }

    #[test]
    fn history_snapshot_and_command_output_escape_explosion_stay_under_frame_cap() {
        // Control chars expand 6x in JSON (\u0001). Even 20 items x 256 KiB of control chars
        // (~30 MiB if unbudgeted) must stay strictly below MAX_PROJECTED_FRAME_BYTES.
        let explosive = "\u{0001}".repeat(256 * 1024);
        let items: Vec<Value> = (0..20)
            .map(|i| {
                json!({
                    "role": "assistant",
                    "kind": "message",
                    "text": format!("{i}:{explosive}")
                })
            })
            .collect();
        let hist_event = crate::remote_host::HostEvent {
            event_id: "hist-big".into(),
            host_generation: "gen-1".into(),
            hub_session_id: Some("hub-1".into()),
            provider_session_id: Some("sess-1".into()),
            kind: "history/snapshot".into(),
            raw: json!({"method": "history/snapshot", "params": {"items": items}}),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let projected = projected_remote_event(&hist_event).unwrap();
        let encoded = serde_json::to_vec(&projected).unwrap();
        assert!(
            encoded.len() <= MAX_PROJECTED_FRAME_BYTES,
            "projected history/snapshot exceeded frame cap: {}",
            encoded.len()
        );
        assert_eq!(
            projected["event"]["raw"]["params"]["truncated"],
            json!(true)
        );

        // Array of many strings in item/completed commandExecution shares a total JSON budget.
        let big_chunks: Vec<Value> = (0..12).map(|_| json!("\"".repeat(512 * 1024))).collect();
        let cmd_event = crate::remote_host::HostEvent {
            event_id: "cmd-big".into(),
            host_generation: "gen-1".into(),
            hub_session_id: Some("hub-1".into()),
            provider_session_id: Some("sess-1".into()),
            kind: "item/completed".into(),
            raw: json!({
                "method": "item/completed",
                "params": {
                    "item": {
                        "id": "cmd-1",
                        "type": "commandExecution",
                        "output": big_chunks
                    }
                }
            }),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let projected_cmd = projected_remote_event(&cmd_event).unwrap();
        let encoded_cmd = serde_json::to_vec(&projected_cmd).unwrap();
        assert!(
            encoded_cmd.len() <= MAX_PROJECTED_FRAME_BYTES,
            "projected commandExecution exceeded frame cap: {}",
            encoded_cmd.len()
        );
    }

    #[test]
    fn mirror_snapshot_hashes_persist_and_backfill_from_local_events() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("journal.db");
        let mut journal = RemoteJournal::open(&db).unwrap();

        let binding_a = SessionBinding {
            hub_session_id: "hub-a".into(),
            provider_session_id: "antigravity_aaa".into(),
            workspace_path: dir.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Unknown,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        };
        let binding_b = SessionBinding {
            hub_session_id: "hub-b".into(),
            provider_session_id: "antigravity_bbb".into(),
            workspace_path: dir.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Unknown,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        };
        let items_a = json!([{"role":"user","kind":"message","content":"hi a"}]);
        let items_b = json!([{"role":"user","kind":"message","content":"hi b"}]);
        let payload_a = json!({
            "type": "event",
            "event": {
                "kind": "history/snapshot",
                "hub_session_id": "hub-a",
                "raw": {"method": "history/snapshot", "params": {"items": items_a}}
            }
        });
        let payload_b = json!({
            "type": "event",
            "event": {
                "kind": "history/snapshot",
                "hub_session_id": "hub-b",
                "raw": {"method": "history/snapshot", "params": {"items": items_b}}
            }
        });

        journal
            .append_batch(&[
                BatchedAppend {
                    local: &payload_a,
                    remote: None,
                    bindings: std::slice::from_ref(&binding_a),
                },
                BatchedAppend {
                    local: &payload_b,
                    remote: None,
                    bindings: std::slice::from_ref(&binding_b),
                },
            ])
            .unwrap();

        // Simulate upgrading an older DB where hub-b has local_events but no session_mirror_state row.
        journal
            .connection
            .execute("DELETE FROM session_mirror_state WHERE hub_id='hub-b'", [])
            .unwrap();

        let hashes = journal.load_mirror_snapshot_hashes().unwrap();
        assert_eq!(
            hashes.get("hub-a").copied(),
            Some(crate::collectors::json_sha256(&items_a))
        );
        assert_eq!(
            hashes.get("hub-b").copied(),
            Some(crate::collectors::json_sha256(&items_b))
        );
        // Backfilled row is now persisted in session_mirror_state.
        let stored_count: i64 = journal
            .connection
            .query_row("SELECT COUNT(*) FROM session_mirror_state", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(stored_count, 2);
    }

    #[test]
    fn detach_session_receipt_deletes_persisted_binding_and_mirror_state() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("journal.db");
        let mut journal = RemoteJournal::open(&db).unwrap();

        let binding = SessionBinding {
            hub_session_id: "hub-detach".into(),
            provider_session_id: "claude_detach-1".into(),
            workspace_path: dir.path().to_path_buf(),
            control_connected: false,
            execution_state: ExecutionState::Unknown,
            current_turn_id: None,
            host_generation: "gen-1".into(),
        };
        let snap = json!({
            "type": "event",
            "event": {
                "kind": "history/snapshot",
                "hub_session_id": "hub-detach",
                "raw": {"method": "history/snapshot", "params": {"items": [{"role":"user","kind":"message","content":"hi"}]}}
            }
        });
        journal
            .append_local(&snap, std::slice::from_ref(&binding))
            .unwrap();
        assert_eq!(journal.bindings().unwrap().len(), 1);

        let cmd = RemoteCommand {
            client_cmd_id: "cmd-detach-1".into(),
            hub_session_id: "hub-detach".into(),
            host_generation: Some("gen-1".into()),
            command: crate::remote_host::RemoteAction::DetachSession,
        };
        journal.begin_inbound_command(1, &cmd).unwrap();
        let receipt = CommandReceipt {
            client_cmd_id: "cmd-detach-1".into(),
            hub_session_id: "hub-detach".into(),
            status: "accepted".into(),
            code: None,
            result: Some(json!({ "detached": true })),
        };
        journal.finish_inbound_command(1, &receipt, &[]).unwrap();

        assert!(journal.bindings().unwrap().is_empty());
        assert!(journal.load_mirror_snapshot_hashes().unwrap().is_empty());
        let outbox = journal.pending(0, 10).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].1["receipt"]["result"]["detached"], json!(true));
    }

    #[test]
    fn projects_reasoning_tool_deltas_file_change_and_normalizes_array_output() {
        let reasoning_delta = crate::remote_host::HostEvent {
            event_id: "ev-r".into(),
            host_generation: "gen-1".into(),
            hub_session_id: Some("hub-1".into()),
            provider_session_id: Some("ag-1".into()),
            kind: "item/reasoning/delta".into(),
            raw: json!({
                "method": "item/reasoning/delta",
                "params": {"itemId": "antigravity_reason:turn-1", "turnId": "turn-1", "delta": "先检查配置"}
            }),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let proj_r = projected_remote_event(&reasoning_delta).unwrap();
        assert_eq!(
            proj_r["event"]["raw"]["params"],
            json!({"itemId": "antigravity_reason:turn-1", "turnId": "turn-1", "delta": "先检查配置"})
        );

        let file_change = crate::remote_host::HostEvent {
            event_id: "ev-f".into(),
            host_generation: "gen-1".into(),
            hub_session_id: Some("hub-1".into()),
            provider_session_id: Some("ag-1".into()),
            kind: "item/completed".into(),
            raw: json!({
                "method": "item/completed",
                "params": {
                    "item": {
                        "id": "fc-1",
                        "type": "fileChange",
                        "path": "src/app.ts",
                        "status": "completed",
                        "diff": "+ok"
                    }
                }
            }),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let proj_f = projected_remote_event(&file_change).unwrap();
        assert_eq!(
            proj_f["event"]["raw"]["params"]["item"]["type"],
            "fileChange"
        );
        assert_eq!(proj_f["event"]["raw"]["params"]["item"]["diff"], "+ok");

        let cmd_arr = crate::remote_host::HostEvent {
            event_id: "ev-c".into(),
            host_generation: "gen-1".into(),
            hub_session_id: Some("hub-1".into()),
            provider_session_id: Some("ag-1".into()),
            kind: "item/completed".into(),
            raw: json!({
                "method": "item/completed",
                "params": {
                    "item": {
                        "id": "cmd-1",
                        "type": "commandExecution",
                        "command": ["git", "status"],
                        "output": [{"text": "clean"}],
                        "toolName": "Bash",
                        "exitCode": 0
                    }
                }
            }),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let proj_c = projected_remote_event(&cmd_arr).unwrap();
        let item = &proj_c["event"]["raw"]["params"]["item"];
        assert_eq!(item["command"], json!("git status"));
        assert_eq!(item["output"], json!("clean"));
        assert_eq!(item["toolName"], json!("Bash"));
        assert_eq!(item["exitCode"], json!(0));
    }

    #[test]
    fn quarantine_poison_outbox_frame_strips_raw_then_replaces_without_dropping_receipts() {
        let (_dir, mut journal) = open();
        journal
            .enqueue_remote(&json!({
                "type": "event",
                "event": {
                    "event_id": "ev-poison",
                    "host_generation": "gen-1",
                    "kind": "item/completed",
                    "raw": {"params": {"bad": true}}
                }
            }))
            .unwrap();
        journal
            .enqueue_remote(&json!({
                "type": "receipt",
                "receipt": {
                    "client_cmd_id": "cmd-1",
                    "hub_session_id": "hub-1",
                    "status": "accepted",
                    "code": null,
                    "result": null
                }
            }))
            .unwrap();

        // First quarantine strips `raw` while preserving event metadata.
        assert!(
            journal
                .quarantine_poison_outbox_frame(1, "invalid_event")
                .unwrap()
        );
        let rows = journal.pending(0, 10).unwrap();
        assert_eq!(rows[0].0, 1);
        assert!(rows[0].1["event"].get("raw").is_none());
        assert_eq!(rows[0].1["event"]["event_id"], json!("ev-poison"));

        // Second quarantine replaces raw-less poison event with safe marker.
        assert!(
            journal
                .quarantine_poison_outbox_frame(1, "invalid_event")
                .unwrap()
        );
        let rows2 = journal.pending(0, 10).unwrap();
        assert_eq!(rows2[0].1["event"]["kind"], json!("outbox/quarantined"));

        assert!(
            !journal
                .quarantine_poison_outbox_frame(2, "unknown_command_receipt")
                .unwrap()
        );
        let rows3 = journal.pending(0, 10).unwrap();
        assert_eq!(rows3[1].1["type"], json!("receipt"));
    }

    #[test]
    fn orphan_receipt_can_be_replaced_on_wire_and_replayed_from_the_journal() {
        let (_dir, mut journal) = open();
        let command = command("cmd-orphaned", "generation-one");
        let receipt = receipt("cmd-orphaned");
        journal.begin_inbound_command(1, &command).unwrap();
        let seq = journal.finish_inbound_command(1, &receipt, &[]).unwrap();
        assert!(
            !journal
                .quarantine_poison_outbox_frame(seq, "invalid_receipt")
                .unwrap()
        );
        assert!(
            journal
                .quarantine_poison_outbox_frame(seq, "unknown_command_receipt")
                .unwrap()
        );
        let pending = journal.pending(0, 10).unwrap();
        assert_eq!(pending[0].0, seq);
        assert_eq!(pending[0].1["event"]["kind"], "outbox/quarantined");
        journal.reset_inbound_command_seq(0).unwrap();
        let BeginInboundCommand::CompleteExisting(recovered) =
            journal.begin_inbound_command(1, &command).unwrap()
        else {
            panic!("retry must recover the stored receipt");
        };
        assert_eq!(json!(recovered), json!(receipt));
    }

    #[test]
    fn projects_tool_call_started_and_completed_items() {
        let mk = |kind: &str, item: serde_json::Value| crate::remote_host::HostEvent {
            event_id: format!("ev-{kind}"),
            host_generation: "gen-1".into(),
            hub_session_id: Some("hub-1".into()),
            provider_session_id: Some("ag-1".into()),
            kind: kind.into(),
            raw: json!({"method": kind, "params": {"item": item}}),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        };
        let started = projected_remote_event(&mk(
            "item/started",
            json!({
                "id": "agy_tool_1_0",
                "type": "toolCall",
                "name": "view_file",
                "tool": "view_file",
                "input": "index.html",
                "status": "running"
            }),
        ))
        .unwrap();
        assert_eq!(
            started["event"]["raw"]["params"]["item"]["type"],
            json!("toolCall")
        );
        assert_eq!(
            started["event"]["raw"]["params"]["item"]["name"],
            json!("view_file")
        );
        assert_eq!(
            started["event"]["raw"]["params"]["item"]["input"],
            json!("index.html")
        );

        let completed = projected_remote_event(&mk(
            "item/completed",
            json!({
                "id": "agy_tool_1_0",
                "type": "toolCall",
                "name": "view_file",
                "tool": "view_file",
                "input": "index.html",
                "output": "<!doctype html>",
                "status": "completed"
            }),
        ))
        .unwrap();
        assert_eq!(
            completed["event"]["raw"]["params"]["item"]["type"],
            json!("toolCall")
        );
        assert_eq!(
            completed["event"]["raw"]["params"]["item"]["output"],
            json!("<!doctype html>")
        );
        assert_eq!(
            completed["event"]["raw"]["params"]["item"]["status"],
            json!("completed")
        );
    }

    fn snapshot_event(hub_id: &str, text: &str) -> Value {
        json!({
            "type": "event",
            "event": {
                "kind": "history/snapshot",
                "hub_session_id": hub_id,
                "raw": {
                    "method": "history/snapshot",
                    "params": {
                        "items": [{"role": "assistant", "kind": "message", "text": text}]
                    }
                }
            }
        })
    }

    #[test]
    fn repeated_history_snapshots_deduplicate_per_session_in_local_events() {
        let (_dir, mut journal) = open();
        let big = "a".repeat(8 * 1024);
        for i in 0..10 {
            journal
                .append_local(&snapshot_event("hub-a", &format!("{i}:{big}")), &[])
                .unwrap();
        }
        journal
            .append_local(&snapshot_event("hub-b", &format!("b:{big}")), &[])
            .unwrap();

        let count: i64 = journal
            .connection
            .query_row("SELECT COUNT(*) FROM local_events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            count, 2,
            "only one latest history/snapshot should be retained per session"
        );
        let tracked: i64 = journal
            .connection
            .query_row(
                "SELECT total_bytes FROM local_event_stats WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let actual: i64 = journal
            .connection
            .query_row(
                "SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) FROM local_events",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tracked, actual);
    }

    #[test]
    fn local_events_byte_cap_trims_oldest_rows_and_triggers_snapshot_required() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("capped.db");
        let mut journal =
            RemoteJournal::open_with_retention_limits(&db, 10_000, 12 * 1024).unwrap();
        let blob = "x".repeat(4 * 1024);
        for i in 0..8 {
            journal
                .append_local(&json!({"type": "event", "seq": i, "blob": blob}), &[])
                .unwrap();
        }
        let actual_bytes: i64 = journal
            .connection
            .query_row(
                "SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) FROM local_events",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            actual_bytes <= 12 * 1024,
            "local_events should obey byte budget, got {actual_bytes}"
        );
        assert!(matches!(
            journal.events_after(1, 32).unwrap(),
            EventsAfter::SnapshotRequired { .. }
        ));

        // Even a single oversized event (> budget) is retained as the newest row.
        let giant = "z".repeat(20 * 1024);
        let latest = journal
            .append_local(&json!({"type": "event", "giant": giant}), &[])
            .unwrap();
        let count: i64 = journal
            .connection
            .query_row("SELECT COUNT(*) FROM local_events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(journal.latest_event_cursor().unwrap(), latest);
    }

    #[test]
    fn startup_compacts_oversized_legacy_local_events_and_reclaims_disk_space() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("legacy_bloated.db");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE remote_commands (cmd_id TEXT PRIMARY KEY, command_json TEXT NOT NULL, receipt_json TEXT);
                 CREATE TABLE remote_sessions (hub_id TEXT PRIMARY KEY, native_id TEXT NOT NULL UNIQUE, binding_json TEXT NOT NULL);
                 CREATE TABLE remote_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL);
                 CREATE TABLE local_events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL);
                 CREATE TABLE remote_watermarks (singleton INTEGER PRIMARY KEY CHECK(singleton=1), sent INTEGER NOT NULL, acked INTEGER NOT NULL);
                 INSERT INTO remote_watermarks VALUES (1,0,0);
                 CREATE TABLE remote_inbound (singleton INTEGER PRIMARY KEY CHECK(singleton=1), received INTEGER NOT NULL);
                 INSERT INTO remote_inbound VALUES (1,0);
                 CREATE TABLE remote_inbound_commands (seq INTEGER PRIMARY KEY, cmd_id TEXT NOT NULL, command_json TEXT NOT NULL);
                 CREATE TABLE remote_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), device_id TEXT NOT NULL, server TEXT NOT NULL);",
            )
            .unwrap();
            let big = "m".repeat(32 * 1024);
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..40 {
                let ev = snapshot_event("hub-legacy", &format!("{i}:{big}"));
                tx.execute(
                    "INSERT INTO local_events(payload_json) VALUES (?1)",
                    [serde_json::to_string(&ev).unwrap()],
                )
                .unwrap();
            }
            tx.commit().unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .unwrap();
        }
        let size_before = std::fs::metadata(&db).unwrap().len();
        assert!(
            size_before > 1_000_000,
            "legacy db should be > 1 MiB before compaction"
        );

        let journal = RemoteJournal::open_with_retention_limits(&db, 10_000, 128 * 1024).unwrap();
        let quick_check: String = journal
            .connection
            .query_row("PRAGMA quick_check;", [], |r| r.get(0))
            .unwrap();
        assert_eq!(quick_check, "ok");
        let count: i64 = journal
            .connection
            .query_row("SELECT COUNT(*) FROM local_events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        drop(journal);

        let size_after = std::fs::metadata(&db).unwrap().len();
        assert!(
            size_after < size_before / 4,
            "compacted db should shrink substantially: before={size_before}, after={size_after}"
        );
    }

    #[test]
    fn outbox_cache_serves_pending_and_handles_prune_and_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("outbox_cache.db");
        let mut journal = RemoteJournal::open(&db).unwrap();

        for i in 1..=10 {
            let seq = journal
                .enqueue_remote(&json!({"type": "tick", "i": i}))
                .unwrap();
            assert_eq!(seq, i);
        }
        assert_eq!(journal.pending(0, 64).unwrap().len(), 10);
        assert_eq!(journal.pending(6, 64).unwrap().len(), 4);
        assert_eq!(journal.pending(10, 64).unwrap().len(), 0);

        journal.mark_sent_through(7).unwrap();
        journal.acknowledge(5).unwrap();
        let remaining = journal.pending(5, 64).unwrap();
        assert_eq!(remaining.len(), 5);
        assert_eq!(remaining[0].0, 6);
        assert_eq!(remaining[4].0, 10);

        for i in 11..=280 {
            journal
                .enqueue_remote(&json!({"type": "tick", "i": i}))
                .unwrap();
        }
        let page1 = journal.pending(5, 512).unwrap();
        assert_eq!(page1.len(), 256);
        assert_eq!(page1.first().unwrap().0, 6);
        assert_eq!(page1.last().unwrap().0, 261);
        let page2 = journal.pending(261, 64).unwrap();
        assert_eq!(page2.len(), 19);
        assert_eq!(page2.first().unwrap().0, 262);
        assert_eq!(page2.last().unwrap().0, 280);
    }

    #[test]
    fn handle_inbound_command_and_poll_commits_atomically_with_single_binding() {
        struct InstantEventTransport(Vec<Value>);
        impl NativeTransport for InstantEventTransport {
            fn request(
                &mut self,
                method: &str,
                _params: Value,
            ) -> std::result::Result<Value, NativeError> {
                assert_eq!(method, "thread/start");
                self.0.push(json!({
                    "method": "turn/started",
                    "params": {"threadId": "native-fast-1", "turn": {"id": "turn-1"}}
                }));
                Ok(json!({"thread": {"id": "native-fast-1", "status": {"type": "idle"}}}))
            }
            fn respond(&mut self, _: Value, _: Value) -> std::result::Result<(), NativeError> {
                unreachable!()
            }
            fn drain(&mut self) -> std::result::Result<Vec<Value>, NativeError> {
                Ok(std::mem::take(&mut self.0))
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let workspace = dunce::canonicalize(dir.path()).unwrap();
        let journal_path = workspace.join("atomic_poll.db");
        let host =
            NativeSessionHost::new(InstantEventTransport(Vec::new()), vec![workspace.clone()])
                .unwrap();
        let journal = RemoteJournal::open(&journal_path).unwrap();
        let mut durable = DurableHost::new(host, journal).unwrap();

        let mut cmd = command("cmd-atomic-1", durable.host.generation());
        if let RemoteAction::Connect {
            mode,
            workspace_path,
            provider_session_id,
            agent_type,
            ..
        } = &mut cmd.command
        {
            *mode = ConnectMode::Create;
            *workspace_path =
                crate::privacy::workspace_id_for_path(&workspace.to_string_lossy()).into();
            *provider_session_id = None;
            *agent_type = Some("codex".into());
        }

        let receipt = durable
            .handle_inbound_command_and_poll(1, cmd, true)
            .unwrap();
        assert_eq!(receipt.status, "accepted");
        assert_eq!(durable.journal.received_command_seq().unwrap(), 1);
        assert_eq!(durable.journal.bindings().unwrap().len(), 1);

        let outbox = durable.journal.pending(0, 64).unwrap();
        assert!(
            outbox.len() >= 2,
            "expected receipt + polled event in outbox, got {}",
            outbox.len()
        );
        assert!(outbox.iter().any(|(_, p)| p["type"] == "receipt"));
        assert!(outbox.iter().any(|(_, p)| p["type"] == "event"));
    }

    #[test]
    fn projected_event_raw_keeps_plan_description_and_background() {
        let plan_evt = crate::remote_host::HostEvent {
            event_id: "e1".into(),
            host_generation: "g1".into(),
            hub_session_id: Some("h1".into()),
            provider_session_id: Some("p1".into()),
            kind: "turn/plan/updated".into(),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
            raw: json!({
                "method": "turn/plan/updated",
                "params": {
                    "plan": [
                        {"step": "Verify tests", "status": "completed"},
                        {"step": "Deploy Web", "status": "in_progress"}
                    ]
                }
            }),
        };
        let proj_plan = projected_event_raw(&plan_evt).expect("plan projected");
        assert_eq!(proj_plan["params"]["plan"][0]["step"], "Verify tests");
        assert_eq!(proj_plan["params"]["plan"][1]["status"], "in_progress");

        let started_evt = crate::remote_host::HostEvent {
            kind: "item/started".into(),
            raw: json!({
                "method": "item/started",
                "params": {
                    "item": {
                        "id": "t1",
                        "type": "commandExecution",
                        "name": "run_command",
                        "description": "Locate agenthub remote.db path",
                        "background": true,
                        "output": "Tool is running as a background task",
                        "status": "running"
                    }
                }
            }),
            ..plan_evt.clone()
        };
        let proj_started = projected_event_raw(&started_evt).expect("started projected");
        assert_eq!(
            proj_started["params"]["item"]["description"],
            "Locate agenthub remote.db path"
        );
        assert_eq!(proj_started["params"]["item"]["background"], true);
        assert_eq!(
            proj_started["params"]["item"]["output"],
            "Tool is running as a background task"
        );
    }

    #[test]
    fn projected_remote_receipt_preserves_question_id_and_interrupt_flags() {
        let q_receipt = CommandReceipt {
            client_cmd_id: "cmd-q-1".into(),
            hub_session_id: "hub-1".into(),
            status: "accepted".into(),
            code: None,
            result: Some(json!({
                "question_id": "q-42",
                "response_sent": true,
                "untrusted_extra": "dropped"
            })),
        };
        let proj_q = super::projection::projected_remote_receipt(&q_receipt);
        assert_eq!(proj_q["result"]["question_id"], "q-42");
        assert_eq!(proj_q["result"]["response_sent"], true);
        assert!(proj_q["result"].get("untrusted_extra").is_none());

        let int_receipt = CommandReceipt {
            client_cmd_id: "cmd-int-1".into(),
            hub_session_id: "hub-1".into(),
            status: "accepted".into(),
            code: None,
            result: Some(json!({
                "ok": true,
                "interrupted": false,
                "already_completed": false,
                "stale_turn": true
            })),
        };
        let proj_int = super::projection::projected_remote_receipt(&int_receipt);
        assert_eq!(proj_int["result"]["ok"], true);
        assert_eq!(proj_int["result"]["interrupted"], false);
        assert_eq!(proj_int["result"]["already_completed"], false);
        assert_eq!(proj_int["result"]["stale_turn"], true);
    }
}
