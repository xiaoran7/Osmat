use super::*;

fn record(t: i64, agent: &'static str, model: &str, input: u64, output: u64) -> LedgerRecord {
    LedgerRecord {
        t,
        asked: 0,
        agent,
        provider: resolve_provider_label(agent, model, &HashMap::new()),
        model: intern(model),
        session: intern("s"),
        cwd: intern(""),
        input,
        output,
        cache_read: 0,
        cache_write: 0,
        duration_ms: None,
        ttft_ms: None,
        error: None,
        cost: calc_cost(model, input, output, 0),
        retried: false,
        recovered: false,
    }
}

#[test]
fn a_failure_and_its_retry_are_paired() {
    let now = chrono::Local::now().timestamp_millis();
    let mut failed = record(now - 20_000, "claude_code", "", 0, 0);
    failed.error = Some(intern("rate_limit"));
    let answered = record(now, "claude_code", "claude-sonnet-5", 10, 20);
    let mut records = vec![answered, failed];
    records.sort_by_key(|r| std::cmp::Reverse(r.t));
    mark_retries(&mut records);
    let d = digest(&records, Period::Today, 10);
    assert_eq!(d.calls, 2);
    assert_eq!(d.retried, 1);
    assert_eq!(d.recovered, 1);
    assert_eq!(d.errors, 0, "a failure a retry answered is not counted");
}

#[test]
fn a_failure_a_day_later_is_its_own() {
    let now = chrono::Local::now().timestamp_millis();
    let mut failed = record(now - 86_400_000, "claude_code", "", 0, 0);
    failed.error = Some(intern("server_error"));
    let mut records = vec![record(now, "claude_code", "claude-opus-5", 10, 20), failed];
    records.sort_by_key(|r| std::cmp::Reverse(r.t));
    mark_retries(&mut records);
    let d = digest(&records, Period::Days(7), 10);
    assert_eq!(d.retried, 0);
    assert_eq!(d.errors, 1);
}

#[test]
fn sessions_carry_their_last_context() {
    let now = chrono::Local::now().timestamp_millis();
    let mut first = record(now - 5_000, "claude_code", "claude-sonnet-5", 1_000, 10);
    first.session = intern("s1");
    let mut last = record(now, "claude_desktop", "claude-opus-5", 4_000, 20);
    last.session = intern("s1");
    last.cache_read = 6_000;
    let d = digest(&[first, last], Period::Today, 10);
    assert_eq!(d.sessions, 1);
    assert_eq!(d.session_rows.len(), 1);
    let row = &d.session_rows[0];
    assert_eq!(row.agent, "claude_desktop");
    assert_eq!(row.model, "claude-opus-5");
    assert_eq!(row.context, 10_000, "the prompt it was last handed");
    assert_eq!(row.calls, 2);
    assert_eq!(d.heat.len(), 1);
}

#[test]
fn digest_ranks_every_dimension() {
    let now = chrono::Local::now().timestamp_millis();
    let records = vec![
        record(now, "claude_code", "claude-sonnet-5", 1_000_000, 100_000),
        record(now, "claude_desktop", "claude-sonnet-5", 500_000, 50_000),
        record(now, "claude_desktop", "claude-opus-5", 100_000, 10_000),
    ];
    let d = digest(&records, Period::Today, 10);
    assert_eq!(d.calls, 3);
    assert_eq!(d.by.model.len(), 2);
    assert_eq!(d.by.model[0].name, "claude-sonnet-5");
    assert_eq!(d.by.model_at.len(), 3);
    assert_eq!(d.by.agent.len(), 2);
    assert_eq!(d.by.agent[0].name, "Coding Assistant");
    assert_eq!(d.recent.len(), 3);
    assert!(d.cost > 0.0);
}

#[test]
fn the_series_reads_left_to_right() {
    // the trend is drawn in the order the daemon hands it over; a
    // HashMap's order would scatter the days across the chart
    let now = chrono::Local::now().timestamp_millis();
    let day = 86_400_000i64;
    let records = vec![
        record(now, "claude_code", "claude-sonnet-5", 10, 5),
        record(now - 2 * day, "claude_code", "claude-sonnet-5", 10, 5),
        record(now - day, "claude_code", "claude-sonnet-5", 10, 5),
    ];
    // a week reads by the day, so three calls on three days are three
    // buckets — and they must arrive in time order
    let d = digest(&records, Period::Days(7), 10);
    assert_eq!(d.series.len(), 3);
    assert!(d.series.windows(2).all(|w| w[0].t < w[1].t));
}

#[test]
fn failed_calls_are_counted_but_not_ranked() {
    let now = chrono::Local::now().timestamp_millis();
    let mut failed = record(now, "claude_code", "", 0, 0);
    failed.error = Some(intern("rate_limit"));
    let d = digest(&[failed], Period::Today, 10);
    assert_eq!(d.calls, 1);
    assert_eq!(d.errors, 1);
    assert!(d.by.model.is_empty());
    assert_eq!(d.recent.len(), 1);
}

#[test]
fn weeks_start_on_monday() {
    // 2026-10-18 is a Sunday; the week it ends runs from the 12th
    let sunday = 1_792_281_600_000i64; // 2026-10-18T00:00:00Z
    let monday = bucket_start(sunday, Bucket::Week);
    assert_eq!(local_day(monday), "2026-10-12");
    assert_ne!(local_day(monday), "2026-10-18");
}

#[test]
fn a_replys_lines_collapse_to_one_call() {
    let dir = tempdir();
    let file = dir.join("s1.jsonl");
    let line = |uuid: &str, out: u64, req: &str| {
        format!(
            r#"{{"type":"assistant","uuid":"{uuid}","timestamp":"2026-10-01T10:00:00.000Z","sessionId":"s1","requestId":"{req}","cwd":"D:/p","entrypoint":"sdk-cli","message":{{"id":"msg_1","model":"claude-sonnet-5","usage":{{"input_tokens":10,"output_tokens":{out},"cache_read_input_tokens":5}}}}}}"#
        )
    };
    fs::write(
        &file,
        format!(
            "{}\n{}\n{}\n",
            line("a", 1, "req_1"),
            line("b", 7, "req_1"),
            r#"{"type":"user","timestamp":"2026-10-01T10:00:01.000Z"}"#
        ),
    )
    .unwrap();
    let calls = read_transcript(&file).unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].output, 7, "the last line carries the final usage");
    assert_eq!(calls[0].agent, "claude_code");
    assert!(calls[0].cost > 0.0);
    fs::remove_dir_all(dir).ok();
}

#[test]
fn a_transcript_tells_only_the_whole_turn() {
    // A message's first line is its first content block, not its first
    // token: the blocks land together. The line span of a burst like the
    // 17k-token / 77 ms one seen in the store is no writing window at all,
    // and the turn under a second is refused by the duration floor before
    // any speed is computed.
    let mut burst = record(1_000_000, "claude_code", "claude-sonnet-5", 0, 17_145);
    burst.asked = 1_000_000 - 77;
    assert_eq!(
        burst.floor_ms(),
        None,
        "a turn under a second is mostly wait"
    );
    assert!(
        burst.output >= FLOOR_MIN_OUTPUT,
        "the burst is refused for its duration, not for its token count"
    );

    // The whole turn is what the file can time, and it is a floor.
    let mut turn = record(1_000_000, "claude_code", "claude-sonnet-5", 0, 5_000);
    turn.asked = 1_000_000 - 20_000;
    assert_eq!(turn.floor_ms(), Some(20_000), "5,000 tokens in 20 s");

    // A turn long enough to be timed, still faster than any real stream:
    // the same 17k reply over 1.5 s reads 11,430 tok/s, and only the
    // speed cap rejects it.
    let mut too_fast = record(1_000_000, "claude_code", "claude-sonnet-5", 0, 17_145);
    too_fast.asked = 1_000_000 - 1_500; // 11,430 tok/s
    assert_eq!(
        too_fast.floor_ms(),
        None,
        "past the duration floor, refused by the 10,000 tok/s cap"
    );

    // Just under the cap at the same length is told.
    let mut fast = record(1_000_000, "claude_code", "claude-sonnet-5", 0, 14_000);
    fast.asked = 1_000_000 - 1_500; // 9,333 tok/s
    assert_eq!(
        fast.floor_ms(),
        Some(1_500),
        "the cap is a ceiling, not a target"
    );
}

#[test]
fn a_whole_turn_is_a_floor_only_for_a_long_reply() {
    let mut long = record(20_000, "claude_code", "claude-sonnet-5", 0, 1_500);
    long.asked = 15_000; // asked 5 s before its last line
    assert_eq!(long.floor_ms(), Some(5_000));

    let mut short = record(20_000, "claude_code", "claude-sonnet-5", 0, 999);
    short.asked = 15_000;
    assert_eq!(short.floor_ms(), None, "a short reply is mostly wait");

    let unasked = record(20_000, "claude_code", "claude-sonnet-5", 0, 2_000);
    assert_eq!(unasked.floor_ms(), None, "no ask, no whole turn");
}

#[test]
fn floors_are_summed_not_averaged() {
    // A fast short reply and a slow long one: the group's floor is its
    // tokens over its time, not the mean of two rates.
    let now = chrono::Local::now().timestamp_millis();
    let mut fast = record(now, "claude_code", "claude-sonnet-5", 0, 2_000);
    fast.asked = now - 2_000; // 1,000 tok/s over the turn
    let mut slow = record(now, "claude_code", "claude-sonnet-5", 0, 2_000);
    slow.asked = now - 20_000; // 100 tok/s over the turn
    let d = digest(&[fast, slow], Period::Today, 10);
    assert_eq!(d.timing.floor_n, 2);
    assert!(
        (d.timing.floor() - 181.8).abs() < 0.5,
        "4,000 tokens in 22 s"
    );
}

#[test]
fn a_replys_ask_is_the_prompt_before_it() {
    let dir = tempdir();
    let file = dir.join("s3.jsonl");
    fs::write(
            &file,
            [
                r#"{"type":"user","timestamp":"2026-10-01T10:00:00.000Z"}"#,
                r#"{"type":"assistant","timestamp":"2026-10-01T10:00:02.000Z","sessionId":"s3","entrypoint":"sdk-cli","message":{"id":"m1","model":"claude-sonnet-5","usage":{"input_tokens":1,"output_tokens":2000}}}"#,
                r#"{"type":"user","timestamp":"2026-10-01T10:00:05.000Z"}"#,
                r#"{"type":"assistant","timestamp":"2026-10-01T10:00:08.000Z","sessionId":"s3","entrypoint":"sdk-cli","message":{"id":"m2","model":"claude-sonnet-5","usage":{"input_tokens":1,"output_tokens":3000}}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
    let calls = read_transcript(&file).unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].asked, 1_790_848_800_000, "asked by the prompt");
    assert_eq!(
        calls[0].floor_ms(),
        Some(2_000),
        "two seconds from ask to last line"
    );
    assert_eq!(
        calls[1].asked, 1_790_848_805_000,
        "asked by the next prompt"
    );
    fs::remove_dir_all(dir).ok();
}

#[test]
fn subagent_transcripts_are_read() {
    let dir = tempdir();
    let project = dir.join("projects").join("-p");
    let session = project.join("s1");
    let subs = session.join("subagents");
    let run = subs.join("workflows").join("wf_1");
    fs::create_dir_all(&run).unwrap();
    let line = |session: &str, agent: &str, out: u64| {
        format!(
            r#"{{"type":"assistant","timestamp":"2026-10-01T10:00:00.000Z","sessionId":"{session}","isSidechain":true,"agentId":"{agent}","entrypoint":"sdk-cli","message":{{"id":"msg_{agent}","model":"claude-haiku-5","usage":{{"input_tokens":10,"output_tokens":{out}}}}}}}"#
        )
    };
    fs::write(project.join("s1.jsonl"), "").unwrap();
    fs::write(subs.join("agent-a1.jsonl"), line("s1", "a1", 7)).unwrap();
    fs::write(subs.join("agent-a1.meta.json"), "{}").unwrap();
    fs::write(run.join("agent-a2.jsonl"), line("s1", "a2", 9)).unwrap();
    fs::write(run.join("journal.jsonl"), "").unwrap();

    let files: Vec<PathBuf> = transcript_files_from_roots(&[(dir.clone(), "claude_code")])
        .into_iter()
        .map(|(p, _, _, _)| p)
        .collect();
    assert_eq!(files.len(), 3, "the session and two of its subagents");
    assert!(
        files
            .iter()
            .all(|p| p.file_name().and_then(|n| n.to_str()) != Some("journal.jsonl")),
        "a workflow's journal is not a transcript"
    );
    let calls: Vec<LedgerRecord> = files
        .iter()
        .flat_map(|p| read_transcript(p).unwrap())
        .collect();
    assert_eq!(calls.len(), 2);
    assert!(calls.iter().all(|c| c.session.as_ref() == "s1"));
    fs::remove_dir_all(dir).ok();
}

#[test]
fn desktop_entrypoints_are_their_own_agent() {
    let dir = tempdir();
    let file = dir.join("s2.jsonl");
    let line = |ep: &str, id: &str| {
        format!(
            r#"{{"type":"assistant","timestamp":"2026-10-01T10:00:00.000Z","sessionId":"s2","entrypoint":"{ep}","message":{{"id":"{id}","model":"claude-opus-5","usage":{{"input_tokens":1,"output_tokens":2}}}}}}"#
        )
    };
    fs::write(
        &file,
        format!(
            "{}\n{}\n{}\n",
            line("claude-desktop", "m1"),
            line("claude-desktop-3p", "m2"),
            line("sdk-cli", "m3")
        ),
    )
    .unwrap();
    let calls = read_transcript(&file).unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].agent, "claude_desktop");
    assert_eq!(calls[1].agent, "claude_code");
    assert_eq!(calls[2].agent, "claude_code");
    fs::remove_dir_all(dir).ok();
}

#[test]
fn periods_start_at_the_local_day() {
    // 2026-10-19T12:00:00Z, whatever the machine's zone is
    let now = 1_792_411_200_000i64;
    let today = Period::Today.since_ms(now);
    assert!(today <= now);
    assert!(now - today <= 86_400_000);
    let week = Period::Days(7).since_ms(now);
    assert!(today - week <= 7 * 86_400_000);
    assert_eq!(Period::parse(Some("30d")), Period::Days(30));
    assert_eq!(Period::parse(Some("nonsense")), Period::All);
}

fn tempdir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "agenthub-ledger-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

pub(crate) static TEST_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Codex rollouts (both plain `.jsonl` and compressed `.jsonl.zst`) record
/// each turn's call under the model active for that turn, subtracting
/// `cached_input_tokens` from `input_tokens` so cached tokens are not
/// billed or counted twice.
#[test]
fn a_codex_rollout_is_its_last_total() {
    let _lock = TEST_MUTEX.lock().unwrap();
    let home = tempdir();
    let sessions = home.join(".codex").join("sessions").join("2026").join("10");
    fs::create_dir_all(&sessions).unwrap();
    let lines = [
        r#"{"timestamp":"2026-10-01T10:00:00.000Z","type":"session_meta","payload":{"id":"01a15424"}}"#,
        r#"{"timestamp":"2026-10-01T10:00:01.000Z","type":"turn_context","payload":{"model":"gemini-4-argon-high"}}"#,
        r#"{"timestamp":"2026-10-01T10:00:05.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":400,"cached_input_tokens":300,"output_tokens":10,"total_tokens":410}}}}"#,
        r#"{"timestamp":"2026-10-01T10:00:08.000Z","type":"turn_context","payload":{"model":"gpt-5.6-sol"}}"#,
        r#"{"timestamp":"2026-10-01T10:00:09.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":900,"cached_input_tokens":700,"output_tokens":30,"total_tokens":930}}}}"#,
    ];
    // Write as an active uncompressed `.jsonl` rollout
    let file = sessions.join("rollout-2026-10-01T10-00-00-01a15424.jsonl");
    fs::write(&file, lines.join("\n")).unwrap();

    // a rollout that spent nothing is not a call the page can show
    let idle = sessions.join("rollout-2026-10-02T10-00-00-01a99999.jsonl.zst");
    let idle_lines = [
        r#"{"timestamp":"2026-10-02T10:00:00.000Z","type":"session_meta","payload":{"id":"01a99999"}}"#,
        r#"{"timestamp":"2026-10-02T10:00:01.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":0,"cached_input_tokens":0,"output_tokens":0}}}}"#,
    ];
    fs::write(
        &idle,
        zstd::encode_all(idle_lines.join("\n").as_bytes(), 3).unwrap(),
    )
    .unwrap();

    let (calls, _) = codex_calls(&home, &HashMap::new());
    assert_eq!(calls.len(), 2, "two turns on two models in one session");
    let total_tokens: u64 = calls.iter().map(LedgerRecord::total_tokens).sum();
    assert_eq!(total_tokens, 930, "the cumulative total across both turns");

    let first = calls
        .iter()
        .find(|c| &*c.model == "gemini-4-argon-high")
        .expect("first turn on gemini-4-argon-high must be preserved");
    assert_eq!(&*first.session, "01a15424");
    assert_eq!(first.input, 100);
    assert_eq!(first.cache_read, 300);
    assert_eq!(first.output, 10);
    assert_eq!(first.total_tokens(), 410);

    let second = calls
        .iter()
        .find(|c| &*c.model == "gpt-5.6-sol")
        .expect("second turn on gpt-5.6-sol");
    assert_eq!(second.input, 100);
    assert_eq!(second.cache_read, 400);
    assert_eq!(second.output, 20);
    assert_eq!(second.total_tokens(), 520);
    assert_eq!(second.t, 1_790_848_809_000, "the last event's moment");
    fs::remove_dir_all(&home).ok();
}

/// A rollout is cached by its live file mark so unchanged archives are not
/// re-parsed, and re-read immediately when new lines are appended.
#[test]
fn a_codex_rollout_is_read_once_and_reread_when_it_grows() {
    let _lock = TEST_MUTEX.lock().unwrap();
    let home = tempdir();
    let sessions = home.join(".codex").join("sessions").join("2026").join("10");
    fs::create_dir_all(&sessions).unwrap();
    let file = sessions.join("rollout-2026-10-01T10-00-00-01a15424.jsonl.zst");
    let meta = r#"{"timestamp":"2026-10-01T10:00:00.000Z","type":"session_meta","payload":{"id":"01a15424","base_instructions":{"provenance":{"model":"gpt-5.6-sol"}}}}"#;
    let count = |input: u64, at: &str| {
        format!(
            r#"{{"timestamp":"{at}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input},"cached_input_tokens":0,"output_tokens":10}}}}}}}}"#
        )
    };
    let write = |body: &str| {
        fs::write(&file, zstd::encode_all(body.as_bytes(), 3).unwrap()).unwrap();
    };

    write(&[meta, &count(400, "2026-10-01T10:00:05.000Z")].join("\n"));
    let first_sum: u64 = codex_calls(&home, &HashMap::new())
        .0
        .iter()
        .map(LedgerRecord::total_tokens)
        .sum();
    assert_eq!(first_sum, 410);
    let kept_sum: u64 = ledger_cache()
        .read()
        .unwrap()
        .codex
        .get(&file)
        .map(|(_, history)| history.calls.iter().map(LedgerRecord::total_tokens).sum())
        .expect("the walk kept the rollout it read");
    assert_eq!(kept_sum, 410);

    // a session that wrote more is read again rather than answered from
    // the copy of its earlier state
    write(
        &[
            meta,
            &count(400, "2026-10-01T10:00:05.000Z"),
            &count(900, "2026-10-01T10:00:09.000Z"),
        ]
        .join("\n"),
    );
    let grown_sum: u64 = codex_calls(&home, &HashMap::new())
        .0
        .iter()
        .map(LedgerRecord::total_tokens)
        .sum();
    assert_eq!(grown_sum, 910);
    fs::remove_dir_all(&home).ok();
}

#[test]
fn a_growing_codex_rollout_preserves_call_identity_and_reloads_after_rewrite() {
    use std::io::Write as _;

    let _lock = TEST_MUTEX.lock().unwrap();
    let home = tempdir();
    let sessions = home.join(".codex").join("sessions");
    fs::create_dir_all(&sessions).unwrap();
    let file = sessions.join("rollout-2026-12-01T10-00-00-session.jsonl");
    let header = r#"{"timestamp":"2026-12-01T10:00:00Z","type":"session_meta","payload":{"id":"session","model":"gpt-5.6-sol"}}"#;
    let usage = |id: &str, input: u64, second: u8| {
        format!(
            r#"{{"timestamp":"2026-12-01T10:00:{second:02}Z","type":"token_usage_record","payload":{{"response_id":"{id}","usage":{{"input_tokens":{input},"output_tokens":10}}}}}}"#
        )
    };
    let append = |text: &str| {
        fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(text.as_bytes())
            .unwrap()
    };
    let call_totals = || {
        codex_calls(&home, &HashMap::new())
            .0
            .iter()
            .map(LedgerRecord::total_tokens)
            .collect::<Vec<_>>()
    };

    fs::write(&file, format!("{header}\n{}\n", usage("first", 400, 1))).unwrap();
    assert_eq!(call_totals(), vec![410]);
    append(&format!(
        "{}\n{}\n",
        usage("first", 400, 2),
        usage("second", 500, 3)
    ));
    assert_eq!(call_totals(), vec![510, 410]);

    let third = usage("third", 600, 4);
    let split = third.len() - 5;
    append(&third[..split]);
    assert_eq!(call_totals(), vec![510, 410]);
    append(&third[split..]);
    append("\n");
    assert_eq!(call_totals(), vec![610, 510, 410]);

    fs::write(
        &file,
        format!(
            "{header}\n{}\n{}\n",
            " ".repeat(2_048),
            usage("replacement", 150, 5)
        ),
    )
    .unwrap();
    assert_eq!(call_totals(), vec![160]);
    fs::remove_dir_all(&home).ok();
}

#[test]
fn incremental_transcript_tail_reads_only_appended_bytes() {
    use std::io::Write as _;
    let dir = tempdir();
    let file = dir.join("tail.jsonl");
    let first = concat!(
        r#"{"type":"user","timestamp":"2026-10-01T10:00:00.000Z"}"#,
        "\n",
        r#"{"type":"assistant","timestamp":"2026-10-01T10:00:02.000Z","sessionId":"s_tail","entrypoint":"sdk-cli","message":{"id":"m1","model":"claude-sonnet-5","usage":{"input_tokens":100,"output_tokens":50}}}"#,
        "\n"
    );
    fs::write(&file, first).unwrap();

    let mut state = TranscriptState::default();
    read_transcript_incremental(&file, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 1);
    assert_eq!(state.offset, first.len() as u64);
    assert_eq!(&*state.calls[0].provider, "Anthropic");
    assert_eq!(state.calls[0].duration_ms, Some(2_000));

    // Append a completed line plus an unterminated partial line in flight.
    let second_complete = concat!(
        r#"{"type":"user","timestamp":"2026-10-01T10:00:10.000Z"}"#,
        "\n",
        r#"{"type":"assistant","timestamp":"2026-10-01T10:00:13.500Z","sessionId":"s_tail","entrypoint":"sdk-cli","message":{"id":"m2","model":"claude-opus-5","usage":{"input_tokens":200,"output_tokens":80}}}"#,
        "\n"
    );
    let partial_head = r#"{"type":"assistant","timestamp":"2026-10-01T10:00:20.000Z","sessionId":"s_tail","entrypoint":"sdk-cli","message":{"id":"m3","#;
    {
        let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
        f.write_all(second_complete.as_bytes()).unwrap();
        f.write_all(partial_head.as_bytes()).unwrap();
    }

    read_transcript_incremental(&file, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 2);
    assert_eq!(
        state.offset,
        (first.len() + second_complete.len()) as u64,
        "offset pauses right before the incomplete trailing JSON line"
    );
    assert_eq!(state.calls[1].duration_ms, Some(3_500));

    // Finish writing the partial line; next incremental read picks up m3 cleanly.
    let partial_tail =
        r#""model":"claude-haiku-5","usage":{"input_tokens":300,"output_tokens":90}}}"#;
    {
        let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
        f.write_all(partial_tail.as_bytes()).unwrap();
        f.write_all(b"\n").unwrap();
    }
    read_transcript_incremental(&file, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 3);
    assert_eq!(state.calls[2].output, 90);
    fs::remove_dir_all(&dir).ok();
}
#[test]
fn antigravity_calls_attribute_to_antigravity_and_resolve_bom_model() {
    let dir = tempdir();
    let logs = dir
        .join(".gemini")
        .join("antigravity")
        .join("brain")
        .join("agy-session-1")
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&logs).unwrap();
    fs::write(
        dir.join(".gemini")
            .join("antigravity")
            .join("settings.json"),
        "\u{feff}{\"model\":\"gemini-3-pro\"}",
    )
    .unwrap();
    let transcript = logs.join("transcript_full.jsonl");
    fs::write(
        &transcript,
        concat!(
            r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-11-15T10:00:00Z","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":500,"tool_calls":[{"name":"run_command","args":{"Cwd":"/Users/dev/project"}}]}"#,
            "\n"
        ),
    )
    .unwrap();

    let records = collector_extra::read_antigravity_calls(&transcript, &dir, &HashMap::new());
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].agent, "antigravity");
    assert_eq!(agent_label(records[0].agent), "Antigravity");
    assert_eq!(&*records[0].provider, "Google");
    assert_eq!(&*records[0].model, "gemini-3-pro");
    assert_eq!(&*records[0].cwd, "/Users/dev/project");
    assert_eq!(records[0].input, 1000);
    assert_eq!(records[0].cache_read, 2000);
    assert_eq!(records[0].output, 500);
    assert!(records[0].cost > 0.0);
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn prune_interner_reclaims_unreferenced_strings_and_preserves_live_ones() {
    let live_key = format!("__interner_live_{}", std::process::id());
    let dead_key = format!("__interner_dead_{}", std::process::id());

    let live_arc = intern(&live_key);
    let dead_weak = {
        let tmp = intern(&dead_key);
        Arc::downgrade(&tmp)
    };
    let _ = prune_interner();

    let live_after = intern(&live_key);
    assert!(
        Arc::ptr_eq(&live_arc, &live_after),
        "live interned strings must retain the shared Arc instance"
    );
    assert!(
        dead_weak.upgrade().is_none(),
        "dropped interned strings with strong_count == 1 must be reclaimed"
    );
}

#[test]
fn usage_index_db_spills_queries_and_incrementally_vacuums() {
    let _lock = TEST_MUTEX.lock().unwrap();
    let dir = tempdir();
    let db_path = dir.join("usage_index.db");
    let _guard = set_test_index_db(Some(db_path.clone()));

    let mut db = UsageIndexDb::open(&db_path).unwrap();
    assert_eq!(
        db.auto_vacuum_mode().unwrap(),
        2,
        "usage_index.db must enable PRAGMA auto_vacuum = INCREMENTAL"
    );

    let old_file = dir.join("old-session.jsonl");
    let hot_file = dir.join("hot-session.jsonl");
    let old_t = 1_700_000_000_000i64;
    let mut old_rec = record(old_t, "claude_code", "claude-sonnet-5", 120, 40);
    old_rec.session = intern("sess_cold_1");
    let big_recs: Vec<LedgerRecord> = (0..120)
        .map(|i| {
            let mut r = old_rec.clone();
            r.t = old_t + i * 1_000;
            r.session = intern(&format!("sess_cold_{i}"));
            r
        })
        .collect();

    db.upsert_files(&[ColdSpillItem {
        path: old_file.clone(),
        source: "claude",
        file_len: 4096,
        modified_ms: old_t,
        records: big_recs,
    }])
    .unwrap();
    assert_eq!(db.row_count().unwrap(), 120);
    assert_eq!(db.indexed_file_count().unwrap(), 1);

    let manifest = db.load_manifest().unwrap();
    assert_eq!(
        manifest.get(&old_file).unwrap().max_t,
        Some(old_t + 119_000)
    );

    let mut exclude = HashSet::new();
    exclude.insert(hot_file);
    let loaded = db.query_records_since(i64::MIN, &exclude).unwrap();
    assert_eq!(loaded.len(), 120);

    // Exclude overlapping hot path to guarantee zero double-counting.
    exclude.insert(old_file.clone());
    assert!(
        db.query_records_since(i64::MIN, &exclude)
            .unwrap()
            .is_empty()
    );

    db.remove_paths(&[old_file]).unwrap();
    assert_eq!(db.row_count().unwrap(), 0);
    db.reclaim_space(128).unwrap();
    assert_eq!(db.freelist_count().unwrap(), 0);
    fs::remove_dir_all(&dir).ok();
}
#[test]
fn active_claude_session_over_40_turns_stays_incremental_without_pruned_flag() {
    let dir = tempdir();
    let path = dir.join("active-45.jsonl");
    let now_rfc3339 = chrono::Utc::now().to_rfc3339();
    let mut content = String::new();
    for i in 0..45 {
        content.push_str(&format!(
            r#"{{"type":"assistant","timestamp":"{now_rfc3339}","sessionId":"sess-45","requestId":"req-{i}","message":{{"id":"msg-{i}","model":"claude-sonnet-4-6","usage":{{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
        ));
        content.push('\n');
    }
    fs::write(&path, &content).unwrap();

    let mut state = TranscriptState {
        modified_ms: chrono::Utc::now().timestamp_millis(),
        default_agent: "claude_code",
        ..TranscriptState::default()
    };
    read_transcript_incremental(&path, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 45);
    assert!(state.index.len() <= 32, "sliding window should bound index");
    assert!(
        !state.index_pruned,
        "active >32 turn session must not set index_pruned"
    );

    // Append turn 46 + streaming update for turn 46: must remain incremental and deduplicated.
    use std::io::Write;
    let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
    writeln!(
        f,
        r#"{{"type":"assistant","timestamp":"{now_rfc3339}","sessionId":"sess-45","requestId":"req-45","message":{{"id":"msg-45","model":"claude-sonnet-4-6","usage":{{"input_tokens":100,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
    )
    .unwrap();
    writeln!(
        f,
        r#"{{"type":"assistant","timestamp":"{now_rfc3339}","sessionId":"sess-45","requestId":"req-45","message":{{"id":"msg-45","model":"claude-sonnet-4-6","usage":{{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
    )
    .unwrap();
    drop(f);

    read_transcript_incremental(&path, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 46);
    assert_eq!(state.calls.last().unwrap().output, 50);
    assert!(!state.index_pruned);
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn today_digest_preserves_53_week_heatmap_activity() {
    let now = chrono::Local::now().timestamp_millis();
    let forty_days_ago = now - 40 * 86_400_000;
    let old_rec = record(forty_days_ago, "claude_code", "claude-sonnet-5", 2_000, 200);
    let today_rec = record(now, "claude_code", "claude-opus-5", 1_000, 100);

    let d = digest(&[today_rec, old_rec], Period::Today, 10);
    assert_eq!(d.calls, 1, "Today totals must count only Today calls");
    assert_eq!(
        d.heat.len(),
        2,
        "Today digest must still carry prior-month activity in 53-week heatmap"
    );
    let old_day = local_day(forty_days_ago);
    assert!(d.heat.iter().any(|p| p.date == old_day && p.calls == 1));
}

#[test]
fn truncated_trailing_claude_line_tracks_seen_len_until_completed() {
    let dir = tempdir();
    let path = dir.join("partial.jsonl");
    let ts = chrono::Utc::now().to_rfc3339();
    let complete = format!(
        r#"{{"type":"assistant","timestamp":"{ts}","sessionId":"s-part","requestId":"r1","message":{{"id":"m1","model":"claude-sonnet-4-6","usage":{{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
    );
    let partial = format!(
        r#"{{"type":"assistant","timestamp":"{ts}","sessionId":"s-part","requestId":"r2","message":{{"id":"m2","model":"claude-sonnet-4-6","usage":{{"input_tokens":20"#
    );
    fs::write(&path, format!("{complete}\n{partial}")).unwrap();
    let len_with_partial = fs::metadata(&path).unwrap().len();

    let mut state = TranscriptState {
        modified_ms: chrono::Utc::now().timestamp_millis(),
        default_agent: "claude_code",
        ..TranscriptState::default()
    };
    read_transcript_incremental(&path, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 1);
    assert!(state.offset < len_with_partial);
    assert_eq!(state.seen_len, len_with_partial);

    // Finish the truncated trailing line and re-read incrementally.
    use std::io::Write;
    let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
    writeln!(
        f,
        r#","output_tokens":9,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
    )
    .unwrap();
    drop(f);
    let final_len = fs::metadata(&path).unwrap().len();
    read_transcript_incremental(&path, &mut state, &HashMap::new()).unwrap();
    assert_eq!(state.calls.len(), 2);
    assert_eq!(state.offset, final_len);
    assert_eq!(state.seen_len, final_len);
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn dirty_db_removals_prevent_cold_resurrection_and_retry_on_walk() {
    let _lock = TEST_MUTEX.lock().unwrap();
    forget_transcripts();

    let dir = tempdir();
    let db_path = dir.join("usage_index.db");
    let _guard = set_test_index_db(Some(db_path.clone()));

    let kept_file = dir.join("kept-cold.jsonl");
    let deleted_file = dir.join("deleted-cold.jsonl");
    let old_t = 1_700_000_000_000i64;
    let mut kept_rec = record(old_t, "claude_code", "claude-sonnet-5", 100, 20);
    kept_rec.session = intern("kept_sess");
    let mut deleted_rec = record(old_t + 1_000, "claude_code", "claude-sonnet-5", 200, 40);
    deleted_rec.session = intern("deleted_sess");

    let mut db = UsageIndexDb::open(&db_path).unwrap();
    db.upsert_files(&[
        ColdSpillItem {
            path: kept_file.clone(),
            source: "claude",
            file_len: 100,
            modified_ms: old_t,
            records: vec![kept_rec],
        },
        ColdSpillItem {
            path: deleted_file.clone(),
            source: "claude",
            file_len: 100,
            modified_ms: old_t,
            records: vec![deleted_rec],
        },
    ])
    .unwrap();
    assert_eq!(db.row_count().unwrap(), 2);
    drop(db);

    {
        let mut cache = ledger_cache().write().unwrap();
        cache.cold_loaded = true;
        cache.walked_at = Some(Instant::now() - Duration::from_secs(10));
        cache.cold_manifest.insert(
            kept_file.clone(),
            IndexedFileMeta {
                source: "claude".to_owned(),
                file_len: 100,
                modified_ms: old_t,
                min_t: Some(old_t),
                max_t: Some(old_t),
            },
        );
        cache.recompute_cold_max_t();
        cache.dirty_db_removals.insert(deleted_file.clone());
    }

    // Cold query must exclude pending `dirty_db_removals` so deleted rows never resurrect.
    let (recs, cold_ok) = cache::collect_windowed_records(i64::MIN);
    assert!(cold_ok);
    assert!(recs.iter().any(|r| r.session.as_ref() == "kept_sess"));
    assert!(
        !recs.iter().any(|r| r.session.as_ref() == "deleted_sess"),
        "pending dirty_db_removals must never resurrect from SQLite"
    );

    // Compact/spill must retry and clear `dirty_db_removals` from SQLite.
    compact_and_spill_cold();
    assert!(ledger_cache().read().unwrap().dirty_db_removals.is_empty());
    let db = UsageIndexDb::open_read_only(&db_path).unwrap();
    let remaining = db.query_records_since(i64::MIN, &HashSet::new()).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].session.as_ref(), "kept_sess");

    forget_transcripts();
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn codex_compacted_drift_does_not_double_count_token_usage_record_and_token_count() {
    let _lock = TEST_MUTEX.lock().unwrap();
    forget_transcripts();
    let home = tempdir();
    let sessions = home
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("11")
        .join("30");
    fs::create_dir_all(&sessions).unwrap();
    let file = sessions.join("rollout-2026-11-30T05-10-00-01a22787-drift.jsonl");
    // Mirrors real post-compaction Codex rollout where thread_token_usage (19,619,189)
    // drifts ahead of event_msg.token_count.total_token_usage (19,388,560) by 230,629,
    // while last_token_usage repeats the exact same call 1.3s later.
    let lines = [
        r#"{"timestamp":"2026-11-30T05:10:00.000Z","type":"session_meta","payload":{"id":"01a22787-drift","cwd":"/repo"}}"#,
        r#"{"timestamp":"2026-11-30T05:10:01.000Z","type":"turn_context","payload":{"model":"cloud/workbuddy/deepseek-v4.1-flash"}}"#,
        r#"{"timestamp":"2026-11-30T05:10:51.837Z","type":"token_usage_record","payload":{"response_id":"resp-1","usage":{"input_tokens":92825,"cached_input_tokens":92544,"cache_write_input_tokens":0,"output_tokens":225},"thread_token_usage":{"input_tokens":19619189,"cached_input_tokens":18760064,"output_tokens":58579}}}"#,
        r#"{"timestamp":"2026-11-30T05:10:53.205Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":19388560,"cached_input_tokens":18760064,"output_tokens":55348},"last_token_usage":{"input_tokens":92825,"cached_input_tokens":92544,"cache_write_input_tokens":0,"output_tokens":225}}}}"#,
        r#"{"timestamp":"2026-11-30T05:11:06.428Z","type":"token_usage_record","payload":{"response_id":"resp-2","usage":{"input_tokens":95673,"cached_input_tokens":92928,"cache_write_input_tokens":0,"output_tokens":247},"thread_token_usage":{"input_tokens":19714862,"cached_input_tokens":18852992,"output_tokens":58826}}}"#,
        r#"{"timestamp":"2026-11-30T05:11:07.642Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":19484233,"cached_input_tokens":18852992,"output_tokens":55595},"last_token_usage":{"input_tokens":95673,"cached_input_tokens":92928,"cache_write_input_tokens":0,"output_tokens":247}}}}"#,
    ];
    fs::write(&file, lines.join("\n")).unwrap();

    let (calls, _) = codex_calls(&home, &HashMap::new());
    assert_eq!(
        calls.len(),
        2,
        "paired token_count mirrors must never double-count"
    );
    // `codex_calls` returns newest-first.
    assert_eq!(calls[0].model.as_ref(), "workbuddy/deepseek-v4.1-flash");
    assert_eq!(calls[0].input, 2_745);
    assert_eq!(calls[0].cache_read, 92_928);
    assert_eq!(calls[0].output, 247);
    assert_eq!(calls[1].input, 281);
    assert_eq!(calls[1].cache_read, 92_544);
    assert_eq!(calls[1].output, 225);

    // Session-list rollout summary must also count exactly 2 turns, not 4.
    let sum = crate::collectors::codex_rollout::read_codex_rollout_summary_cached(&file)
        .expect("rollout summary");
    assert_eq!(sum.request_count, 2);
    assert_eq!(sum.input_tokens, 281 + 2_745);
    assert_eq!(sum.completion_tokens, 225 + 247);
    assert_eq!(sum.cache_read_tokens, 92_544 + 92_928);

    forget_transcripts();
    fs::remove_dir_all(&home).ok();
}

#[test]
fn rates_align_with_magpie_catalog_and_tiers() {
    assert_eq!(rates("gemini-4-neon-xhigh"), (3.0, 15.0, 0.15));
    assert_eq!(rates("gemini-4-argon"), (2.0, 10.0, 0.1));
    assert_eq!(rates("gemini-4-hydrogen-xhigh"), (1.5, 7.5, 0.075));
    assert_eq!(rates("gemini-2.5-flash"), (0.25, 1.5, 0.025));
    assert_eq!(rates("gpt-4o-mini"), (0.15, 0.6, 0.075));
    assert_eq!(
        rates("cloud/workbuddy/deepseek-v4.1-flash"),
        (0.15, 0.6, 0.003)
    );
    assert_eq!(rates("deepseek-v4-pro"), (0.66, 1.98, 0.022));
    assert_eq!(rates("gpt-6.2-astra"), (8.0, 40.0, 0.4));
    assert_eq!(rates("group/codex-astra-fast"), (8.0, 40.0, 0.4));
    assert_eq!(rates("gpt-6-astra"), (10.0, 50.0, 1.0));
    assert_eq!(rates("gpt-6.2-sol"), (2.0, 10.0, 0.1));
    assert_eq!(rates("group/codex-business-fast"), (2.0, 10.0, 0.1));
    assert_eq!(rates("codearts/kimi-k3.1-pro"), (2.0, 10.0, 0.2));
    assert_eq!(rates("claude-opus-4-6"), (5.0, 25.0, 0.5));
    assert_eq!(rates("claude-opus-5-5"), (4.0, 20.0, 0.2));

    // Verify >272k context tier doubles input/cache and 1.5x output for gpt-6.2-astra.
    let base_cost = calc_cost_split("gpt-6.2-astra", 100_000, 10_000, 100_000, 0);
    assert!((base_cost - (0.8 + 0.4 + 0.04)).abs() < 1e-9);
    let tiered_cost = calc_cost_split("gpt-6.2-astra", 100_000, 10_000, 200_000, 0);
    assert!((tiered_cost - (1.6 + 0.6 + 0.16)).abs() < 1e-9);

    // Verify cache_write bills at cache_write rate (1.25x for Claude) rather than raw input rate.
    let cw_cost = calc_cost_split("claude-sonnet-4-6", 0, 0, 0, 1_000_000);
    assert!((cw_cost - 3.75).abs() < 1e-9);

    // Models with cache_write == 0 in Magpie must NOT fallback to billing cache_write at input rate.
    assert_eq!(calc_cost_split("deepseek-v4-pro", 0, 0, 0, 1_000_000), 0.0);

    // Provider/proxy prefixes like "neon-proxy/" must never hijack the underlying model family.
    assert_eq!(rates("neon-proxy/gpt-6.2-astra"), (8.0, 40.0, 0.4));
    assert_eq!(rates("terra-relay/claude-opus-4-6"), (5.0, 25.0, 0.5));
}
#[test]
fn cold_rollup_matches_raw_digest_across_all_periods_and_retries() {
    let _lock = TEST_MUTEX.lock().unwrap();
    let dir = tempdir();
    let db_path = dir.join("usage_rollup_equiv.db");
    let mut db = UsageIndexDb::open(&db_path).unwrap();

    let now = chrono::Local::now().timestamp_millis();
    let day = 86_400_000i64;
    let cold_file_a = dir.join("cold-a.jsonl");
    let cold_file_b = dir.join("cold-b.jsonl");

    let mut cold_a = vec![
        {
            let mut r = record(now - 90 * day, "claude_code", "claude-opus-4-6", 1200, 300);
            r.session = intern("sess_old_1");
            r.provider = intern("anthropic");
            r.cache_read = 5000;
            r.cache_write = 200;
            r.cost = 0.042;
            r.asked = r.t - 1800;
            r
        },
        {
            let mut r = record(now - 14 * day, "codex", "gpt-6.2-sol", 800, 520);
            r.session = intern("sess_mid_1");
            r.provider = intern("openai");
            r.cost = 0.015;
            r.asked = r.t - 9500;
            r
        },
        {
            let mut r = record(
                now - 3 * day - 120_000,
                "claude_code",
                "claude-sonnet-4-6",
                100,
                0,
            );
            r.session = intern("sess_retry_cold");
            r.provider = intern("anthropic");
            r.error = Some(intern("rate_limit"));
            r.cost = 0.0;
            r
        },
        {
            let mut r = record(now - 3 * day, "claude_code", "claude-sonnet-4-6", 600, 480);
            r.session = intern("sess_retry_cold");
            r.provider = intern("anthropic");
            r.cost = 0.011;
            r.asked = r.t - 2100;
            r
        },
        {
            let mut r = record(now - 2 * day, "antigravity", "gemini-4-neon", 50, 0);
            r.session = intern("sess_err_cold");
            r.provider = intern("google");
            r.error = Some(intern("timeout"));
            r.cost = 0.0;
            r
        },
    ];
    let mut cold_b = vec![
        {
            let mut r = record(now - 3 * 3_600_000, "codex", "gpt-6.2-astra", 2000, 500);
            r.session = intern("sess_today_cold");
            r.provider = intern("openai");
            r.cache_read = 12_000;
            r.cost = 0.088;
            r.asked = r.t - 4300;
            r
        },
        {
            let mut r = record(
                now - 2 * 3_600_000,
                "claude_code",
                "claude-opus-4-6",
                1500,
                400,
            );
            r.session = intern("sess_today_shared");
            r.provider = intern("anthropic");
            r.cost = 0.055;
            r.asked = r.t - 3200;
            r
        },
    ];
    mark_retries(&mut cold_a);
    mark_retries(&mut cold_b);

    db.upsert_files(&[
        ColdSpillItem {
            path: cold_file_a.clone(),
            source: "claude",
            file_len: 1024,
            modified_ms: now - 2 * day,
            records: cold_a.clone(),
        },
        ColdSpillItem {
            path: cold_file_b.clone(),
            source: "codex",
            file_len: 2048,
            modified_ms: now - 2 * 3_600_000,
            records: cold_b.clone(),
        },
    ])
    .unwrap();

    let mut hot = vec![
        {
            let mut r = record(now - 60_000, "claude_code", "claude-opus-4-6", 900, 260);
            r.session = intern("sess_today_shared");
            r.provider = intern("anthropic");
            r.cost = 0.031;
            r.asked = r.t - 1400;
            r
        },
        {
            let mut r = record(now - 30_000, "codex", "gpt-6.2-sol", 500, 620);
            r.session = intern("sess_hot_only");
            r.provider = intern("openai");
            r.cost = 0.009;
            r.asked = r.t - 6000;
            r
        },
    ];
    hot.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut hot);
    mark_retries(&mut hot);

    let mut all = Vec::new();
    all.extend(cold_a.iter().cloned());
    all.extend(cold_b.iter().cloned());
    all.extend(hot.iter().cloned());
    all.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut all);
    mark_retries(&mut all);

    let exclude = HashSet::new();
    let snap = db
        .load_cold_rollup(&exclude)
        .unwrap()
        .expect("rollup snapshot");

    for period in [
        Period::Today,
        Period::Days(7),
        Period::Days(30),
        Period::All,
    ] {
        let since = period.since_ms(now);
        let cold_recent = db.query_recent_since(since, 10, &exclude).unwrap();
        let fast = digest_with_cold_rollup(&hot, Some(&snap), cold_recent, period, 10, None);
        let raw = digest(&all, period, 10);

        assert_eq!(fast.calls, raw.calls, "calls mismatch for {period:?}");
        assert_eq!(fast.errors, raw.errors, "errors mismatch for {period:?}");
        assert_eq!(fast.retried, raw.retried, "retried mismatch for {period:?}");
        assert_eq!(
            fast.recovered, raw.recovered,
            "recovered mismatch for {period:?}"
        );
        assert_eq!(
            fast.sessions, raw.sessions,
            "sessions mismatch for {period:?}"
        );
        assert_eq!(fast.input, raw.input, "input mismatch for {period:?}");
        assert_eq!(fast.output, raw.output, "output mismatch for {period:?}");
        assert_eq!(
            fast.cache_read, raw.cache_read,
            "cache_read mismatch for {period:?}"
        );
        assert_eq!(
            fast.cache_write, raw.cache_write,
            "cache_write mismatch for {period:?}"
        );
        assert_eq!(fast.tokens, raw.tokens, "tokens mismatch for {period:?}");
        assert!(
            (fast.cost - raw.cost).abs() < 1e-6,
            "cost mismatch for {period:?}: {} vs {}",
            fast.cost,
            raw.cost
        );
        assert_eq!(
            fast.timing.floor_out, raw.timing.floor_out,
            "floor_out mismatch for {period:?}"
        );
        assert_eq!(
            fast.timing.floor_ms, raw.timing.floor_ms,
            "floor_ms mismatch for {period:?}"
        );
        assert_eq!(
            fast.timing.floor_n, raw.timing.floor_n,
            "floor_n mismatch for {period:?}"
        );
        assert_eq!(
            fast.series.len(),
            raw.series.len(),
            "series len mismatch for {period:?}"
        );
        for (a, b) in fast.series.iter().zip(raw.series.iter()) {
            assert_eq!(a.t, b.t, "series.t mismatch for {period:?}");
            assert_eq!(a.calls, b.calls, "series.calls mismatch for {period:?}");
            assert_eq!(a.tokens, b.tokens, "series.tokens mismatch for {period:?}");
            assert_eq!(a.errors, b.errors, "series.errors mismatch for {period:?}");
            assert!(
                (a.cost - b.cost).abs() < 1e-6,
                "series.cost mismatch for {period:?}"
            );
        }
        assert_eq!(
            fast.by.agent.len(),
            raw.by.agent.len(),
            "by.agent len for {period:?}"
        );
        assert_eq!(
            fast.by.model.len(),
            raw.by.model.len(),
            "by.model len for {period:?}"
        );
        assert_eq!(
            fast.by.model_at.len(),
            raw.by.model_at.len(),
            "by.model_at len for {period:?}"
        );
        assert_eq!(
            fast.session_rows.len(),
            raw.session_rows.len(),
            "session_rows len for {period:?}"
        );
        assert_eq!(fast.heat.len(), raw.heat.len(), "heat len for {period:?}");
        for (a, b) in fast.heat.iter().zip(raw.heat.iter()) {
            assert_eq!(a.date, b.date);
            assert_eq!(a.calls, b.calls);
            assert_eq!(a.tokens, b.tokens);
            assert_eq!(a.errors, b.errors);
            assert!((a.cost - b.cost).abs() < 1e-6);
        }
    }

    let mut excl_b = HashSet::new();
    excl_b.insert(cold_file_b);
    let snap_without_b = db
        .load_cold_rollup(&excl_b)
        .unwrap()
        .expect("filtered rollup");
    let total_calls_without_b: u64 = snap_without_b.buckets.iter().map(|b| b.calls).sum();
    assert_eq!(total_calls_without_b, cold_a.len() as u64);

    fs::remove_dir_all(&dir).ok();
}

#[test]
fn schema_v3_to_v4_backfill_migrates_losslessly() {
    let _lock = TEST_MUTEX.lock().unwrap();
    let dir = tempdir();
    let db_path = dir.join("legacy_v3.db");
    let now = chrono::Local::now().timestamp_millis();

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL;
             PRAGMA journal_mode = WAL;
             CREATE TABLE indexed_files (
                 path TEXT PRIMARY KEY,
                 source TEXT NOT NULL,
                 file_len INTEGER NOT NULL,
                 modified_ms INTEGER NOT NULL,
                 record_count INTEGER NOT NULL,
                 max_t INTEGER
             );
             CREATE TABLE usage_records (
                 file_path TEXT NOT NULL,
                 t INTEGER NOT NULL,
                 asked INTEGER NOT NULL,
                 agent TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 model TEXT NOT NULL,
                 session TEXT NOT NULL,
                 cwd TEXT NOT NULL,
                 input INTEGER NOT NULL,
                 output INTEGER NOT NULL,
                 cache_read INTEGER NOT NULL,
                 cache_write INTEGER NOT NULL,
                 duration_ms INTEGER,
                 error TEXT,
                 cost REAL NOT NULL,
                 retried INTEGER NOT NULL,
                 recovered INTEGER NOT NULL
             );
             PRAGMA user_version = 3;",
        )
        .unwrap();
        let fpath = dir
            .join("legacy-session.jsonl")
            .to_string_lossy()
            .to_string();
        conn.execute(
            "INSERT INTO indexed_files(path, source, file_len, modified_ms, record_count, max_t)
             VALUES (?1, 'claude', 512, ?2, 2, ?2)",
            rusqlite::params![fpath, now - 3_600_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_records(
                file_path, t, asked, agent, provider, model, session, cwd,
                input, output, cache_read, cache_write, duration_ms, error, cost, retried, recovered
             ) VALUES
                (?1, ?2, ?3, 'claude_code', 'anthropic', 'claude-opus-4-6', 'sess_v3', '/repo', 1000, 250, 4000, 100, 1200, NULL, 0.03, 0, 0),
                (?1, ?4, ?5, 'claude_code', 'anthropic', 'claude-opus-4-6', 'sess_v3', '/repo', 500, 450, 2000, 0, 3000, NULL, 0.015, 0, 0)",
            rusqlite::params![
                fpath,
                now - 7_200_000,
                now - 7_201_200,
                now - 3_600_000,
                now - 3_603_000,
            ],
        )
        .unwrap();
    }

    let db = UsageIndexDb::open(&db_path).unwrap();
    assert!(
        db.has_rollups(),
        "schema v3 must upgrade to v4 with rollups"
    );
    let snap = db
        .load_cold_rollup(&HashSet::new())
        .unwrap()
        .expect("backfilled snapshot");
    let calls: u64 = snap.buckets.iter().map(|b| b.calls).sum();
    let input: u64 = snap.buckets.iter().map(|b| b.input).sum();
    let output: u64 = snap.buckets.iter().map(|b| b.output).sum();
    let cost: f64 = snap.buckets.iter().map(|b| b.cost).sum();
    assert_eq!(calls, 2);
    assert_eq!(input, 1500);
    assert_eq!(output, 700);
    assert!((cost - 0.045).abs() < 1e-9);
    assert!(!snap.sessions.is_empty());
    let sess_calls: u64 = snap.sessions.iter().map(|s| s.calls).sum();
    assert_eq!(sess_calls, 2);

    fs::remove_dir_all(&dir).ok();
}

fn pb_put_varint(buf: &mut Vec<u8>, mut v: u64) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        buf.push(b);
        if v == 0 {
            break;
        }
    }
}

fn pb_put_field_varint(buf: &mut Vec<u8>, num: u32, v: u64) {
    pb_put_varint(buf, u64::from(num) << 3);
    pb_put_varint(buf, v);
}

fn pb_put_field_bytes(buf: &mut Vec<u8>, num: u32, data: &[u8]) {
    pb_put_varint(buf, (u64::from(num) << 3) | 2);
    pb_put_varint(buf, data.len() as u64);
    buf.extend_from_slice(data);
}

fn pb_encode_timestamp_ms(ms: i64) -> Vec<u8> {
    let mut out = Vec::new();
    let sec = (ms / 1000) as u64;
    let nanos = ((ms % 1000) * 1_000_000) as u64;
    pb_put_field_varint(&mut out, 1, sec);
    if nanos > 0 {
        pb_put_field_varint(&mut out, 2, nanos);
    }
    out
}

#[test]
fn antigravity_db_reads_ttft_decode_speed_cache_write_and_merges_response() {
    let dir = tempdir();
    let db_path = dir.join("conv-ag-speed.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
         CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);",
    )
    .unwrap();

    // gen_metadata 0 -> gemini-4-neon-d (single-letter deployment suffix stripped -> gemini-4-neon)
    let mut gen0_inner = Vec::new();
    pb_put_field_bytes(&mut gen0_inner, 19, b"gemini-4-neon-d");
    let mut gen0 = Vec::new();
    pb_put_field_bytes(&mut gen0, 1, &gen0_inner);
    conn.execute(
        "INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)",
        rusqlite::params![gen0],
    )
    .unwrap();

    // gen_metadata 1 -> gemini-4-hydrogen-tiered-high (preserved intact)
    let mut gen1_inner = Vec::new();
    pb_put_field_bytes(&mut gen1_inner, 19, b"gemini-4-hydrogen-tiered-high");
    let mut gen1 = Vec::new();
    pb_put_field_bytes(&mut gen1, 1, &gen1_inner);
    conn.execute(
        "INSERT INTO gen_metadata (idx, data) VALUES (1, ?1)",
        rusqlite::params![gen1],
    )
    .unwrap();

    let base_ms: i64 = 1_796_810_000_000;
    // Step 1 & Step 2 share response_id "resp-merge-1":
    // Step 1 starts at +0ms, viewable at +2000ms; Step 2 ends at +4000ms with 500 output tokens -> 250 tok/s decode
    let mut s1 = Vec::new();
    pb_put_field_bytes(&mut s1, 1, &pb_encode_timestamp_ms(base_ms));
    pb_put_field_bytes(&mut s1, 6, &pb_encode_timestamp_ms(base_ms + 2_000));
    pb_put_field_bytes(&mut s1, 7, &pb_encode_timestamp_ms(base_ms + 3_000));
    let mut u1 = Vec::new();
    pb_put_field_varint(&mut u1, 2, 10_000);
    pb_put_field_varint(&mut u1, 3, 200);
    pb_put_field_bytes(&mut u1, 11, b"resp-merge-1");
    pb_put_field_bytes(&mut s1, 9, &u1);

    let mut s2 = Vec::new();
    pb_put_field_bytes(&mut s2, 1, &pb_encode_timestamp_ms(base_ms + 2_500));
    pb_put_field_bytes(&mut s2, 7, &pb_encode_timestamp_ms(base_ms + 4_000));
    let mut u2 = Vec::new();
    pb_put_field_varint(&mut u2, 2, 10_000);
    pb_put_field_varint(&mut u2, 3, 500);
    pb_put_field_varint(&mut u2, 4, 1_500);
    pb_put_field_varint(&mut u2, 5, 40_000);
    pb_put_field_bytes(&mut u2, 11, b"resp-merge-1");
    pb_put_field_bytes(&mut s2, 9, &u2);

    // Step 3 uses generator 1 with distinct response_id: ttft=1000ms, total=2000ms, out=300 -> 300 tok/s
    let mut s3 = Vec::new();
    pb_put_field_bytes(&mut s3, 1, &pb_encode_timestamp_ms(base_ms + 10_000));
    pb_put_field_bytes(&mut s3, 6, &pb_encode_timestamp_ms(base_ms + 11_000));
    pb_put_field_bytes(&mut s3, 7, &pb_encode_timestamp_ms(base_ms + 12_000));
    let mut u3 = Vec::new();
    pb_put_field_varint(&mut u3, 2, 2_000);
    pb_put_field_varint(&mut u3, 3, 300);
    pb_put_field_bytes(&mut u3, 11, b"resp-2");
    pb_put_field_bytes(&mut s3, 9, &u3);
    let mut loc3 = Vec::new();
    pb_put_field_varint(&mut loc3, 3, 1);
    pb_put_field_bytes(&mut s3, 20, &loc3);

    conn.execute(
        "INSERT INTO steps (idx, metadata) VALUES (1, ?1)",
        rusqlite::params![s1],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO steps (idx, metadata) VALUES (2, ?1)",
        rusqlite::params![s2],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO steps (idx, metadata) VALUES (3, ?1)",
        rusqlite::params![s3],
    )
    .unwrap();
    drop(conn);

    let recs = read_antigravity_db_calls(&db_path, "conv-ag-speed", &dir, &HashMap::new(), None)
        .expect("readable antigravity db");
    assert_eq!(recs.len(), 2, "steps sharing response_id must merge");

    let first = &recs[0];
    assert_eq!(&*first.model, "gemini-4-neon");
    assert_eq!(first.input, 10_000);
    assert_eq!(first.output, 500);
    assert_eq!(first.cache_write, 1_500);
    assert_eq!(first.cache_read, 40_000);
    assert_eq!(first.duration_ms, Some(4_000));
    assert_eq!(first.ttft_ms, Some(2_000));
    assert_eq!(first.decode_window_ms(), Some(2_000));

    let second = &recs[1];
    assert_eq!(&*second.model, "gemini-4-hydrogen-tiered-high");
    assert_eq!(second.duration_ms, Some(2_000));
    assert_eq!(second.ttft_ms, Some(1_000));
    assert_eq!(second.decode_window_ms(), Some(1_000));

    let mut timing = Timing::default();
    timing.observe(first);
    timing.observe(second);
    assert_eq!(timing.decode_n, 2);
    assert_eq!(timing.decode_out, 800);
    assert_eq!(timing.decode_ms, 3_000);
    assert_eq!(timing.ttft_n, 2);
    assert_eq!(timing.ttft_ms, 3_000);
    assert_eq!(
        timing.floor_n, 0,
        "measured decode calls do not double-count into floor"
    );
    assert!((timing.decode_speed() - (800.0 / 3.0)).abs() < 1e-6);

    fs::remove_dir_all(&dir).ok();
}

#[test]
fn decode_window_gates_short_burst_and_falls_back_to_floor() {
    let now = chrono::Local::now().timestamp_millis();
    // Burst reply (decode window 50ms < 100ms) with 1500 output over 5000ms falls back to floor.
    let mut burst = record(now, "antigravity", "gemini-4-neon", 100, 1_500);
    burst.asked = now - 5_000;
    burst.duration_ms = Some(5_000);
    burst.ttft_ms = Some(4_950);
    assert_eq!(burst.decode_window_ms(), None);
    assert_eq!(burst.floor_ms(), Some(5_000));

    let mut timing = Timing::default();
    timing.observe(&burst);
    assert_eq!(timing.decode_n, 0);
    assert_eq!(timing.floor_n, 1);
    assert_eq!(timing.ttft_n, 1);
    assert_eq!(timing.ttft_ms, 4_950);
}

#[test]
fn schema_v4_to_v5_purges_legacy_other_and_preserves_claude() {
    let _lock = TEST_MUTEX.lock().unwrap();
    let dir = tempdir();
    let db_path = dir.join("legacy_v4.db");
    let now = chrono::Local::now().timestamp_millis();

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL;
             PRAGMA journal_mode = WAL;
             CREATE TABLE indexed_files (
                 path TEXT PRIMARY KEY,
                 source TEXT NOT NULL,
                 file_len INTEGER NOT NULL,
                 modified_ms INTEGER NOT NULL,
                 record_count INTEGER NOT NULL,
                 min_t INTEGER,
                 max_t INTEGER,
                 indexed_at_ms INTEGER NOT NULL
             );
             CREATE TABLE usage_records (
                 file_path TEXT NOT NULL,
                 t INTEGER NOT NULL,
                 asked INTEGER NOT NULL,
                 agent TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 model TEXT NOT NULL,
                 session TEXT NOT NULL,
                 cwd TEXT NOT NULL,
                 input INTEGER NOT NULL,
                 output INTEGER NOT NULL,
                 cache_read INTEGER NOT NULL,
                 cache_write INTEGER NOT NULL,
                 duration_ms INTEGER,
                 error TEXT,
                 cost REAL NOT NULL,
                 retried INTEGER NOT NULL,
                 recovered INTEGER NOT NULL
             );
             CREATE TABLE cold_hour_rollups (
                 file_path TEXT NOT NULL,
                 half_hour_ms INTEGER NOT NULL,
                 max_t INTEGER NOT NULL,
                 agent TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 model TEXT NOT NULL,
                 has_error INTEGER NOT NULL,
                 calls INTEGER NOT NULL,
                 input INTEGER NOT NULL,
                 output INTEGER NOT NULL,
                 cache_read INTEGER NOT NULL,
                 cache_write INTEGER NOT NULL,
                 cost REAL NOT NULL,
                 errors INTEGER NOT NULL,
                 recovered INTEGER NOT NULL,
                 retried INTEGER NOT NULL,
                 floor_out INTEGER NOT NULL,
                 floor_ms INTEGER NOT NULL,
                 floor_n INTEGER NOT NULL
             );
             CREATE TABLE cold_session_rollups (
                 file_path TEXT NOT NULL,
                 half_hour_ms INTEGER NOT NULL,
                 session TEXT NOT NULL,
                 agent TEXT NOT NULL,
                 cwd TEXT NOT NULL,
                 calls INTEGER NOT NULL,
                 tokens INTEGER NOT NULL,
                 cost REAL NOT NULL,
                 errors INTEGER NOT NULL,
                 first_t INTEGER NOT NULL,
                 last_t INTEGER NOT NULL,
                 latest_t INTEGER NOT NULL,
                 latest_agent TEXT NOT NULL,
                 latest_model TEXT NOT NULL,
                 latest_context INTEGER NOT NULL,
                 models_json TEXT NOT NULL
             );
             PRAGMA user_version = 4;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO indexed_files VALUES ('/c.jsonl','claude',100,?1,1,?1,?1,?1),('/ag.jsonl','other',100,?1,1,?1,?1,?1)",
            rusqlite::params![now - 3_600_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO usage_records VALUES ('/c.jsonl',?1,?2,'claude_code','Anthropic','claude-opus-4-6','sc','/r',100,1200,0,0,4000,NULL,0.1,0,0),('/ag.jsonl',?1,?1,'antigravity','Google','gemini-4-neon','sa','/r',100,1200,0,0,NULL,NULL,0.1,0,0)",
            rusqlite::params![now - 3_600_000, now - 3_604_000],
        )
        .unwrap();
        let hh = half_hour_start(now - 3_600_000);
        conn.execute(
            "INSERT INTO cold_hour_rollups VALUES ('/c.jsonl',?1,?2,'claude_code','Anthropic','claude-opus-4-6',0,1,100,1200,0,0,0.1,0,0,0,1200,4000,1),('/ag.jsonl',?1,?2,'antigravity','Google','gemini-4-neon',0,1,100,1200,0,0,0.1,0,0,0,0,0,0)",
            rusqlite::params![hh, now - 3_600_000],
        )
        .unwrap();
    }

    let db = UsageIndexDb::open(&db_path).unwrap();
    assert!(db.has_rollups());
    let manifest = db.load_manifest().unwrap();
    assert!(manifest.contains_key(Path::new("/c.jsonl")));
    assert!(
        !manifest.contains_key(Path::new("/ag.jsonl")),
        "legacy other source must be purged on v4->v5 upgrade"
    );
    let snap = db.load_cold_rollup(&HashSet::new()).unwrap().unwrap();
    assert_eq!(snap.buckets.len(), 1);
    assert_eq!(snap.buckets[0].agent, "claude_code");
    assert_eq!(snap.buckets[0].timing.floor_n, 1);

    fs::remove_dir_all(&dir).ok();
}

#[test]
fn digest_agg_heat_calendar_builder_handles_fast_days_overflow_and_cold_merge() {
    use super::digest_agg::{HeatCalendarBuilder, LocalTzCache};

    let day = 86_400_000_i64;
    let now = chrono::Local::now().timestamp_millis();
    let mut tz = LocalTzCache::new(now);

    let mut heat = HeatCalendarBuilder::new(now, &mut tz);
    // Before 53-week window: must be ignored
    let too_old = record(now - 420 * day, "claude_code", "claude-opus-4-6", 100, 50);
    heat.observe_hot(&too_old, &mut tz);

    // Within fast_days window: hot + cold on the same day should merge
    let mut hot_today = record(now, "claude_code", "claude-opus-4-6", 200, 100);
    hot_today.cost = 0.25;
    hot_today.error = Some(intern("timeout"));
    heat.observe_hot(&hot_today, &mut tz);

    let cold_today = ColdHourBucket {
        half_hour_ms: now,
        max_t: now,
        agent: "codex",
        provider: intern("openai"),
        model: intern("gpt-5"),
        has_error: false,
        calls: 2,
        input: 400,
        output: 100,
        cache_read: 0,
        cache_write: 0,
        cost: 0.5,
        errors: 1,
        recovered: 0,
        retried: 0,
        timing: Timing::default(),
    };
    heat.observe_cold_bucket(&cold_today, &mut tz);

    // Beyond 400-day fast_days capacity: must land in BTreeMap overflow
    let mut future = record(now + 450 * day, "codex", "gpt-5", 300, 50);
    future.cost = 0.1;
    heat.observe_hot(&future, &mut tz);

    let days = heat.finish();
    assert_eq!(days.len(), 2);
    assert_eq!(days[0].date, local_day(now));
    assert_eq!(days[0].calls, 3);
    assert_eq!(days[0].tokens, 800);
    assert_eq!(days[0].errors, 2);
    assert!((days[0].cost - 0.75).abs() < 1e-9);
    assert_eq!(days[1].date, local_day(now + 450 * day));
    assert_eq!(days[1].calls, 1);
    assert_eq!(days[1].tokens, 350);
}

#[test]
fn digest_agg_session_latest_t_and_truncation_preserve_semantics() {
    use super::digest_agg::{
        FastMap, FxBuildHasher, SESSION_ROW_LIMIT, SessionAgg, finalize_session_rows,
    };

    let neg_rec = record(-1_000, "claude_code", "claude-opus-4-6", 100, 50);
    let mut cold_agg = SessionAgg::new("s-neg", neg_rec.t);
    cold_agg.observe(&neg_rec, false);
    assert_eq!(cold_agg.latest_t, -1_000);
    assert_eq!(cold_agg.model, "claude-opus-4-6");

    // Truncation at SESSION_ROW_LIMIT with tie-breaking by (last DESC, id ASC)
    let ids: Vec<String> = (0..(SESSION_ROW_LIMIT + 15))
        .map(|i| format!("sess-{i:04}"))
        .collect();
    let recs: Vec<LedgerRecord> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            let mut r = record(10_000 + (i as i64 / 2), "codex", "gpt-5", 10, 5);
            r.session = intern(id);
            r
        })
        .collect();
    let mut sessions: FastMap<&str, SessionAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
    for r in &recs {
        sessions
            .entry(r.session.as_ref())
            .or_insert_with(|| SessionAgg::new(r.session.as_ref(), r.t))
            .observe(r, false);
    }
    let rows = finalize_session_rows(sessions);
    assert_eq!(rows.len(), SESSION_ROW_LIMIT);
    for w in rows.windows(2) {
        assert!(
            w[0].last > w[1].last || (w[0].last == w[1].last && w[0].id < w[1].id),
            "expected newest-first then id-asc ordering"
        );
    }
}

#[test]
fn hot_only_digest_preserves_totals_recent_limit_and_precomputed_heat() {
    let now = chrono::Local::now().timestamp_millis();
    let hour = 3_600_000i64;
    let day = 86_400_000i64;

    let mut failed_recovered = record(now - 2 * hour, "claude_code", "claude-opus-4-6", 0, 0);
    failed_recovered.session = intern("sess-hot-1");
    failed_recovered.error = Some(intern("rate_limit"));
    failed_recovered.recovered = true;

    let mut retried_ok = record(
        now - 2 * hour + 30_000,
        "claude_code",
        "claude-opus-4-6",
        1200,
        400,
    );
    retried_ok.session = intern("sess-hot-1");
    retried_ok.retried = true;
    retried_ok.cost = 0.034;

    let mut unrecovered_err = record(now - 3 * day, "codex", "gpt-5", 0, 0);
    unrecovered_err.session = intern("sess-hot-2");
    unrecovered_err.error = Some(intern("timeout"));

    let mut older_ok = record(now - 15 * day, "codex", "gpt-5", 800, 200);
    older_ok.session = intern("sess-hot-2");
    older_ok.cost = 0.012;

    let mut pre_epoch = record(-5_000, "claude_code", "claude-sonnet-4-6", 300, 100);
    pre_epoch.session = intern("sess-pre-epoch");
    pre_epoch.cost = 0.005;

    let records = vec![
        retried_ok,
        failed_recovered,
        unrecovered_err,
        older_ok,
        pre_epoch,
    ];

    let week = digest(&records, Period::Days(7), 2);
    assert_eq!(week.calls, 3);
    assert_eq!(week.tokens, 1600);
    assert_eq!(week.retried, 1);
    assert_eq!(week.recovered, 1);
    assert_eq!(week.errors, 1);
    assert_eq!(week.sessions, 2);
    assert_eq!(week.recent.len(), 2);
    assert_eq!(week.recent[0].t, records[0].t);
    assert_eq!(week.recent[1].t, records[1].t);

    let all_digest = digest(&records, Period::All, 0);
    assert_eq!(all_digest.calls, 5);
    assert_eq!(all_digest.tokens, 3000);
    assert!(all_digest.recent.is_empty());
    let pre_row = all_digest
        .session_rows
        .iter()
        .find(|row| row.id == "sess-pre-epoch")
        .expect("pre-epoch session row present");
    assert_eq!(pre_row.model, "claude-sonnet-4-6");
    assert_eq!(pre_row.context, 300);
    assert_eq!((pre_row.first, pre_row.last), (-5_000, -5_000));

    // Precomputed heatmap is passed through unchanged without recomputation.
    let sentinel = vec![DayPoint {
        date: "2026-01-01".to_string(),
        calls: 42,
        tokens: 999,
        cost: 1.23,
        errors: 1,
    }];
    let with_precomputed = digest::digest_with_heat(&records, Period::Today, 3, Some(sentinel));
    assert_eq!(with_precomputed.heat.len(), 1);
    assert_eq!(with_precomputed.heat[0].date, "2026-01-01");
    assert_eq!(with_precomputed.heat[0].calls, 42);
}

mod cold_gateway;

mod disabled;
