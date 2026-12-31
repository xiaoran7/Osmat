use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

struct TempFixtureDir {
    path: PathBuf,
}

impl TempFixtureDir {
    fn new(label: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "agenthub-magpie-parity-{}-{}-{}",
            label,
            std::process::id(),
            id
        ));
        fs::create_dir_all(&path).expect("create isolated temp fixture dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn write_usage_jsonl(&self, content: &str) -> PathBuf {
        let dir = self.path.join(".config").join("magpie");
        fs::create_dir_all(&dir).expect("create temp .config/magpie dir");
        let file = dir.join("usage.jsonl");
        fs::write(&file, content).expect("write synthetic usage.jsonl");
        file
    }
}

impl Drop for TempFixtureDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct MagpieSourceGuard;

impl MagpieSourceGuard {
    fn set(source: MagpieUsageSource) -> Self {
        let _ = set_magpie_usage_source(source);
        Self
    }
}

impl Drop for MagpieSourceGuard {
    fn drop(&mut self) {
        let _ = set_magpie_usage_source(MagpieUsageSource::Builtin);
        forget_transcripts();
    }
}

/// Deterministic offline parity summary for comparing built-in `read_magpie_usage_log`
/// output against future P3 plugin output under the exact same methodology.
#[derive(Debug, Clone, PartialEq, Eq)]
struct MagpieParitySummary {
    total_requests: usize,
    failed_requests: usize,
    recovered_requests: usize,
    retried_requests: usize,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    total_cost_micros: i64,
    by_agent: BTreeMap<String, usize>,
    by_model: BTreeMap<String, usize>,
    by_error: BTreeMap<String, usize>,
}

fn summarize_magpie_records(records: &[LedgerRecord]) -> MagpieParitySummary {
    let mut summary = MagpieParitySummary {
        total_requests: records.len(),
        failed_requests: 0,
        recovered_requests: 0,
        retried_requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_cost_micros: 0,
        by_agent: BTreeMap::new(),
        by_model: BTreeMap::new(),
        by_error: BTreeMap::new(),
    };
    let mut total_cost = 0.0_f64;

    for rec in records {
        if rec.error.is_some() && !rec.recovered {
            summary.failed_requests += 1;
        }
        if rec.recovered {
            summary.recovered_requests += 1;
        }
        if rec.retried {
            summary.retried_requests += 1;
        }
        summary.input_tokens = summary.input_tokens.saturating_add(rec.input);
        summary.output_tokens = summary.output_tokens.saturating_add(rec.output);
        summary.cache_read_tokens = summary.cache_read_tokens.saturating_add(rec.cache_read);
        summary.cache_write_tokens = summary.cache_write_tokens.saturating_add(rec.cache_write);
        total_cost += rec.cost;
        *summary.by_agent.entry(rec.agent.to_owned()).or_insert(0) += 1;
        if !rec.model.is_empty() {
            *summary
                .by_model
                .entry(rec.model.as_ref().to_owned())
                .or_insert(0) += 1;
        }
        if let Some(err) = rec.error.as_deref() {
            *summary.by_error.entry(err.to_owned()).or_insert(0) += 1;
        }
    }
    summary.total_cost_micros = (total_cost * 1_000_000.0).round() as i64;
    summary
}

/// Synthetic Magpie `usage.jsonl` corpus covering normal requests, agent/model
/// normalization, provider fallbacks, failed requests, retry recovery, rejected
/// lines, malformed lines, and exact duplicate records.
const SYNTHETIC_MAGPIE_USAGE_CORPUS: &str = include_str!("fixtures/synthetic_magpie_usage.jsonl");

/// Matching P3-shaped sanitized per-request record JSON fixture emitted for
/// [`SYNTHETIC_MAGPIE_USAGE_CORPUS`] (including `"provider": "unknown"` and
/// duplicate row before host cross-source deduplication).
const SYNTHETIC_MAGPIE_P3_RECORDS_JSON: &str =
    include_str!("fixtures/synthetic_magpie_p3_records.json");

#[test]
fn offline_magpie_parity_corpus_exercises_normal_failed_rejected_and_dedupe() {
    let dir = TempFixtureDir::new("corpus");
    let usage_path = dir.write_usage_jsonl(SYNTHETIC_MAGPIE_USAGE_CORPUS);

    let mut routed = HashMap::new();
    routed.insert("codex".to_owned(), "CustomCodexGateway".to_owned());

    let mut records = read_magpie_usage_log(&usage_path, &routed);
    // 13 accepted lines before dedupe (12 unique + 1 exact duplicate of the first record).
    // The 7 rejected/handed_on/malformed/blank/invalid-t/no-model/zero-token lines are dropped.
    assert_eq!(records.len(), 13);

    // Verify field normalization and attribution on raw parsed records.
    let first = &records[0];
    assert_eq!(first.agent, "claude_code");
    assert_eq!(first.model.as_ref(), "claude-sonnet-5");
    assert_eq!(first.provider.as_ref(), "Anthropic");
    assert_eq!(first.session.as_ref(), "sess-claude-1");
    assert_eq!(first.duration_ms, Some(1500));
    assert_eq!(first.ttft_ms, Some(250));
    assert_eq!(first.asked, first.t - 1500);
    assert!(first.error.is_none());
    assert!(first.cost > 0.0);

    let desktop = records
        .iter()
        .find(|r| r.session.as_ref() == "sess-desktop-1")
        .expect("desktop record");
    assert_eq!(desktop.agent, "claude_desktop");
    assert_eq!(desktop.model.as_ref(), "claude-opus-4-6");
    assert_eq!(desktop.provider.as_ref(), "Anthropic");

    let codex_ok = records
        .iter()
        .find(|r| r.agent == "codex" && r.error.is_none())
        .expect("codex success record");
    assert_eq!(codex_ok.model.as_ref(), "gpt-5");
    assert_eq!(codex_ok.session.as_ref(), "gateway");
    assert_eq!(codex_ok.provider.as_ref(), "CustomCodexGateway");

    let http_err = records
        .iter()
        .find(|r| r.session.as_ref() == "sess-err-2")
        .expect("http 500 error record");
    assert_eq!(http_err.agent, "gemini_cli");
    assert_eq!(http_err.error.as_deref(), Some("http_error"));
    assert_eq!(http_err.model.as_ref(), "");
    assert_eq!(http_err.cost, 0.0);

    // Apply the exact ledger post-processing pipeline: sort desc, dedupe, mark_retries.
    records.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut records);
    mark_retries(&mut records);

    assert_eq!(records.len(), 12, "exact duplicate line must collapse");

    let summary = summarize_magpie_records(&records);
    assert_eq!(summary.total_requests, 12);
    assert_eq!(summary.failed_requests, 2);
    assert_eq!(summary.recovered_requests, 1);
    assert_eq!(summary.retried_requests, 1);
    assert_eq!(summary.input_tokens, 3_000);
    assert_eq!(summary.output_tokens, 700);
    assert_eq!(summary.cache_read_tokens, 500);
    assert_eq!(summary.cache_write_tokens, 100);
    assert_eq!(
        summary.by_agent,
        BTreeMap::from([
            ("antigravity".to_owned(), 1),
            ("claude_code".to_owned(), 4),
            ("claude_desktop".to_owned(), 1),
            ("codex".to_owned(), 2),
            ("gemini_cli".to_owned(), 2),
            ("grok_build".to_owned(), 1),
            ("zcode".to_owned(), 1),
        ])
    );
    assert_eq!(
        summary.by_error,
        BTreeMap::from([
            ("http_error".to_owned(), 1),
            ("rate_limit".to_owned(), 1),
            ("upstream_unavailable".to_owned(), 1),
        ])
    );

    // Same-methodology parity check against `digest(..., Period::All, ...)`.
    let d = digest(&records, Period::All, 20);
    assert_eq!(d.calls as usize, summary.total_requests);
    assert_eq!(d.errors as usize, summary.failed_requests);
    assert_eq!(d.recovered as usize, summary.recovered_requests);
    assert_eq!(d.retried as usize, summary.retried_requests);
    assert_eq!(d.input, summary.input_tokens);
    assert_eq!(d.output, summary.output_tokens);
    assert_eq!(d.cache_read, summary.cache_read_tokens);
    assert_eq!(d.cache_write, summary.cache_write_tokens);
}

#[test]
fn gateway_vs_local_deduplication_matches_session_and_window_rules() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _guard = MagpieSourceGuard::set(MagpieUsageSource::Builtin);
    forget_transcripts();

    let dir = TempFixtureDir::new("dedupe");
    let t_base = DateTime::parse_from_rfc3339("2026-10-15T12:00:00.000Z")
        .unwrap()
        .timestamp_millis();

    let local_record = LedgerRecord {
        t: t_base,
        asked: t_base - 1_000,
        agent: "claude_code",
        provider: intern("Anthropic"),
        model: intern("claude-sonnet-5"),
        session: intern("sess-local-1"),
        cwd: intern(""),
        input: 500,
        output: 120,
        cache_read: 50,
        cache_write: 0,
        duration_ms: Some(1_000),
        ttft_ms: None,
        error: None,
        cost: calc_cost_split("claude-sonnet-5", 500, 120, 50, 0),
        retried: false,
        recovered: false,
    };

    // 1. Same session + same tokens (even 60s later) -> deduplicated against local.
    // 2. Different session + same tokens within 15s -> deduplicated against local.
    // 3. Different session + same tokens 60s later -> kept as distinct gateway call.
    let gw_jsonl = concat!(
        r#"{"t":"2026-10-15T12:01:00.000Z","agent":"claude_code","status":200,"served":"claude-sonnet-5","in":500,"out":120,"cache_read":50,"session":"sess-local-1"}"#,
        "\n",
        r#"{"t":"2026-10-15T12:00:10.000Z","agent":"claude_code","status":200,"served":"claude-sonnet-5","in":500,"out":120,"cache_read":50,"session":"sess-other-1"}"#,
        "\n",
        r#"{"t":"2026-10-15T12:01:00.000Z","agent":"claude_code","status":200,"served":"claude-sonnet-5","in":500,"out":120,"cache_read":50,"session":"sess-distinct-gw"}"#,
        "\n"
    );
    let gw_path = dir.write_usage_jsonl(gw_jsonl);
    let gw_records = read_magpie_usage_log(&gw_path, &HashMap::new());
    assert_eq!(gw_records.len(), 3);

    {
        let mut cache = ledger_cache().write().unwrap();
        let mut ts = TranscriptState::default();
        ts.calls.push(local_record);
        cache.files.insert(dir.path().join("local.jsonl"), ts);
        cache.magpie_gateway.insert(
            gw_path,
            (
                FileMark {
                    len: gw_jsonl.len() as u64,
                    modified_ms: t_base,
                },
                gw_records,
            ),
        );
    }

    let (windowed, _) = collect_windowed_records(i64::MIN);
    assert_eq!(windowed.len(), 2);
    assert!(
        windowed
            .iter()
            .any(|r| r.session.as_ref() == "sess-local-1")
    );
    assert!(
        windowed
            .iter()
            .any(|r| r.session.as_ref() == "sess-distinct-gw")
    );

    let (hot_only, _, _, _) = collect_hot_only_records();
    assert_eq!(hot_only.len(), 2);
    assert!(
        hot_only
            .iter()
            .any(|r| r.session.as_ref() == "sess-local-1")
    );
    assert!(
        hot_only
            .iter()
            .any(|r| r.session.as_ref() == "sess-distinct-gw")
    );
}

#[test]
fn magpie_source_defaults_to_builtin() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Builtin);
    assert!(is_builtin_magpie_enabled());
}

#[test]
fn enabling_plugin_source_disables_builtin_collection_and_clears_cache() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _guard = MagpieSourceGuard::set(MagpieUsageSource::Builtin);
    forget_transcripts();

    let dir = TempFixtureDir::new("switch");
    let usage_path = dir.write_usage_jsonl(
        r#"{"t":"2026-10-15T10:00:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":200,"out":50,"session":"sess-gw-only"}
"#,
    );

    // Built-in mode ingests the synthetic temp-dir log into `magpie_gateway`.
    let changed = update_magpie_gateway_calls(dir.path(), &HashMap::new());
    assert!(changed);
    {
        let mut cache = ledger_cache().write().unwrap();
        assert!(cache.magpie_gateway.contains_key(&usage_path));
        cache.digests.insert(
            ("all", 0, "2026-10-15".to_owned()),
            Arc::new(LedgerDigest::default()),
        );
        cache.heat_cache = Some(("2026-10-15".to_owned(), Vec::new()));
    }
    let gen_before = ledger_cache().read().unwrap().generation;

    // Switching to Plugin mode atomically clears `magpie_gateway` and invalidates derived caches.
    let prev = set_magpie_usage_source(MagpieUsageSource::Plugin);
    assert_eq!(prev, MagpieUsageSource::Builtin);
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Plugin);
    assert!(!is_builtin_magpie_enabled());
    {
        let cache = ledger_cache().read().unwrap();
        assert!(cache.magpie_gateway.is_empty());
        assert!(cache.digests.is_empty());
        assert!(cache.heat_cache.is_none());
        assert!(cache.generation > gen_before);
    }

    // While Plugin mode is active, `update_magpie_gateway_calls` is disabled and never re-ingests.
    let changed_while_plugin = update_magpie_gateway_calls(dir.path(), &HashMap::new());
    assert!(!changed_while_plugin);
    assert!(ledger_cache().read().unwrap().magpie_gateway.is_empty());
}

#[test]
fn plugin_source_excludes_magpie_gateway_from_windowed_and_hot_only_collectors() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _guard = MagpieSourceGuard::set(MagpieUsageSource::Plugin);
    forget_transcripts();

    let dir = TempFixtureDir::new("exclude");
    let gw_path = dir.write_usage_jsonl(
        r#"{"t":"2026-10-15T10:00:00.000Z","agent":"claude","status":200,"served":"claude-sonnet-5","in":300,"out":80,"session":"sess-stale-gw"}
"#,
    );
    let gw_records = read_magpie_usage_log(&gw_path, &HashMap::new());
    assert_eq!(gw_records.len(), 1);

    // Even if stale `magpie_gateway` state were present in cache under Plugin mode,
    // both windowed and hot-only collectors must exclude it and update must clear it.
    {
        let mut cache = ledger_cache().write().unwrap();
        cache.magpie_gateway.insert(
            gw_path,
            (
                FileMark {
                    len: 100,
                    modified_ms: 1,
                },
                gw_records,
            ),
        );
    }

    let (windowed, _) = collect_windowed_records(i64::MIN);
    assert!(
        windowed.is_empty(),
        "Plugin mode must not merge magpie_gateway in collect_windowed_records"
    );

    let (hot_only, _, _, _) = collect_hot_only_records();
    assert!(
        hot_only.is_empty(),
        "Plugin mode must not merge magpie_gateway in collect_hot_only_records"
    );

    // Calling `update_magpie_gateway_calls` under Plugin mode clears the stale entry.
    assert!(update_magpie_gateway_calls(dir.path(), &HashMap::new()));
    assert!(ledger_cache().read().unwrap().magpie_gateway.is_empty());

    // Switching back to Builtin re-enables built-in ingestion cleanly.
    let prev = set_magpie_usage_source(MagpieUsageSource::Builtin);
    assert_eq!(prev, MagpieUsageSource::Plugin);
    assert!(update_magpie_gateway_calls(dir.path(), &HashMap::new()));
    let (windowed_after, _) = collect_windowed_records(i64::MIN);
    assert_eq!(windowed_after.len(), 1);
    assert_eq!(windowed_after[0].session.as_ref(), "sess-stale-gw");
}

#[test]
fn offline_p3_sanitized_records_match_builtin_magpie_digest_and_summary() {
    let dir = TempFixtureDir::new("p3-parity");
    let usage_path = dir.write_usage_jsonl(SYNTHETIC_MAGPIE_USAGE_CORPUS);

    let mut routed = HashMap::new();
    routed.insert("codex".to_owned(), "CustomCodexGateway".to_owned());

    // 1. Built-in collector_magpie baseline.
    let mut builtin_records = read_magpie_usage_log(&usage_path, &routed);
    builtin_records = filter_unmatched_gateway_records(&[], builtin_records, true);
    builtin_records.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut builtin_records);
    mark_retries(&mut builtin_records);

    // 2. Host sanitized P3 ingestion path.
    let p3_raw = parse_sanitized_plugin_usage_json(SYNTHETIC_MAGPIE_P3_RECORDS_JSON, &routed)
        .expect("parse P3 sanitized fixture");
    assert_eq!(
        p3_raw.len(),
        13,
        "raw P3 fixture has 13 rows before cross-source dedup"
    );

    let mut plugin_records = filter_unmatched_gateway_records(&[], p3_raw, true);
    plugin_records.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut plugin_records);
    mark_retries(&mut plugin_records);

    assert_eq!(plugin_records.len(), 12);

    // Verify provider fallback normalization for desktop and routed Codex.
    let desktop = plugin_records
        .iter()
        .find(|r| r.session.as_ref() == "sess-desktop-1")
        .expect("desktop record");
    assert_eq!(desktop.provider.as_ref(), "Anthropic");

    let codex_ok = plugin_records
        .iter()
        .find(|r| r.agent == "codex" && r.error.is_none())
        .expect("codex success record");
    assert_eq!(codex_ok.provider.as_ref(), "CustomCodexGateway");

    // Exact MagpieParitySummary equality.
    let builtin_summary = summarize_magpie_records(&builtin_records);
    let plugin_summary = summarize_magpie_records(&plugin_records);
    assert_eq!(plugin_summary, builtin_summary);
    assert_eq!(plugin_summary.total_requests, 12);
    assert_eq!(plugin_summary.failed_requests, 2);
    assert_eq!(plugin_summary.recovered_requests, 1);
    assert_eq!(plugin_summary.retried_requests, 1);
    assert_eq!(plugin_summary.input_tokens, 3_000);
    assert_eq!(plugin_summary.output_tokens, 700);
    assert_eq!(plugin_summary.cache_read_tokens, 500);
    assert_eq!(plugin_summary.cache_write_tokens, 100);

    // Exact LedgerDigest equality on totals, cost, breakdowns, and provider labels.
    let builtin_digest = digest(&builtin_records, Period::All, 20);
    let plugin_digest = digest(&plugin_records, Period::All, 20);
    assert_eq!(plugin_digest.calls, builtin_digest.calls);
    assert_eq!(plugin_digest.errors, builtin_digest.errors);
    assert_eq!(plugin_digest.recovered, builtin_digest.recovered);
    assert_eq!(plugin_digest.retried, builtin_digest.retried);
    assert_eq!(plugin_digest.input, builtin_digest.input);
    assert_eq!(plugin_digest.output, builtin_digest.output);
    assert_eq!(plugin_digest.cache_read, builtin_digest.cache_read);
    assert_eq!(plugin_digest.cache_write, builtin_digest.cache_write);
    assert_eq!(plugin_digest.tokens, builtin_digest.tokens);
    assert_eq!(plugin_digest.sessions, builtin_digest.sessions);
    assert!((plugin_digest.cost - builtin_digest.cost).abs() < 1e-9);

    let to_rank_map = |rows: &[RankRow]| -> BTreeMap<String, (u64, u64, u64)> {
        rows.iter()
            .map(|r| (r.name.clone(), (r.calls, r.tokens, r.errors)))
            .collect()
    };
    assert_eq!(
        to_rank_map(&plugin_digest.by.agent),
        to_rank_map(&builtin_digest.by.agent)
    );
    assert_eq!(
        to_rank_map(&plugin_digest.by.model),
        to_rank_map(&builtin_digest.by.model)
    );
    assert_eq!(
        to_rank_map(&plugin_digest.by.provider),
        to_rank_map(&builtin_digest.by.provider)
    );
    assert_eq!(plugin_digest.recent.len(), builtin_digest.recent.len());
    for (p, b) in plugin_digest
        .recent
        .iter()
        .zip(builtin_digest.recent.iter())
    {
        assert_eq!(p.t, b.t);
        assert_eq!(p.agent, b.agent);
        assert_eq!(p.provider, b.provider);
        assert_eq!(p.model, b.model);
        assert_eq!(p.session, b.session);
        assert_eq!(p.error, b.error);
        assert_eq!(p.retried, b.retried);
        assert_eq!(p.recovered, b.recovered);
    }
}

#[test]
fn p3_cross_source_deduplication_covers_empty_and_populated_local_records() {
    let mut routed = HashMap::new();
    routed.insert("codex".to_owned(), "CustomCodexGateway".to_owned());
    let p3_candidates =
        parse_sanitized_plugin_usage_json(SYNTHETIC_MAGPIE_P3_RECORDS_JSON, &routed)
            .expect("parse P3 sanitized fixture");

    // Empty local records: 13 P3 rows collapse to 12 unique records with no survivor duplicates.
    let empty_local_survivors = filter_unmatched_gateway_records(&[], p3_candidates.clone(), true);
    assert_eq!(empty_local_survivors.len(), 12);

    // Populated local records:
    // - Match 1: exact session match (sess-claude-1, 60s offset) suppresses both duplicate P3 rows.
    // - Match 2: 15s window match (different session, 10s offset on sess-desktop-1 tokens) suppresses desktop row.
    // - Non-match: >15s offset & different session on codex tokens does NOT suppress codex row.
    let claude_first = &p3_candidates[0];
    let desktop_row = p3_candidates
        .iter()
        .find(|r| r.session.as_ref() == "sess-desktop-1")
        .expect("desktop row");
    let codex_row = p3_candidates
        .iter()
        .find(|r| r.agent == "codex" && r.error.is_none())
        .expect("codex row");

    let local_records = vec![
        LedgerRecord {
            t: claude_first.t + 60_000,
            asked: claude_first.asked + 60_000,
            ..claude_first.clone()
        },
        LedgerRecord {
            t: desktop_row.t + 10_000,
            asked: desktop_row.asked + 10_000,
            session: intern("different-local-desktop-session"),
            ..desktop_row.clone()
        },
        LedgerRecord {
            t: codex_row.t + 60_000,
            asked: codex_row.asked + 60_000,
            session: intern("different-local-codex-session"),
            ..codex_row.clone()
        },
    ];

    let survivors = filter_unmatched_gateway_records(&local_records, p3_candidates, true);
    // 12 unique P3 records minus 2 matched (sess-claude-1 + sess-desktop-1) = 10 survivors.
    assert_eq!(survivors.len(), 10);
    assert!(
        !survivors
            .iter()
            .any(|r| r.session.as_ref() == "sess-claude-1")
    );
    assert!(
        !survivors
            .iter()
            .any(|r| r.session.as_ref() == "sess-desktop-1")
    );
    assert!(
        survivors
            .iter()
            .any(|r| r.agent == "codex" && r.error.is_none())
    );
}

#[test]
fn forget_transcripts_preserves_plugin_usage_and_advances_epochs() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _guard = MagpieSourceGuard::set(MagpieUsageSource::Plugin);
    clear_plugin_usage_records(None);
    forget_transcripts();

    let batch = SanitizedPluginUsageBatch {
        schema_version: PLUGIN_USAGE_SCHEMA_VERSION,
        plugin_id: "magpie".to_owned(),
        records: vec![SanitizedPluginUsageRecord {
            t: 1_760_522_400_000,
            asked: Some(1_760_522_399_500),
            account: Some("default".to_owned()),
            agent: "claude_code".to_owned(),
            provider: Some("Anthropic".to_owned()),
            model: "claude-sonnet-5".to_owned(),
            session: Some("sess-plugin-survives-delete".to_owned()),
            cwd: None,
            input: 420,
            output: 120,
            cache_read: 30,
            cache_write: 10,
            duration_ms: Some(500),
            ttft_ms: Some(90),
            error: None,
            cost: None,
            cache_hit_ratio: None,
        }],
    };
    let outcome = ingest_plugin_usage_batch_with_routed(&batch, &HashMap::new())
        .expect("ingest plugin usage batch in Plugin mode");
    assert_eq!(outcome.accepted_records, 1);

    let (gen_before, epoch_before) = {
        let mut cache = ledger_cache().write().unwrap();
        let mark = FileMark {
            len: 64,
            modified_ms: 1_760_522_400_000,
        };
        cache.files.insert(
            PathBuf::from("/tmp/claude.jsonl"),
            TranscriptState::default(),
        );
        cache.codex.insert(
            PathBuf::from("/tmp/codex.jsonl"),
            (mark.clone(), CodexCallHistory::default()),
        );
        cache.other_files.insert(
            PathBuf::from("/tmp/other.jsonl"),
            (mark.clone(), Vec::new()),
        );
        cache
            .magpie_gateway
            .insert(PathBuf::from("/tmp/usage.jsonl"), (mark, Vec::new()));
        cache.digests.insert(
            ("all", 20, "2026-10-15".to_owned()),
            Arc::new(digest(&[], Period::All, 20)),
        );
        cache.heat_cache = Some(("2026-10-15".to_owned(), vec![DayPoint::default()]));
        cache.walked_at = Some(Instant::now());
        (cache.generation, cache.cache_epoch)
    };

    forget_transcripts();

    {
        let cache = ledger_cache().read().unwrap();
        assert!(cache.files.is_empty(), "files cache must clear");
        assert!(cache.codex.is_empty(), "codex cache must clear");
        assert!(cache.other_files.is_empty(), "other_files cache must clear");
        assert!(
            cache.magpie_gateway.is_empty(),
            "magpie_gateway cache must clear"
        );
        assert!(cache.digests.is_empty(), "digests cache must clear");
        assert!(cache.heat_cache.is_none(), "heat_cache must clear");
        assert!(cache.walked_at.is_none(), "walked_at must clear");
        assert_eq!(
            cache.plugin_usage.get("magpie").map(Vec::len),
            Some(1),
            "plugin_usage must survive forget_transcripts"
        );
        assert!(
            cache.generation > gen_before,
            "generation must strictly increase across forget_transcripts"
        );
        assert!(
            cache.cache_epoch > epoch_before,
            "cache_epoch must strictly increase across forget_transcripts"
        );
    }

    let (records, _) = collect_windowed_records(i64::MIN);
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].session.as_ref(), "sess-plugin-survives-delete");
    assert_eq!(records[0].input, 420);
    assert_eq!(records[0].output, 120);
}
