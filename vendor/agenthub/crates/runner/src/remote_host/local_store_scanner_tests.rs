use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

#[test]
fn structural_slice_digest_ignores_tokens_and_detects_status_change() {
    let base = vec![json!({
        "id": "antigravity_abc",
        "provider": "antigravity",
        "cwd": "/repo",
        "name": "Chat",
        "model": "gemini-3",
        "status": { "type": "running" },
        "prompt_tokens": 100,
        "last_activity_at_ms": 1000
    })];
    let token_tick = vec![json!({
        "id": "antigravity_abc",
        "provider": "antigravity",
        "cwd": "/repo",
        "name": "Chat",
        "model": "gemini-3",
        "status": { "type": "running" },
        "prompt_tokens": 999_999,
        "last_activity_at_ms": 9999
    })];
    let status_idle = vec![json!({
        "id": "antigravity_abc",
        "provider": "antigravity",
        "cwd": "/repo",
        "name": "Chat",
        "model": "gemini-3",
        "status": { "type": "idle" },
        "prompt_tokens": 999_999,
        "last_activity_at_ms": 9999
    })];
    assert_eq!(
        structural_slice_digest(&base),
        structural_slice_digest(&token_tick)
    );
    assert_ne!(
        structural_slice_digest(&base),
        structural_slice_digest(&status_idle)
    );
    let (_, encoded) = compress_sessions_with_digest(&base);
    assert_eq!(decompress_sessions(&encoded), base);
}

#[test]
fn plugins_slice_reuses_within_window_and_refreshes_on_force_gen_or_expiry() {
    let cache = Mutex::new(LocalStoreCache::default());
    let claude_calls = AtomicUsize::new(0);
    let plugin_calls = AtomicUsize::new(0);
    let plugin_gen = 7u64;

    let make_plugin_session = |status: &str| {
        vec![json!({
            "id": "demo_s1",
            "provider": "demo",
            "cwd": "/repo",
            "name": "Plugin Session",
            "status": { "type": status },
        })]
    };

    let make_inputs = |scan_fs_seq: u64, claude_seq: u64, pgen: u64| ScanPassInputs {
        scan_fs_seq,
        claude_seq,
        ag_seq: 1,
        plugin_state_gen: pgen,
        claude_watched: true,
        ag_watched: true,
        has_subs: true,
    };

    // 1. Initial pass populates all slices including plugins_slice.
    let outcome = run_scan_pass_once(
        &cache,
        make_inputs(1, 1, plugin_gen),
        || {
            claude_calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        },
        Vec::new,
        || {
            plugin_calls.fetch_add(1, Ordering::SeqCst);
            make_plugin_session("idle")
        },
    )
    .expect("first scan outcome");
    assert!(outcome.rescanned_any);
    assert_eq!(claude_calls.load(Ordering::SeqCst), 1);
    assert_eq!(plugin_calls.load(Ordering::SeqCst), 1);

    // 2. Unrelated Claude fs_seq change re-scans Claude but reuses plugins_slice.
    let outcome = run_scan_pass_once(
        &cache,
        make_inputs(2, 2, plugin_gen),
        || {
            claude_calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        },
        Vec::new,
        || {
            plugin_calls.fetch_add(1, Ordering::SeqCst);
            make_plugin_session("idle")
        },
    )
    .expect("second scan outcome");
    assert!(outcome.rescanned_any);
    assert_eq!(claude_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        plugin_calls.load(Ordering::SeqCst),
        1,
        "plugins_slice must be reused when force_all is false and state_generation is unchanged"
    );

    // 3. Same state_generation and no fs_seq change skips both Claude and plugins.
    let outcome = run_scan_pass_once(
        &cache,
        make_inputs(2, 2, plugin_gen),
        || {
            claude_calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        },
        Vec::new,
        || {
            plugin_calls.fetch_add(1, Ordering::SeqCst);
            make_plugin_session("idle")
        },
    )
    .expect("third scan outcome");
    assert!(!outcome.rescanned_any);
    assert_eq!(claude_calls.load(Ordering::SeqCst), 2);
    assert_eq!(plugin_calls.load(Ordering::SeqCst), 1);

    // 4. force_all immediately refreshes plugins_slice even with unchanged state_generation.
    cache.lock().unwrap().force_all = true;
    let outcome = run_scan_pass_once(
        &cache,
        make_inputs(2, 2, plugin_gen),
        || {
            claude_calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        },
        Vec::new,
        || {
            plugin_calls.fetch_add(1, Ordering::SeqCst);
            make_plugin_session("running")
        },
    )
    .expect("forced scan outcome");
    assert!(outcome.rescanned_any);
    assert!(outcome.sessions_changed);
    assert_eq!(plugin_calls.load(Ordering::SeqCst), 2);
    assert!(
        cache
            .lock()
            .unwrap()
            .plugins_slice
            .as_ref()
            .is_some_and(|s| s.has_running),
        "plugins_slice should record has_running = true"
    );

    // 5. state_generation change immediately refreshes plugins_slice.
    let outcome = run_scan_pass_once(
        &cache,
        make_inputs(2, 2, plugin_gen + 1),
        || {
            claude_calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        },
        Vec::new,
        || {
            plugin_calls.fetch_add(1, Ordering::SeqCst);
            make_plugin_session("running")
        },
    )
    .expect("gen-change scan outcome");
    assert!(outcome.rescanned_any);
    assert_eq!(plugin_calls.load(Ordering::SeqCst), 3);

    // 6. Active running slice expires after SCAN_RUNNING_RECHECK_WINDOW when subscribers are present.
    if let Some(slice) = cache.lock().unwrap().plugins_slice.as_mut() {
        slice.scanned_at = Instant::now()
            .checked_sub(SCAN_RUNNING_RECHECK_WINDOW + Duration::from_secs(1))
            .unwrap();
    }
    let outcome = run_scan_pass_once(
        &cache,
        make_inputs(2, 2, plugin_gen + 1),
        || {
            claude_calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        },
        Vec::new,
        || {
            plugin_calls.fetch_add(1, Ordering::SeqCst);
            make_plugin_session("idle")
        },
    )
    .expect("expired active scan outcome");
    assert!(outcome.rescanned_any);
    assert_eq!(plugin_calls.load(Ordering::SeqCst), 4);
}
