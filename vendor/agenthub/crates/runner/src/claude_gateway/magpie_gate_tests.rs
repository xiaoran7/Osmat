use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::thread::JoinHandle;

use super::*;

struct EnvVarGuard {
    key: &'static str,
    prev: Option<OsString>,
}

impl EnvVarGuard {
    fn set(key: &'static str, value: Option<&str>) -> Self {
        let prev = env::var_os(key);
        unsafe {
            match value {
                Some(v) => env::set_var(key, v),
                None => env::remove_var(key),
            }
        }
        Self { key, prev }
    }
}

impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        unsafe {
            match self.prev.take() {
                Some(v) => env::set_var(self.key, v),
                None => env::remove_var(self.key),
            }
        }
    }
}

struct IsolatedGatewayEnv {
    _guards: Vec<EnvVarGuard>,
}

impl IsolatedGatewayEnv {
    fn new(home: &Path, disable_magpie: Option<&str>) -> Self {
        let home_str = home.to_string_lossy().to_string();
        let guards = vec![
            EnvVarGuard::set("HOME", Some(&home_str)),
            EnvVarGuard::set("USERPROFILE", Some(&home_str)),
            EnvVarGuard::set("APPDATA", Some(&home_str)),
            EnvVarGuard::set("LOCALAPPDATA", Some(&home_str)),
            EnvVarGuard::set(DISABLE_BUILTIN_MAGPIE_DISCOVERY_ENV, disable_magpie),
            EnvVarGuard::set("ANTHROPIC_BASE_URL", None),
            EnvVarGuard::set("ANTHROPIC_AUTH_TOKEN", None),
            EnvVarGuard::set("ANTHROPIC_API_KEY", None),
            EnvVarGuard::set("OPENAI_BASE_URL", None),
            EnvVarGuard::set("OPENAI_API_KEY", None),
            EnvVarGuard::set("GOOGLE_GEMINI_BASE_URL", None),
            EnvVarGuard::set("GEMINI_BASE_URL", None),
            EnvVarGuard::set("GOOGLE_BASE_URL", None),
            EnvVarGuard::set("GEMINI_API_KEY", None),
            EnvVarGuard::set("GOOGLE_API_KEY", None),
        ];
        Self { _guards: guards }
    }
}

struct StubGatewayServer {
    base_url: String,
    addr: SocketAddr,
    hits: Arc<AtomicUsize>,
    done: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl StubGatewayServer {
    fn start(model_id: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let hits = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(AtomicBool::new(false));
        let hits_srv = Arc::clone(&hits);
        let done_srv = Arc::clone(&done);

        let handle = std::thread::spawn(move || {
            while !done_srv.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                if done_srv.load(Ordering::Acquire) {
                    break;
                }
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first_line = String::new();
                if reader.read_line(&mut first_line).unwrap_or(0) == 0 {
                    continue;
                }
                loop {
                    let mut line = String::new();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) if line == "\r\n" || line == "\n" => break,
                        Ok(_) => {}
                    }
                }
                let body = format!(r#"{{"data":[{{"id":"{model_id}"}}]}}"#);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        Self {
            base_url,
            addr,
            hits,
            done,
            handle: Some(handle),
        }
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}

impl Drop for StubGatewayServer {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn write_magpie_fixture(home: &Path, base_url: Option<&str>, secret_key: &str) {
    let payload = match base_url {
        Some(url) => serde_json::json!([{
            "name": "LocalMagpie",
            "anthropic": url,
            "key": secret_key,
        }]),
        None => serde_json::json!([{
            "name": "DefaultPortMagpie",
            "key": secret_key,
        }]),
    };
    let json_text = serde_json::to_string(&payload).unwrap();

    let config_dir = home.join(".config").join("magpie");
    fs::create_dir_all(&config_dir).unwrap();
    fs::write(config_dir.join("providers.json"), &json_text).unwrap();

    #[cfg(windows)]
    {
        let appdata_dir = home.join("magpie");
        fs::create_dir_all(&appdata_dir).unwrap();
        fs::write(appdata_dir.join("providers.json"), &json_text).unwrap();
    }
}

#[test]
fn disable_toggle_defaults_disabled_and_parses_legacy_opt_in_values() {
    assert!(is_disable_toggle_active(None));
    assert!(is_disable_toggle_active(Some("")));
    assert!(is_disable_toggle_active(Some("  ")));
    assert!(is_disable_toggle_active(Some("1")));
    assert!(is_disable_toggle_active(Some(" true ")));
    assert!(is_disable_toggle_active(Some("TRUE")));
    assert!(is_disable_toggle_active(Some("yes")));
    assert!(is_disable_toggle_active(Some("On")));
    assert!(is_disable_toggle_active(Some("unexpected")));

    assert!(!is_disable_toggle_active(Some("0")));
    assert!(!is_disable_toggle_active(Some(" false ")));
    assert!(!is_disable_toggle_active(Some("FALSE")));
    assert!(!is_disable_toggle_active(Some("no")));
    assert!(!is_disable_toggle_active(Some("Off")));
}

#[test]
fn magpie_discovery_defaults_disabled_and_supports_legacy_opt_in() {
    let _env_lock = GATEWAY_TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let disabled_server = StubGatewayServer::start("claude-sonnet-4-5");
    write_magpie_fixture(
        dir.path(),
        Some(&disabled_server.base_url),
        "sk-magpie-secret-test-key",
    );

    // 1. Default (unset): built-in Magpie discovery is disabled, skips all probes,
    //    and surfaces secret-free migration guidance.
    {
        let _env = IsolatedGatewayEnv::new(dir.path(), None);
        assert!(is_builtin_magpie_discovery_disabled());
        assert!(discover_magpie_provider().is_none());
        assert!(discover_claude_desktop_gateway_uncached().is_none());
        let outcome = discover_claude_gateway_outcome_for_client(true);
        assert_eq!(outcome.profile, None);
        let hint = outcome.migration_hint.as_deref().expect(
            "desktop discovery should emit migration hint by default when only Magpie exists",
        );
        assert_eq!(hint, MAGPIE_MIGRATION_HINT);
        assert!(hint.contains("ANTHROPIC_BASE_URL"));
        assert!(hint.contains("~/.claude/settings.json"));
        assert!(hint.contains("cc-switch"));
        assert!(!hint.contains("sk-magpie-secret-test-key"));
        assert_eq!(
            disabled_server.hits(),
            0,
            "default-disabled Magpie discovery must not probe endpoints"
        );

        let notice = magpie_migration_notice(false)
            .expect("migration notice should be returned when disabled and unresolved");
        assert_eq!(notice.code, "builtin_magpie_discovery_disabled");
        assert_eq!(notice.env_var, DISABLE_BUILTIN_MAGPIE_DISCOVERY_ENV);
        let serialized = serde_json::to_string(&notice).unwrap();
        assert!(serialized.contains("ANTHROPIC_BASE_URL"));
        assert!(serialized.contains("~/.claude/settings.json"));
        assert!(serialized.contains("cc-switch"));
        assert!(serialized.contains("read-only"));
        assert!(serialized.contains("AGENTHUB_DISABLE_BUILTIN_MAGPIE_DISCOVERY=0"));
        assert!(!serialized.contains("sk-magpie-secret-test-key"));
        assert_eq!(magpie_migration_notice(true), None);
    }

    // 2. Explicit legacy opt-in (`0` / `false`): built-in Magpie fallback is re-enabled.
    drop(disabled_server);
    let opt_in_server = StubGatewayServer::start("claude-sonnet-4-5");
    write_magpie_fixture(
        dir.path(),
        Some(&opt_in_server.base_url),
        "sk-magpie-secret-test-key",
    );
    for opt_in in ["0", "false"] {
        let _env = IsolatedGatewayEnv::new(dir.path(), Some(opt_in));
        assert!(!is_builtin_magpie_discovery_disabled());
        let direct =
            discover_magpie_provider().expect("magpie provider should resolve with legacy opt-in");
        assert_eq!(direct.0, opt_in_server.base_url);
        assert_eq!(direct.3, "magpie:LocalMagpie");
        assert!(opt_in_server.hits() > 0);

        let outcome = discover_claude_gateway_outcome_for_client(true);
        let desktop = outcome
            .profile
            .expect("desktop gateway should fall back to magpie with legacy opt-in");
        assert_eq!(desktop.base_url, opt_in_server.base_url);
        assert_eq!(desktop.source, "magpie:LocalMagpie");
        assert_eq!(outcome.migration_hint, None);
        assert_eq!(magpie_migration_notice(true), None);
        assert_eq!(magpie_migration_notice(false), None);
    }

    // 3. Default-port fallback fixture (no `anthropic` field) stays disabled by default and when explicitly set.
    write_magpie_fixture(dir.path(), None, "sk-magpie-default-port-secret");
    for toggle in [None, Some("true")] {
        let _env = IsolatedGatewayEnv::new(dir.path(), toggle);
        assert!(discover_magpie_provider().is_none());
        let outcome = discover_claude_gateway_outcome_for_client(true);
        assert_eq!(outcome.profile, None);
        assert_eq!(
            outcome.migration_hint.as_deref(),
            Some(MAGPIE_MIGRATION_HINT)
        );
    }
}

#[test]
fn non_magpie_gateways_continue_to_resolve_when_magpie_is_disabled() {
    let _env_lock = GATEWAY_TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let magpie_srv = StubGatewayServer::start("magpie-only-model");
    let alt_srv = StubGatewayServer::start("claude-opus-4-6");
    write_magpie_fixture(
        dir.path(),
        Some(&magpie_srv.base_url),
        "sk-magpie-must-skip",
    );

    // 1. `~/.claude/settings.json` resolves by default and suppresses migration_hint.
    let claude_dir = dir.path().join(".claude");
    fs::create_dir_all(&claude_dir).unwrap();
    fs::write(
        claude_dir.join("settings.json"),
        serde_json::json!({
            "env": {
                "ANTHROPIC_BASE_URL": alt_srv.base_url,
                "ANTHROPIC_AUTH_TOKEN": "sk-settings-live-token"
            }
        })
        .to_string(),
    )
    .unwrap();
    {
        let _env = IsolatedGatewayEnv::new(dir.path(), None);
        let outcome = discover_claude_gateway_outcome_for_client(true);
        let desktop = outcome
            .profile
            .expect("claude settings gateway should resolve when magpie is disabled");
        assert_eq!(desktop.base_url, alt_srv.base_url);
        assert_eq!(desktop.source, "claude-settings");
        assert_eq!(outcome.migration_hint, None);
        assert_eq!(magpie_srv.hits(), 0);

        let cli = discover_claude_code_gateway_uncached()
            .expect("claude code gateway should resolve when magpie is disabled");
        assert_eq!(cli.base_url, alt_srv.base_url);
        assert_eq!(cli.source, "claude-settings");
        assert_eq!(magpie_migration_notice(true), None);
    }

    // 2. `configLibrary` resolves by default and suppresses migration_hint.
    let cfg_lib_root = if cfg!(windows) {
        dir.path().join("Claude-3p").join("configLibrary")
    } else {
        dir.path()
            .join(".config")
            .join("Claude-3p")
            .join("configLibrary")
    };
    fs::create_dir_all(&cfg_lib_root).unwrap();
    fs::write(
        cfg_lib_root.join("_meta.json"),
        r#"{"appliedId":"prof-alt"}"#,
    )
    .unwrap();
    fs::write(
        cfg_lib_root.join("prof-alt.json"),
        serde_json::json!({
            "name": "AltProfile",
            "inferenceGatewayBaseUrl": alt_srv.base_url,
            "inferenceGatewayApiKey": "sk-config-library-token"
        })
        .to_string(),
    )
    .unwrap();
    {
        let _env = IsolatedGatewayEnv::new(dir.path(), None);
        let outcome = discover_claude_gateway_outcome_for_client(true);
        let desktop = outcome
            .profile
            .expect("configLibrary gateway should resolve when magpie is disabled");
        assert_eq!(desktop.base_url, alt_srv.base_url);
        assert!(desktop.source.starts_with("configLibrary:"));
        assert_eq!(outcome.migration_hint, None);
        assert_eq!(magpie_srv.hits(), 0);
    }

    // 3. Explicit process environment gateway resolves with highest priority and suppresses migration_hint.
    {
        let _env = IsolatedGatewayEnv::new(dir.path(), None);
        let _url = EnvVarGuard::set("ANTHROPIC_BASE_URL", Some(&alt_srv.base_url));
        let _tok = EnvVarGuard::set("ANTHROPIC_AUTH_TOKEN", Some("sk-env-live-token"));
        let outcome = discover_claude_gateway_outcome_for_client(true);
        let desktop = outcome
            .profile
            .expect("environment gateway should resolve when magpie is disabled");
        assert_eq!(desktop.base_url, alt_srv.base_url);
        assert_eq!(desktop.source, "environment");
        assert_eq!(outcome.migration_hint, None);
        assert_eq!(magpie_srv.hits(), 0);
    }
}

#[test]
fn discover_claude_gateway_outcome_for_client_wires_magpie_migration_hint_end_to_end() {
    let _env_lock = GATEWAY_TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let secret_key = "sk-magpie-e2e-never-leak-7c4d";

    // 1. Missing local Magpie config with disabled fallback -> no profile, no hint.
    let empty_dir = tempfile::tempdir().unwrap();
    {
        let _env = IsolatedGatewayEnv::new(empty_dir.path(), Some("1"));
        let outcome = discover_claude_gateway_outcome_for_client(true);
        assert_eq!(outcome.profile, None);
        assert_eq!(outcome.migration_hint, None);
    }

    // 2. Empty (0-byte) providers.json with disabled fallback -> no profile, no hint.
    let empty_magpie_dir = empty_dir.path().join(".config").join("magpie");
    fs::create_dir_all(&empty_magpie_dir).unwrap();
    fs::write(empty_magpie_dir.join("providers.json"), "").unwrap();
    {
        let _env = IsolatedGatewayEnv::new(empty_dir.path(), Some("1"));
        let outcome = discover_claude_gateway_outcome_for_client(true);
        assert_eq!(outcome.profile, None);
        assert_eq!(outcome.migration_hint, None);
    }

    // 3. Disabled fallback with local providers.json -> emits secret-free migration_hint, no probes.
    let dir = tempfile::tempdir().unwrap();
    let magpie_srv = StubGatewayServer::start("claude-sonnet-4-5");
    write_magpie_fixture(dir.path(), Some(&magpie_srv.base_url), secret_key);
    {
        let _env = IsolatedGatewayEnv::new(dir.path(), Some("1"));
        let outcome = discover_claude_gateway_outcome_for_client(true);
        assert_eq!(outcome.profile, None);
        let hint = outcome
            .migration_hint
            .as_deref()
            .expect("expected migration_hint when built-in Magpie discovery is disabled");
        assert_eq!(hint, MAGPIE_MIGRATION_HINT);
        assert!(!hint.contains(secret_key));
        assert_eq!(magpie_srv.hits(), 0);
    }

    // 4. On Unix, unreadable (chmod 000) providers.json still emits migration_hint via metadata only.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let unreadable_dir = tempfile::tempdir().unwrap();
        write_magpie_fixture(
            unreadable_dir.path(),
            Some(&magpie_srv.base_url),
            secret_key,
        );
        let providers_path = unreadable_dir
            .path()
            .join(".config")
            .join("magpie")
            .join("providers.json");
        fs::set_permissions(&providers_path, fs::Permissions::from_mode(0o000)).unwrap();
        let outcome = {
            let _env = IsolatedGatewayEnv::new(unreadable_dir.path(), Some("1"));
            discover_claude_gateway_outcome_for_client(true)
        };
        fs::set_permissions(&providers_path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(outcome.profile, None);
        assert_eq!(
            outcome.migration_hint.as_deref(),
            Some(MAGPIE_MIGRATION_HINT)
        );
        assert_eq!(magpie_srv.hits(), 0);
    }

    {
        let _env = IsolatedGatewayEnv::new(dir.path(), Some("0"));
        let outcome = discover_claude_gateway_outcome_for_client(true);
        let profile = outcome
            .profile
            .expect("explicit opt-in must restore the legacy Magpie fallback");
        assert_eq!(profile.base_url, magpie_srv.base_url);
        assert_eq!(profile.source, "magpie:LocalMagpie");
        assert_eq!(outcome.migration_hint, None);
    }

    // 6. Disabled fallback with non-Magpie configLibrary gateway -> resolves profile, no hint.
    let alt_srv = StubGatewayServer::start("claude-opus-4-6");
    let cfg_lib_root = if cfg!(windows) {
        dir.path().join("Claude-3p").join("configLibrary")
    } else {
        dir.path()
            .join(".config")
            .join("Claude-3p")
            .join("configLibrary")
    };
    fs::create_dir_all(&cfg_lib_root).unwrap();
    fs::write(cfg_lib_root.join("_meta.json"), r#"{"appliedId":"alt"}"#).unwrap();
    fs::write(
        cfg_lib_root.join("alt.json"),
        serde_json::json!({
            "name": "AltGateway",
            "inferenceGatewayBaseUrl": alt_srv.base_url,
            "inferenceGatewayApiKey": "sk-alt-gateway-key"
        })
        .to_string(),
    )
    .unwrap();
    {
        let _env = IsolatedGatewayEnv::new(dir.path(), Some("1"));
        let outcome = discover_claude_gateway_outcome_for_client(true);
        let profile = outcome
            .profile
            .expect("expected non-Magpie configLibrary profile");
        assert_eq!(profile.base_url, alt_srv.base_url);
        assert!(profile.source.starts_with("configLibrary:"));
        assert_eq!(outcome.migration_hint, None);
    }
}

fn sample_cached_profile(base_url: &str, source: &str) -> ClaudeGatewayProfile {
    ClaudeGatewayProfile::new(
        base_url,
        "sk-gateway-live",
        source,
        vec![ClaudeGatewayModel {
            name: "claude-sonnet-5".to_string(),
            label: None,
            supports_1m: true,
        }],
    )
}

#[test]
fn desktop_gateway_cache_hits_in_default_disabled_mode_and_preserves_migration_hint() {
    let cache = RwLock::new(None);
    let key = (BuiltinMagpieFallback::Disabled, 7);
    let t0 = Instant::now();
    let loads = AtomicUsize::new(0);

    // Negative outcome with migration_hint caches in default-disabled mode.
    let expected_negative = ClaudeGatewayDiscoveryOutcome {
        profile: None,
        migration_hint: Some(MAGPIE_MIGRATION_HINT.to_string()),
    };
    let first = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        key,
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            expected_negative.clone()
        },
    );
    let second = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        key,
        t0 + Duration::from_secs(5),
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: None,
            }
        },
    );
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(first, expected_negative);
    assert_eq!(second, expected_negative);

    // Positive outcome also caches in default-disabled mode and preserves profile.
    let positive_cache = RwLock::new(None);
    let positive_loads = AtomicUsize::new(0);
    let expected_positive = ClaudeGatewayDiscoveryOutcome {
        profile: Some(sample_cached_profile(
            "https://gateway.example/v1",
            "claude-settings",
        )),
        migration_hint: None,
    };
    let hit1 = discover_claude_desktop_gateway_outcome_cached(
        &positive_cache,
        key,
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            positive_loads.fetch_add(1, Ordering::SeqCst);
            expected_positive.clone()
        },
    );
    let hit2 = discover_claude_desktop_gateway_outcome_cached(
        &positive_cache,
        key,
        t0 + Duration::from_secs(9),
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            positive_loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: None,
            }
        },
    );
    assert_eq!(positive_loads.load(Ordering::SeqCst), 1);
    assert_eq!(hit1, expected_positive);
    assert_eq!(hit2, expected_positive);
}

#[test]
fn desktop_gateway_cache_misses_immediately_on_fallback_or_plugin_generation_change() {
    let cache = RwLock::new(None);
    let t0 = Instant::now();
    let loads = AtomicUsize::new(0);

    let initial = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        (BuiltinMagpieFallback::Disabled, 1),
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: Some(MAGPIE_MIGRATION_HINT.to_string()),
            }
        },
    );
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(
        initial.migration_hint.as_deref(),
        Some(MAGPIE_MIGRATION_HINT)
    );

    // Flipping BuiltinMagpieFallback misses immediately even at the same instant.
    let legacy_profile = sample_cached_profile(MAGPIE_LOCAL_FALLBACK_URL, "magpie:LocalDefault");
    let after_toggle = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        (BuiltinMagpieFallback::Enabled, 1),
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: Some(legacy_profile.clone()),
                migration_hint: None,
            }
        },
    );
    assert_eq!(loads.load(Ordering::SeqCst), 2);
    assert_eq!(after_toggle.profile, Some(legacy_profile));
    assert_eq!(after_toggle.migration_hint, None);

    // Bumping plugins::state_generation misses immediately even at the same instant.
    let after_plugin_bump = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        (BuiltinMagpieFallback::Enabled, 2),
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: None,
            }
        },
    );
    assert_eq!(loads.load(Ordering::SeqCst), 3);
    assert_eq!(after_plugin_bump.profile, None);
    assert_eq!(after_plugin_bump.migration_hint, None);
}

#[test]
fn desktop_gateway_cache_expires_after_ttl_and_clears_via_invalidate() {
    let cache = RwLock::new(None);
    let key = (BuiltinMagpieFallback::Disabled, 42);
    let t0 = Instant::now();
    let loads = AtomicUsize::new(0);

    let first = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        key,
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: Some(MAGPIE_MIGRATION_HINT.to_string()),
            }
        },
    );
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(first.migration_hint.as_deref(), Some(MAGPIE_MIGRATION_HINT));

    // At 10s (TTL boundary), cached entry is expired and loader runs again.
    let after_ttl = discover_claude_desktop_gateway_outcome_cached(
        &cache,
        key,
        t0 + DESKTOP_GATEWAY_CACHE_TTL,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: None,
            }
        },
    );
    assert_eq!(loads.load(Ordering::SeqCst), 2);
    assert_eq!(after_ttl.migration_hint, None);

    // Global CLAUDE_DESKTOP_GATEWAY_CACHE clears via invalidate_claude_gateway_cache().
    let _env_lock = GATEWAY_TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    invalidate_claude_gateway_cache();
    let global_loads = AtomicUsize::new(0);
    let live_key = current_desktop_gateway_cache_key();
    let _ = discover_claude_desktop_gateway_outcome_cached(
        &CLAUDE_DESKTOP_GATEWAY_CACHE,
        live_key,
        t0,
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            global_loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: Some(MAGPIE_MIGRATION_HINT.to_string()),
            }
        },
    );
    let _ = discover_claude_desktop_gateway_outcome_cached(
        &CLAUDE_DESKTOP_GATEWAY_CACHE,
        live_key,
        t0 + Duration::from_secs(1),
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            global_loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: None,
            }
        },
    );
    assert_eq!(global_loads.load(Ordering::SeqCst), 1);

    invalidate_claude_gateway_cache();
    let reloaded = discover_claude_desktop_gateway_outcome_cached(
        &CLAUDE_DESKTOP_GATEWAY_CACHE,
        live_key,
        t0 + Duration::from_secs(2),
        DESKTOP_GATEWAY_CACHE_TTL,
        || {
            global_loads.fetch_add(1, Ordering::SeqCst);
            ClaudeGatewayDiscoveryOutcome {
                profile: None,
                migration_hint: None,
            }
        },
    );
    assert_eq!(global_loads.load(Ordering::SeqCst), 2);
    assert_eq!(reloaded.migration_hint, None);
    invalidate_claude_gateway_cache();
}
