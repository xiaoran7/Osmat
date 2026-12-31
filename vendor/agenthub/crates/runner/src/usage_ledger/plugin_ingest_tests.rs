use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use super::*;
use crate::plugins::{
    InstalledPluginRecord, PluginCapabilities, PluginManager, PluginManifest, PluginRuntimeSpec,
    PluginStateFile,
};

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "agenthub-plugin-ingest-{}-{}-{}",
            label,
            std::process::id(),
            id
        ));
        fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct EnvGuard {
    key: &'static str,
    prev: Option<std::ffi::OsString>,
}

impl EnvGuard {
    fn set(key: &'static str, val: Option<&std::ffi::OsStr>) -> Self {
        let prev = std::env::var_os(key);
        unsafe {
            match val {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
        Self { key, prev }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        unsafe {
            match self.prev.take() {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

struct LedgerTestReset;

impl LedgerTestReset {
    fn builtin() -> Self {
        set_magpie_ledger_disabled(false);
        let _ = set_magpie_usage_source(MagpieUsageSource::Builtin);
        forget_transcripts();
        clear_local_magpie_price_cache();
        Self
    }
}

impl Drop for LedgerTestReset {
    fn drop(&mut self) {
        set_magpie_ledger_disabled(false);
        let _ = set_magpie_usage_source(MagpieUsageSource::Builtin);
        forget_transcripts();
        clear_local_magpie_price_cache();
    }
}

fn sample_plugin_record(t: i64) -> SanitizedPluginUsageRecord {
    SanitizedPluginUsageRecord {
        t,
        asked: Some(t - 500),
        account: Some("default".to_owned()),
        agent: "claude_code".to_owned(),
        provider: Some("unknown".to_owned()),
        model: "cloud/claude-sonnet-5[1m]".to_owned(),
        session: Some("sess-plugin-1".to_owned()),
        cwd: None,
        input: 600,
        output: 150,
        cache_read: 50,
        cache_write: 0,
        duration_ms: Some(500),
        ttft_ms: Some(100),
        error: None,
        cost: None,
        cache_hit_ratio: Some(0.0769),
    }
}

fn make_installed_plugin(
    id: &str,
    category: &str,
    enabled: bool,
    aliases: &[&str],
) -> InstalledPluginRecord {
    InstalledPluginRecord {
        id: id.to_owned(),
        version: "1.0.0".to_owned(),
        enabled,
        install_dir: format!("/tmp/{id}"),
        installed_at: "2026-10-15T00:00:00Z".to_owned(),
        source_url: None,
        runtime_status: if enabled { "ready" } else { "disabled" }.to_owned(),
        error: None,
        allowed_workspaces: Vec::new(),
        manifest: PluginManifest {
            schema_version: 1,
            id: id.to_owned(),
            name: id.to_owned(),
            display_name: None,
            version: "1.0.0".to_owned(),
            category: category.to_owned(),
            description: String::new(),
            author: None,
            license: None,
            homepage: None,
            min_runner_version: None,
            session_prefix: None,
            session_prefixes: Vec::new(),
            icon: None,
            aliases: aliases.iter().map(|s| (*s).to_owned()).collect(),
            capabilities: PluginCapabilities {
                discover: false,
                launch: false,
                resume: false,
                models: true,
                history: false,
                approvals: false,
            },
            runtime: PluginRuntimeSpec {
                protocol: "acp".to_owned(),
                command: "node".to_owned(),
                args: vec!["index.mjs".to_owned()],
                binary_hints: Vec::new(),
                env: BTreeMap::new(),
            },
        },
    }
}

#[test]
fn ingest_plugin_usage_batch_enforces_single_owner_and_cache_invalidation() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _reset = LedgerTestReset::builtin();

    let t = chrono::Utc::now().timestamp_millis();
    let batch = SanitizedPluginUsageBatch {
        schema_version: PLUGIN_USAGE_SCHEMA_VERSION,
        plugin_id: "magpie".to_owned(),
        records: vec![sample_plugin_record(t)],
    };

    // 1. Builtin mode rejects plugin ingestion so dual collection cannot occur.
    let err = ingest_plugin_usage_batch_with_routed(&batch, &HashMap::new()).unwrap_err();
    assert_eq!(err, PluginUsageIngestError::PluginSourceInactive);
    assert!(ledger_cache().read().unwrap().plugin_usage.is_empty());

    // 2. Switching to Plugin mode accepts batch, bumps generation, and invalidates derived caches.
    let _ = set_magpie_usage_source(MagpieUsageSource::Plugin);
    let mut other = batch.clone();
    other.plugin_id = "other".to_owned();
    assert_eq!(
        ingest_plugin_usage_batch_with_routed(&other, &HashMap::new()).unwrap_err(),
        PluginUsageIngestError::InvalidPluginId
    );
    {
        let mut cache = ledger_cache().write().unwrap();
        cache.digests.insert(
            ("all", 0, "2026-10-15".to_owned()),
            Arc::new(LedgerDigest::default()),
        );
        cache.heat_cache = Some(("2026-10-15".to_owned(), Vec::new()));
    }
    let gen_before = ledger_cache().read().unwrap().generation;

    let outcome = ingest_plugin_usage_batch_with_routed(&batch, &HashMap::new())
        .expect("ingest accepted in Plugin mode");
    assert_eq!(outcome.plugin_id, "magpie");
    assert_eq!(outcome.accepted_records, 1);
    assert!(outcome.generation > gen_before);
    {
        let cache = ledger_cache().read().unwrap();
        assert_eq!(cache.plugin_usage.get("magpie").map(Vec::len), Some(1));
        assert!(cache.digests.is_empty());
        assert!(cache.heat_cache.is_none());
    }

    let (windowed, _) = collect_windowed_records(i64::MIN);
    assert_eq!(windowed.len(), 1);
    assert_eq!(windowed[0].model.as_ref(), "claude-sonnet-5");
    assert_eq!(windowed[0].provider.as_ref(), "Anthropic");
    assert!((windowed[0].cost - calc_cost_split("claude-sonnet-5", 600, 150, 50, 0)).abs() < 1e-12);

    // 3. Switching back to Builtin evicts plugin_usage and invalidates derived caches.
    {
        let mut cache = ledger_cache().write().unwrap();
        cache.digests.insert(
            ("all", 0, "2026-10-15".to_owned()),
            Arc::new(LedgerDigest::default()),
        );
        cache.heat_cache = Some(("2026-10-15".to_owned(), Vec::new()));
        cache.walked_at = Some(Instant::now());
    }
    let gen_before_switch = ledger_cache().read().unwrap().generation;
    let prev = set_magpie_usage_source(MagpieUsageSource::Builtin);
    assert_eq!(prev, MagpieUsageSource::Plugin);
    {
        let cache = ledger_cache().read().unwrap();
        assert!(cache.plugin_usage.is_empty());
        assert!(cache.digests.is_empty());
        assert!(cache.heat_cache.is_none());
        assert!(cache.walked_at.is_none());
        assert!(cache.generation > gen_before_switch);
    }
}

#[test]
fn switching_to_plugin_synchronously_clears_local_magpie_price_cache() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _reset = LedgerTestReset::builtin();
    let _env_disable = EnvGuard::set(MAGPIE_LEDGER_DISABLE_ENV, None);

    let dir = TempDirGuard::new("price-clear");
    let settings_dir = dir.path().join(".config").join("magpie");
    fs::create_dir_all(&settings_dir).unwrap();
    let settings_path = settings_dir.join("settings.json");
    fs::write(
        &settings_path,
        r#"{"modelPrices":{"claude-sonnet-5":{"input":99.0,"output":199.0}}}"#,
    )
    .unwrap();

    let looked_up = local_magpie_price_cache()
        .lookup_with_candidates("claude-sonnet-5", || vec![settings_path.clone()]);
    assert_eq!(looked_up.map(|p| p.input), Some(99.0));
    assert!(!local_magpie_price_cache().is_empty());

    let _ = set_magpie_usage_source(MagpieUsageSource::Plugin);
    assert!(
        local_magpie_price_cache().is_empty(),
        "set_magpie_usage_source(Plugin) must synchronously clear LocalMagpiePriceCache"
    );
}

#[test]
fn plugin_usage_deduplicates_against_hot_transcripts_and_cold_sqlite_db() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _reset = LedgerTestReset::builtin();

    let dir = TempDirGuard::new("hot-cold-dedup");
    let db_path = dir.path().join("usage_index.db");
    let _test_db = set_test_index_db(Some(db_path.clone()));

    let t_cold = DateTime::parse_from_rfc3339("2026-10-10T10:00:00.000Z")
        .unwrap()
        .timestamp_millis();
    let t_hot = DateTime::parse_from_rfc3339("2026-10-15T10:00:00.000Z")
        .unwrap()
        .timestamp_millis();

    let cold_path = dir.path().join("cold-claude.jsonl");
    let cold_record = LedgerRecord {
        t: t_cold,
        asked: t_cold - 500,
        agent: "claude_code",
        provider: intern("Anthropic"),
        model: intern("claude-sonnet-5"),
        session: intern("sess-cold-1"),
        cwd: intern(""),
        input: 400,
        output: 100,
        cache_read: 25,
        cache_write: 0,
        duration_ms: Some(500),
        ttft_ms: None,
        error: None,
        cost: calc_cost_split("claude-sonnet-5", 400, 100, 25, 0),
        retried: false,
        recovered: false,
    };

    let mut db = UsageIndexDb::open(&db_path).expect("open temp usage_index.db");
    db.upsert_files(&[ColdSpillItem {
        path: cold_path.clone(),
        source: "claude",
        file_len: 256,
        modified_ms: t_cold,
        records: vec![cold_record.clone()],
    }])
    .expect("seed cold record");
    drop(db);

    let hot_record = LedgerRecord {
        t: t_hot,
        asked: t_hot - 400,
        agent: "claude_code",
        provider: intern("Anthropic"),
        model: intern("claude-sonnet-5"),
        session: intern("sess-hot-1"),
        cwd: intern(""),
        input: 700,
        output: 140,
        cache_read: 30,
        cache_write: 0,
        duration_ms: Some(400),
        ttft_ms: None,
        error: None,
        cost: calc_cost_split("claude-sonnet-5", 700, 140, 30, 0),
        retried: false,
        recovered: false,
    };

    {
        let mut cache = ledger_cache().write().unwrap();
        cache.cold_loaded = true;
        cache.cold_manifest.insert(
            cold_path.clone(),
            IndexedFileMeta {
                source: "claude".to_owned(),
                file_len: 256,
                modified_ms: t_cold,
                min_t: Some(t_cold),
                max_t: Some(t_cold),
            },
        );
        cache.recompute_cold_max_t();
        let mut ts = TranscriptState::default();
        ts.calls.push(hot_record);
        cache.files.insert(dir.path().join("hot-claude.jsonl"), ts);
    }

    let _ = set_magpie_usage_source(MagpieUsageSource::Plugin);
    let batch = SanitizedPluginUsageBatch {
        schema_version: PLUGIN_USAGE_SCHEMA_VERSION,
        plugin_id: "magpie".to_owned(),
        records: vec![
            // Duplicate of cold SQLite record (same session, 20s later) -> suppressed.
            SanitizedPluginUsageRecord {
                t: t_cold + 20_000,
                asked: Some(t_cold + 19_500),
                account: Some("default".to_owned()),
                agent: "claude_code".to_owned(),
                provider: Some("Anthropic".to_owned()),
                model: "claude-sonnet-5".to_owned(),
                session: Some("sess-cold-1".to_owned()),
                cwd: None,
                input: 400,
                output: 100,
                cache_read: 25,
                cache_write: 0,
                duration_ms: Some(500),
                ttft_ms: None,
                error: None,
                cost: None,
                cache_hit_ratio: None,
            },
            // Duplicate of hot RAM transcript (within 15s window) -> suppressed.
            SanitizedPluginUsageRecord {
                t: t_hot + 5_000,
                asked: Some(t_hot + 4_600),
                account: Some("default".to_owned()),
                agent: "claude_code".to_owned(),
                provider: Some("Anthropic".to_owned()),
                model: "claude-sonnet-5".to_owned(),
                session: Some("different-session".to_owned()),
                cwd: None,
                input: 700,
                output: 140,
                cache_read: 30,
                cache_write: 0,
                duration_ms: Some(400),
                ttft_ms: None,
                error: None,
                cost: None,
                cache_hit_ratio: None,
            },
            // Distinct plugin-only gateway call -> kept!
            SanitizedPluginUsageRecord {
                t: t_hot + 60_000,
                asked: Some(t_hot + 59_000),
                account: Some("default".to_owned()),
                agent: "codex".to_owned(),
                provider: Some("unknown".to_owned()),
                model: "gpt-5".to_owned(),
                session: Some("sess-plugin-only".to_owned()),
                cwd: None,
                input: 900,
                output: 200,
                cache_read: 0,
                cache_write: 0,
                duration_ms: Some(1_000),
                ttft_ms: None,
                error: None,
                cost: None,
                cache_hit_ratio: None,
            },
        ],
    };
    let mut routed = HashMap::new();
    routed.insert("codex".to_owned(), "CustomCodexGateway".to_owned());
    ingest_plugin_usage_batch_with_routed(&batch, &routed).expect("ingest plugin batch");

    // 1. collect_windowed_records sees: 1 hot + 1 cold + 1 distinct plugin = 3 records.
    let (windowed, cold_ok) = collect_windowed_records(i64::MIN);
    assert!(cold_ok);
    assert_eq!(windowed.len(), 3);
    assert!(windowed.iter().any(|r| r.session.as_ref() == "sess-cold-1"));
    assert!(windowed.iter().any(|r| r.session.as_ref() == "sess-hot-1"));
    assert!(
        windowed
            .iter()
            .any(|r| r.session.as_ref() == "sess-plugin-only"
                && r.provider.as_ref() == "CustomCodexGateway")
    );

    // 2. collect_hot_only_records deduplicates plugin candidates against hot RAM AND cold SQLite:
    //    returns 1 hot + 1 distinct plugin = 2 records (cold duplicate suppressed via SQLite).
    let (hot_only, _, _, gateway_cold_ok) = collect_hot_only_records();
    assert!(gateway_cold_ok);
    assert_eq!(hot_only.len(), 2);
    assert!(hot_only.iter().any(|r| r.session.as_ref() == "sess-hot-1"));
    assert!(
        hot_only
            .iter()
            .any(|r| r.session.as_ref() == "sess-plugin-only")
    );
    assert!(!hot_only.iter().any(|r| r.session.as_ref() == "sess-cold-1"));
}

#[test]
fn plugin_usage_validation_rejects_malformed_and_secret_bearing_payloads() {
    let routed = HashMap::new();
    let valid_t = 1_792_058_400_000_i64;

    // Malformed timestamps.
    let mut bad_t = sample_plugin_record(0);
    assert_eq!(
        validate_and_map_plugin_record(&bad_t, 0, &routed).unwrap_err(),
        PluginUsageIngestError::InvalidTimestamp {
            index: 0,
            field: "t"
        }
    );
    bad_t.t = i64::MAX;
    assert_eq!(
        validate_and_map_plugin_record(&bad_t, 0, &routed).unwrap_err(),
        PluginUsageIngestError::InvalidTimestamp {
            index: 0,
            field: "t"
        }
    );

    // Negative, NaN, and Infinite costs.
    for bad_cost in [-0.01, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut rec = sample_plugin_record(valid_t);
        rec.cost = Some(bad_cost);
        assert_eq!(
            validate_and_map_plugin_record(&rec, 0, &routed).unwrap_err(),
            PluginUsageIngestError::InvalidCost { index: 0 }
        );
    }

    // Empty model on non-error record rejected; empty model on error record accepted.
    let mut empty_model = sample_plugin_record(valid_t);
    empty_model.model = "   ".to_owned();
    assert_eq!(
        validate_and_map_plugin_record(&empty_model, 0, &routed).unwrap_err(),
        PluginUsageIngestError::EmptyModel { index: 0 }
    );
    empty_model.error = Some("rate_limit".to_owned());
    empty_model.input = 0;
    empty_model.output = 0;
    empty_model.cache_read = 0;
    let mapped_err = validate_and_map_plugin_record(&empty_model, 0, &routed)
        .expect("empty model allowed on error record");
    assert_eq!(mapped_err.model.as_ref(), "");
    assert_eq!(mapped_err.cost, 0.0);

    // Empty agent rejected.
    let mut bad_agent = sample_plugin_record(valid_t);
    bad_agent.agent = " ".to_owned();
    assert_eq!(
        validate_and_map_plugin_record(&bad_agent, 0, &routed).unwrap_err(),
        PluginUsageIngestError::InvalidAgent { index: 0 }
    );

    // Secret-bearing string values rejected.
    let mut secret_session = sample_plugin_record(valid_t);
    secret_session.session = Some("Bearer sk-ant-secret-12345".to_owned());
    assert_eq!(
        validate_and_map_plugin_record(&secret_session, 0, &routed).unwrap_err(),
        PluginUsageIngestError::SensitiveFieldValue {
            index: 0,
            field: "session"
        }
    );

    let mut prompt_multiline = sample_plugin_record(valid_t);
    prompt_multiline.error = Some("line1\nuser prompt text".to_owned());
    assert_eq!(
        validate_and_map_plugin_record(&prompt_multiline, 0, &routed).unwrap_err(),
        PluginUsageIngestError::SensitiveFieldValue {
            index: 0,
            field: "error"
        }
    );

    let mut future_start = sample_plugin_record(valid_t);
    future_start.asked = Some(valid_t + 1);
    assert!(validate_and_map_plugin_record(&future_start, 0, &routed).is_err());
    future_start.asked = None;
    future_start.duration_ms = Some(u64::MAX);
    let mapped = validate_and_map_plugin_record(&future_start, 0, &routed).unwrap();
    assert_eq!(mapped.asked, 0);

    let raw_with_prompt = r#"[{"t":1792058400000,"agent":"claude_code","model":"claude-sonnet-5","input":10,"output":5,"prompt":"secret user prompt"}]"#;
    assert_eq!(
        parse_sanitized_plugin_usage_json(raw_with_prompt, &routed).unwrap_err(),
        PluginUsageIngestError::InvalidJson
    );

    let raw_with_api_key = r#"[{"t":1792058400000,"agent":"claude_code","model":"claude-sonnet-5","input":10,"output":5,"api_key":"sk-test"}]"#;
    assert_eq!(
        parse_sanitized_plugin_usage_json(raw_with_api_key, &routed).unwrap_err(),
        PluginUsageIngestError::InvalidJson
    );
    for raw in [
        r#"[{"agent":"codex","model":"model","t":123,"input":1,"input":2}]"#,
        r#"[{"agent":"codex","model":"model","t":123,"input":"private-data"}]"#,
    ] {
        let err = parse_sanitized_plugin_usage_json(raw, &routed).unwrap_err();
        assert_eq!(err, PluginUsageIngestError::InvalidJson);
        assert!(!err.to_string().contains("private-data"));
    }
}

#[test]
fn select_magpie_usage_source_from_plugins_pure_cases() {
    assert_eq!(
        select_magpie_usage_source_from_plugins(&[]),
        MagpieUsageSource::Builtin
    );
    assert_eq!(
        select_magpie_usage_source_from_plugins(&[
            make_installed_plugin("magpie", "gateway", false, &[]),
            make_installed_plugin("other-gw", "gateway", true, &[]),
            make_installed_plugin("magpie", "agent", true, &[]),
        ]),
        MagpieUsageSource::Builtin
    );
    assert_eq!(
        select_magpie_usage_source_from_plugins(&[make_installed_plugin(
            "magpie",
            "gateway",
            true,
            &[],
        )]),
        MagpieUsageSource::Plugin
    );
    assert_eq!(
        select_magpie_usage_source_from_plugins(&[make_installed_plugin(
            "custom-gw",
            "gateway",
            true,
            &["magpie"],
        )]),
        MagpieUsageSource::Builtin
    );
}

#[test]
fn plugin_lifecycle_and_startup_sync_usage_ledger_owner() {
    let _lock = super::tests::TEST_MUTEX
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _reset = LedgerTestReset::builtin();
    let _env_disable = EnvGuard::set(MAGPIE_LEDGER_DISABLE_ENV, None);
    let _env_insecure = EnvGuard::set(
        "AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY",
        Some(std::ffi::OsStr::new("1")),
    );

    let dir = TempDirGuard::new("lifecycle-sync");
    let home = dir.path().join("home");
    let xdg = dir.path().join("xdg");
    let db_path = dir.path().join("usage_index.db");
    let magpie_cfg = home.join(".config").join("magpie");
    fs::create_dir_all(&magpie_cfg).unwrap();
    fs::create_dir_all(&xdg).unwrap();

    let _env_home = EnvGuard::set("HOME", Some(home.as_os_str()));
    let _env_userprofile = EnvGuard::set("USERPROFILE", Some(home.as_os_str()));
    let _env_xdg = EnvGuard::set("XDG_CONFIG_HOME", Some(xdg.as_os_str()));
    let _env_db = EnvGuard::set("AGENTHUB_USAGE_INDEX_DB", Some(db_path.as_os_str()));

    let now_rfc = chrono::Utc::now().to_rfc3339();
    fs::write(
        magpie_cfg.join("usage.jsonl"),
        format!(
            "{{\"t\":\"{now_rfc}\",\"agent\":\"claude\",\"status\":200,\"served\":\"claude-sonnet-5\",\"in\":200,\"out\":50,\"session\":\"sess-builtin-lifecycle\"}}\n"
        ),
    )
    .unwrap();

    // Create a minimal local synthetic Magpie gateway plugin source directory.
    let plugin_src = dir.path().join("magpie-src");
    fs::create_dir_all(&plugin_src).unwrap();
    fs::write(
        plugin_src.join("adapter.mjs"),
        "// synthetic test adapter\n",
    )
    .unwrap();
    fs::write(
        plugin_src.join("plugin.json"),
        r#"{
  "schema_version": 1,
  "id": "magpie",
  "name": "Magpie",
  "version": "1.0.0",
  "category": "gateway",
  "runtime": {
    "protocol": "acp",
    "command": "node",
    "args": ["adapter.mjs"]
  },
  "capabilities": {
    "discover": false,
    "launch": false,
    "resume": false,
    "models": true,
    "history": false,
    "approvals": false
  }
}"#,
    )
    .unwrap();

    // 1. Isolated PluginManager::with_dir (default) does NOT mutate global MAGPIE_USAGE_SOURCE.
    let isolated_root = dir.path().join("isolated-plugins");
    let isolated_mgr = PluginManager::with_dir(isolated_root);
    isolated_mgr
        .install_plugin("magpie", Some(plugin_src.to_str().unwrap()), true)
        .expect("install in isolated manager");
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Builtin);

    // 2. Sync-enabled PluginManager switches to Plugin on enabled install and clears built-in cache.
    let (_, d_before) = digest_cached(Period::Today, 10);
    assert_eq!(d_before.calls, 1);
    assert_eq!(ledger_cache().read().unwrap().magpie_gateway.len(), 1);

    let sync_root = dir.path().join("sync-plugins");
    let sync_mgr = PluginManager::with_dir(sync_root).with_usage_ledger_sync();
    sync_mgr
        .install_plugin("magpie", Some(plugin_src.to_str().unwrap()), true)
        .expect("install in sync manager");
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Plugin);
    assert!(ledger_cache().read().unwrap().magpie_gateway.is_empty());
    assert!(!update_magpie_gateway_calls(&home, &HashMap::new()));

    // 3. Disabling switches back to Builtin and clears walked_at so next digest_cached re-reads.
    sync_mgr
        .toggle_plugin("magpie", Some(false))
        .expect("disable magpie plugin");
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Builtin);
    assert!(ledger_cache().read().unwrap().walked_at.is_none());
    let (_, d_restored) = digest_cached(Period::Today, 10);
    assert_eq!(d_restored.calls, 1);

    // 4. Re-enabling switches back to Plugin.
    sync_mgr
        .toggle_plugin("magpie", Some(true))
        .expect("re-enable magpie plugin");
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Plugin);

    // 5. Uninstalling switches back to Builtin and clears walked_at.
    sync_mgr
        .uninstall_plugin("magpie")
        .expect("uninstall magpie plugin");
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Builtin);
    assert!(ledger_cache().read().unwrap().walked_at.is_none());

    // 6. Startup reconciliation from persisted state.json with enabled Magpie gateway plugin.
    let startup_root = dir.path().join("startup-plugins");
    let startup_install_dir = startup_root.join("installed").join("magpie");
    fs::create_dir_all(&startup_install_dir).unwrap();
    let mut persisted_rec = make_installed_plugin("magpie", "gateway", true, &[]);
    persisted_rec.install_dir = startup_install_dir.to_string_lossy().to_string();
    let mut state = PluginStateFile::default();
    state.installed.insert("magpie".to_owned(), persisted_rec);
    fs::write(
        startup_root.join("state.json"),
        serde_json::to_string_pretty(&state).unwrap(),
    )
    .unwrap();

    let _startup_mgr = PluginManager::with_dir(startup_root).with_usage_ledger_sync();
    assert_eq!(magpie_usage_source(), MagpieUsageSource::Plugin);

    // 7. Explicit AGENTHUB_DISABLE_MAGPIE_LEDGER / set_magpie_ledger_disabled precedence
    // remains active even when no Magpie plugin is enabled.
    let _ = set_magpie_usage_source(MagpieUsageSource::Builtin);
    assert!(!is_magpie_ledger_disabled());
    set_magpie_ledger_disabled(true);
    assert!(is_magpie_ledger_disabled());
    set_magpie_ledger_disabled(false);
    {
        let _env_on = EnvGuard::set(MAGPIE_LEDGER_DISABLE_ENV, Some(std::ffi::OsStr::new("1")));
        assert!(is_magpie_ledger_disabled());
    }
}
