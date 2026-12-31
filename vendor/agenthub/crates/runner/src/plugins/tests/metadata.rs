use super::*;

fn write_gated_probe_plugin(
    src_dir: &Path,
    plugin_id: &str,
    prefix: &str,
    started_file: &Path,
    release_file: &Path,
) {
    fs::create_dir_all(src_dir).unwrap();
    let started_json = serde_json::to_string(&started_file.to_string_lossy().to_string()).unwrap();
    let release_json = serde_json::to_string(&release_file.to_string_lossy().to_string()).unwrap();
    let adapter = format!(
        r#"
import fs from "node:fs";
import readline from "node:readline";
const startedFile = {started_json};
const releaseFile = {release_json};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function out(obj) {{ process.stdout.write(JSON.stringify(obj) + "\n"); }}
rl.on("line", (line) => {{
  const t = line.trim();
  if (!t.startsWith("{{")) return;
  const msg = JSON.parse(t);
  const {{ id, method }} = msg;
  if (method === "initialize") {{
    out({{ jsonrpc: "2.0", id, result: {{ protocolVersion: "1.0", agentInfo: {{ name: "gated-acp", version: "1.0.0" }} }} }});
  }} else if (method === "agenthub/probe") {{
    fs.writeFileSync(startedFile, "started");
    const deadline = Date.now() + 5000;
    const poll = () => {{
      if (fs.existsSync(releaseFile) || Date.now() >= deadline) {{
        out({{ jsonrpc: "2.0", id, result: {{ available: true, binary_path: "node", version: "1.0.0" }} }});
      }} else {{
        setTimeout(poll, 15);
      }}
    }};
    poll();
  }} else if (id !== undefined) {{
    out({{ jsonrpc: "2.0", id, error: {{ code: -32601, message: "Method not found" }} }});
  }}
}});
"#
    );
    fs::write(src_dir.join("adapter.mjs"), adapter).unwrap();
    fs::write(
        src_dir.join("plugin.json"),
        serde_json::to_vec_pretty(&serde_json::json!({
            "schema_version": 1,
            "id": plugin_id,
            "name": plugin_id,
            "version": "1.0.0",
            "session_prefix": prefix,
            "runtime": { "protocol": "acp", "command": "node", "args": ["adapter.mjs"] },
            "capabilities": { "discover": true, "launch": true }
        }))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn query_plugin_metadata_skips_cache_write_when_generation_changes_on_disable_or_uninstall() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let manager = PluginManager::with_dir(state_dir);

    for (plugin_id, prefix, do_uninstall) in [
        ("race_disable", "rdis_", false),
        ("race_uninstall", "runi_", true),
    ] {
        let started = dir.path().join(format!("{plugin_id}.started"));
        let release = dir.path().join(format!("{plugin_id}.release"));
        let src = dir.path().join(format!("src_{plugin_id}"));
        write_gated_probe_plugin(&src, plugin_id, prefix, &started, &release);

        // Allow initial install probe to complete cleanly, then reset gates and cache.
        fs::write(&release, "go").unwrap();
        let rec = manager
            .install_plugin(plugin_id, Some(src.to_str().unwrap()), true)
            .unwrap();
        let _ = fs::remove_file(&started);
        let _ = fs::remove_file(&release);
        invalidate_runtime_cache(Some(plugin_id));

        let rec_for_probe = rec.clone();
        let probe_thread =
            std::thread::spawn(move || runtime::query_plugin_metadata(&rec_for_probe));

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !started.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        assert!(
            started.exists(),
            "in-flight probe for {plugin_id} did not start before timeout"
        );

        if do_uninstall {
            manager.uninstall_plugin(plugin_id).unwrap();
        } else {
            manager.toggle_plugin(plugin_id, Some(false)).unwrap();
        }

        fs::write(&release, "go").unwrap();
        let snap = probe_thread.join().unwrap();
        assert_eq!(
            snap.available,
            Some(true),
            "in-flight probe for {plugin_id} should still return its local snapshot"
        );
        assert!(
            runtime::cached_plugin_metadata(&rec).is_none(),
            "stale in-flight probe for {plugin_id} must not repopulate metadata_cache"
        );
    }
}

#[test]
fn uninstalled_plugin_does_not_resurrect_from_registry_cache_after_restart() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _registry = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let reg_path = write_test_plugin_bundle(dir.path(), "no_resurrect", "nres_");
    let state_dir = dir.path().join("runner-plugins");

    let manager = PluginManager::with_dir(state_dir.clone());
    manager.set_registry_url(Some(&reg_path)).unwrap();
    manager.install_plugin("no_resurrect", None, true).unwrap();

    let cache_path = state_dir.join("registry-cache.json");
    assert!(cache_path.exists(), "expected registry-cache.json to exist");
    let cache_raw = fs::read_to_string(&cache_path).unwrap();
    assert!(cache_raw.contains("no_resurrect"));

    manager.uninstall_plugin("no_resurrect").unwrap();
    assert!(!state_dir.join("installed").join("no_resurrect").exists());

    // Simulate Runner restart with a fresh PluginManager instance.
    let restarted = PluginManager::with_dir(state_dir.clone());
    assert!(restarted.get_installed("no_resurrect").is_none());
    assert!(!restarted.is_plugin_enabled("no_resurrect"));
    assert!(restarted.list_installed_enabled().is_empty());
    assert!(restarted.discover_all_sessions().is_empty());
    let (views, _) = restarted.list_local_plugins_view();
    let view = views
        .iter()
        .find(|v| v.id == "no_resurrect")
        .expect("registry cache entry remains visible as catalog item");
    assert!(!view.installed);
    assert!(!view.enabled);
    assert_eq!(view.runtime_status, "not_installed");

    // Even if a leftover directory exists on disk without a state.json entry, restart does not resurrect it.
    let stray_dir = state_dir.join("installed").join("no_resurrect");
    fs::create_dir_all(&stray_dir).unwrap();
    let restarted_again = PluginManager::with_dir(state_dir);
    assert!(restarted_again.get_installed("no_resurrect").is_none());
    assert!(!restarted_again.is_plugin_enabled("no_resurrect"));
    assert!(restarted_again.list_installed_enabled().is_empty());
}

fn write_discover_sessions_plugin(
    src_dir: &Path,
    plugin_id: &str,
    prefix: &str,
    sessions: serde_json::Value,
) {
    fs::create_dir_all(src_dir).unwrap();
    let sessions_json = serde_json::to_string(&sessions).unwrap();
    let adapter = format!(
        r#"
import readline from "node:readline";
const sessions = {sessions_json};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function out(obj) {{ process.stdout.write(JSON.stringify(obj) + "\n"); }}
rl.on("line", (line) => {{
  const t = line.trim();
  if (!t.startsWith("{{")) return;
  const msg = JSON.parse(t);
  const {{ id, method }} = msg;
  if (method === "initialize") {{
    out({{ jsonrpc: "2.0", id, result: {{ protocolVersion: "1.0", agentInfo: {{ name: "disc-acp", version: "1.0.0" }} }} }});
  }} else if (method === "agenthub/probe") {{
    out({{ jsonrpc: "2.0", id, result: {{ available: true, binary_path: "node", version: "1.0.0" }} }});
  }} else if (method === "agenthub/discover") {{
    out({{ jsonrpc: "2.0", id, result: {{ sessions }} }});
  }} else if (id !== undefined) {{
    out({{ jsonrpc: "2.0", id, error: {{ code: -32601, message: "Method not found" }} }});
  }}
}});
"#
    );
    fs::write(src_dir.join("adapter.mjs"), adapter).unwrap();
    fs::write(
        src_dir.join("plugin.json"),
        serde_json::to_vec_pretty(&serde_json::json!({
            "schema_version": 1,
            "id": plugin_id,
            "name": plugin_id,
            "version": "1.0.0",
            "session_prefix": prefix,
            "runtime": { "protocol": "acp", "command": "node", "args": ["adapter.mjs"] },
            "capabilities": { "discover": true, "launch": true, "resume": true }
        }))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn set_allowed_workspaces_invalidates_runtime_metadata_cache() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let allowed_dir = dir.path().join("allowed_ws");
    fs::create_dir_all(&allowed_dir).unwrap();

    let src = dir.path().join("src_ws_cache");
    write_discover_sessions_plugin(
        &src,
        "ws_cache",
        "wsc_",
        serde_json::json!([
            { "id": "s1", "cwd": allowed_dir.to_string_lossy() }
        ]),
    );

    let manager = PluginManager::with_dir(dir.path().join("state"));
    let rec = manager
        .install_plugin("ws_cache", Some(src.to_str().unwrap()), true)
        .unwrap();
    let _ = runtime::query_plugin_metadata(&rec);
    assert!(
        runtime::cached_plugin_metadata(&rec).is_some(),
        "metadata snapshot should be cached before set_allowed_workspaces"
    );

    let gen_before = state_generation();
    let wake_before = crate::remote_host::wake::sequence();
    let updated = manager
        .set_allowed_workspaces("ws_cache", [allowed_dir.to_str().unwrap()])
        .unwrap();
    assert!(state_generation() > gen_before);
    assert!(crate::remote_host::wake::sequence() > wake_before);
    assert!(
        runtime::cached_plugin_metadata(&updated).is_none(),
        "set_allowed_workspaces must invalidate cached runtime metadata"
    );
}

#[test]
fn discover_filters_forbidden_out_of_scope_and_invalid_cwd_sessions() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let allowed_root = dir.path().join("allowed_root");
    let allowed_sub = allowed_root.join("project");
    let outside_dir = dir.path().join("outside");
    let forbidden_ssh = allowed_root.join(".ssh");
    fs::create_dir_all(&allowed_sub).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::create_dir_all(&forbidden_ssh).unwrap();

    let src = dir.path().join("src_disc_scope");
    write_discover_sessions_plugin(
        &src,
        "disc_scope",
        "dsc_",
        serde_json::json!([
            { "id": "in_scope", "cwd": allowed_sub.to_string_lossy() },
            { "id": "ws_path_in_scope", "workspace_path": allowed_root.to_string_lossy() },
            { "id": "outside", "cwd": outside_dir.to_string_lossy() },
            { "id": "forbidden_ssh", "cwd": forbidden_ssh.to_string_lossy() },
            { "id": "forbidden_root", "cwd": "/" },
            { "id": "missing_cwd" },
            { "id": "empty_cwd", "cwd": "" },
            { "id": "dot_cwd", "cwd": "." }
        ]),
    );

    let manager = PluginManager::with_dir(dir.path().join("state"));
    manager
        .install_plugin("disc_scope", Some(src.to_str().unwrap()), true)
        .unwrap();

    // Unscoped plugin drops globally forbidden directories while keeping backward-compatible sessions.
    let unscoped_ids: Vec<String> = manager
        .discover_all_sessions()
        .into_iter()
        .filter_map(|s| {
            s.get("id")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert!(unscoped_ids.contains(&"dsc_in_scope".to_string()));
    assert!(unscoped_ids.contains(&"dsc_ws_path_in_scope".to_string()));
    assert!(unscoped_ids.contains(&"dsc_outside".to_string()));
    assert!(unscoped_ids.contains(&"dsc_missing_cwd".to_string()));
    assert!(unscoped_ids.contains(&"dsc_empty_cwd".to_string()));
    assert!(unscoped_ids.contains(&"dsc_dot_cwd".to_string()));
    assert!(!unscoped_ids.contains(&"dsc_forbidden_ssh".to_string()));
    assert!(!unscoped_ids.contains(&"dsc_forbidden_root".to_string()));

    // Narrowing allowed_workspaces invalidates cache and drops out-of-scope, forbidden, and missing/empty/'.' cwds.
    manager
        .set_allowed_workspaces("disc_scope", [allowed_root.to_str().unwrap()])
        .unwrap();
    let scoped_ids: Vec<String> = manager
        .discover_all_sessions()
        .into_iter()
        .filter_map(|s| {
            s.get("id")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert_eq!(
        scoped_ids,
        vec![
            "dsc_in_scope".to_string(),
            "dsc_ws_path_in_scope".to_string()
        ]
    );
}

fn write_counting_plugin(
    src_dir: &Path,
    plugin_id: &str,
    prefix: &str,
    spawn_log: &Path,
    delay_ms: u64,
    release_file: Option<&Path>,
) {
    fs::create_dir_all(src_dir).unwrap();
    let spawn_log_json = serde_json::to_string(&spawn_log.to_string_lossy().to_string()).unwrap();
    let release_json = match release_file {
        Some(p) => serde_json::to_string(&p.to_string_lossy().to_string()).unwrap(),
        None => "null".to_string(),
    };
    let adapter = format!(
        r#"
import fs from "node:fs";
import readline from "node:readline";
const spawnLog = {spawn_log_json};
const releaseFile = {release_json};
const delayMs = {delay_ms};
const pluginId = {plugin_id_json};
fs.appendFileSync(spawnLog, "spawn\n");
const spawnCount = fs.readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length;
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function out(obj) {{ process.stdout.write(JSON.stringify(obj) + "\n"); }}
function afterReady(fn) {{
  const start = Date.now();
  const check = () => {{
    const elapsedOk = Date.now() - start >= delayMs;
    const gateOk = !releaseFile || fs.existsSync(releaseFile) || (Date.now() - start >= 5000);
    if (elapsedOk && gateOk) fn();
    else setTimeout(check, 15);
  }};
  check();
}}
rl.on("line", (line) => {{
  const t = line.trim();
  if (!t.startsWith("{{")) return;
  const msg = JSON.parse(t);
  const {{ id, method }} = msg;
  if (method === "initialize") {{
    out({{ jsonrpc: "2.0", id, result: {{ protocolVersion: "1.0", agentInfo: {{ name: pluginId, version: "1.0.0" }} }} }});
  }} else if (method === "agenthub/probe") {{
    afterReady(() => {{
      out({{ jsonrpc: "2.0", id, result: {{ available: true, binary_path: "node", version: `1.0.${{spawnCount}}` }} }});
    }});
  }} else if (method === "agenthub/discover") {{
    out({{ jsonrpc: "2.0", id, result: {{ sessions: [{{ id: `${{pluginId}}_s${{spawnCount}}`, cwd: "/tmp", title: `${{pluginId}} session` }}] }} }});
  }} else if (method === "agenthub/models") {{
    out({{ jsonrpc: "2.0", id, result: {{ models: [{{ id: `${{pluginId}}-m1`, name: `${{pluginId}}-m1`, display_name: `${{pluginId}} M1` }}] }} }});
  }} else if (id !== undefined) {{
    out({{ jsonrpc: "2.0", id, error: {{ code: -32601, message: "Method not found" }} }});
  }}
}});
"#,
        plugin_id_json = serde_json::to_string(plugin_id).unwrap()
    );
    fs::write(src_dir.join("adapter.mjs"), adapter).unwrap();
    fs::write(
        src_dir.join("plugin.json"),
        serde_json::to_vec_pretty(&serde_json::json!({
            "schema_version": 1,
            "id": plugin_id,
            "name": plugin_id,
            "version": "1.0.0",
            "session_prefix": prefix,
            "runtime": { "protocol": "acp", "command": "node", "args": ["adapter.mjs"] },
            "capabilities": { "discover": true, "launch": true, "models": true }
        }))
        .unwrap(),
    )
    .unwrap();
}

fn count_spawn_lines(spawn_log: &Path) -> usize {
    fs::read_to_string(spawn_log)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count()
}

#[test]
fn query_plugin_metadata_single_flight_deduplicates_concurrent_callers() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let spawn_log = dir.path().join("sf.spawns");
    let release = dir.path().join("sf.release");
    let src = dir.path().join("src_sf");
    write_counting_plugin(&src, "sf_plugin", "sfg_", &spawn_log, 40, Some(&release));

    // Allow initial install probe to complete, then reset spawn log and cache.
    fs::write(&release, "go").unwrap();
    let manager = PluginManager::with_dir(dir.path().join("state"));
    let rec = manager
        .install_plugin("sf_plugin", Some(src.to_str().unwrap()), true)
        .unwrap();
    let _ = fs::remove_file(&spawn_log);
    let _ = fs::remove_file(&release);
    invalidate_runtime_cache(Some("sf_plugin"));

    // 4 concurrent callers on a cold cache should spawn only 1 plugin process.
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let rec_c = rec.clone();
        let b = std::sync::Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            runtime::query_plugin_metadata(&rec_c)
        }));
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while count_spawn_lines(&spawn_log) == 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    std::thread::sleep(std::time::Duration::from_millis(80));
    assert_eq!(
        count_spawn_lines(&spawn_log),
        1,
        "concurrent cold-miss callers must share a single in-flight spawn"
    );
    fs::write(&release, "go").unwrap();

    let snaps: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(count_spawn_lines(&spawn_log), 1);
    for snap in &snaps {
        assert_eq!(snap.available, Some(true));
        assert_eq!(snap.version.as_deref(), Some("1.0.1"));
        assert_eq!(snap.fetched_at, snaps[0].fetched_at);
    }

    // Now test forced single-flight refresh on an expired cache entry.
    let _ = fs::remove_file(&release);
    runtime::expire_cached_metadata_for_test("sf_plugin");
    let barrier2 = std::sync::Arc::new(std::sync::Barrier::new(3));
    let mut handles2 = Vec::new();
    for _ in 0..3 {
        let rec_c = rec.clone();
        let b = std::sync::Arc::clone(&barrier2);
        handles2.push(std::thread::spawn(move || {
            b.wait();
            runtime::query_plugin_metadata_fresh(&rec_c)
        }));
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while count_spawn_lines(&spawn_log) < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    std::thread::sleep(std::time::Duration::from_millis(80));
    assert_eq!(
        count_spawn_lines(&spawn_log),
        2,
        "concurrent forced refreshes on expired cache must spawn only once"
    );
    fs::write(&release, "go").unwrap();

    let snaps2: Vec<_> = handles2.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(count_spawn_lines(&spawn_log), 2);
    for snap in &snaps2 {
        assert_eq!(snap.available, Some(true));
        assert_eq!(snap.version.as_deref(), Some("1.0.2"));
        assert_eq!(snap.fetched_at, snaps2[0].fetched_at);
    }
}

#[test]
fn query_plugin_metadata_stale_while_revalidate_returns_immediately_with_single_bg_refresh() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let spawn_log = dir.path().join("swr.spawns");
    let release = dir.path().join("swr.release");
    let src = dir.path().join("src_swr");
    write_counting_plugin(&src, "swr_plugin", "swr_", &spawn_log, 20, Some(&release));

    fs::write(&release, "go").unwrap();
    let manager = PluginManager::with_dir(dir.path().join("state"));
    let rec = manager
        .install_plugin("swr_plugin", Some(src.to_str().unwrap()), true)
        .unwrap();
    let _ = fs::remove_file(&spawn_log);
    invalidate_runtime_cache(Some("swr_plugin"));

    // Populate initial snapshot (spawn #1 -> version 1.0.1).
    let initial = runtime::query_plugin_metadata(&rec);
    assert_eq!(initial.version.as_deref(), Some("1.0.1"));
    assert_eq!(count_spawn_lines(&spawn_log), 1);

    // Expire cache entry and gate the background refresh.
    let _ = fs::remove_file(&release);
    runtime::expire_cached_metadata_for_test("swr_plugin");

    // 4 concurrent non-forced callers should return the prior snapshot immediately
    // while triggering only 1 background refresh.
    let started = std::time::Instant::now();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let rec_c = rec.clone();
        let b = std::sync::Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            runtime::query_plugin_metadata(&rec_c)
        }));
    }
    let snaps: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert!(
        started.elapsed() < std::time::Duration::from_secs(1),
        "stale-while-revalidate must return immediately without waiting for background refresh"
    );
    for snap in &snaps {
        assert_eq!(snap.version.as_deref(), Some("1.0.1"));
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while count_spawn_lines(&spawn_log) < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    std::thread::sleep(std::time::Duration::from_millis(80));
    assert_eq!(
        count_spawn_lines(&spawn_log),
        2,
        "expired cache SWR should trigger exactly one background spawn"
    );

    // Release background refresh and wait for cache update to version 1.0.2.
    fs::write(&release, "go").unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while runtime::cached_plugin_metadata(&rec)
        .and_then(|s| s.version)
        .as_deref()
        != Some("1.0.2")
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(
        runtime::cached_plugin_metadata(&rec)
            .and_then(|s| s.version)
            .as_deref(),
        Some("1.0.2")
    );
    assert_eq!(count_spawn_lines(&spawn_log), 2);
}

#[test]
fn stale_batch_limits_background_probes_and_refreshes_every_plugin() {
    let _env_lock = PLUGIN_ENV_LOCK
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let manager = PluginManager::with_dir(dir.path().join("state"));
    let release = dir.path().join("refresh.ready");
    fs::write(&release, "go").unwrap();
    let mut records = Vec::new();
    let mut logs = Vec::new();
    for index in 0..6 {
        let id = format!("stale_{index}");
        let source = dir.path().join(&id);
        let log = dir.path().join(format!("{id}.spawns"));
        write_counting_plugin(&source, &id, &format!("{id}_"), &log, 0, Some(&release));
        let record = manager
            .install_plugin(&id, Some(source.to_str().unwrap()), true)
            .unwrap();
        let _ = fs::remove_file(&log);
        invalidate_runtime_cache(Some(&id));
        records.push(record);
        logs.push(log);
    }
    let initial = runtime::query_plugins_metadata_batch(&records);
    fs::remove_file(&release).unwrap();
    for record in &records {
        runtime::expire_cached_metadata_for_test(&record.id);
    }
    let stale = runtime::query_plugins_metadata_batch(&records);
    for (prior, current) in initial.iter().zip(stale) {
        assert_eq!(current.version, prior.version);
    }
    let started = || {
        logs.iter()
            .filter(|path| count_spawn_lines(path) > 1)
            .count()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    while started() < 4 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    std::thread::sleep(std::time::Duration::from_millis(400));
    let blocked = started();
    fs::write(&release, "go").unwrap();
    let refreshed = || {
        records.iter().all(|record| {
            runtime::cached_plugin_metadata(record)
                .is_some_and(|snapshot| snapshot.version.as_deref() == Some("1.0.2"))
        })
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !refreshed() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(blocked, 4);
    assert!(refreshed());
    assert!(logs.iter().all(|path| count_spawn_lines(path) == 2));
}

#[test]
fn parallel_batch_discovery_runs_concurrently_and_preserves_deterministic_order() {
    let _env_lock = PLUGIN_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = EnvVarGuard::set("AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY", Some("1"));
    let dir = tempfile::tempdir().unwrap();
    let manager = PluginManager::with_dir(dir.path().join("state"));

    let specs = [
        ("par_a", "paa_", 450u64),
        ("par_b", "pab_", 350u64),
        ("par_c", "pac_", 350u64),
        ("par_d", "pad_", 350u64),
    ];
    for (id, prefix, delay_ms) in specs {
        let src = dir.path().join(format!("src_{id}"));
        let log = dir.path().join(format!("{id}.spawns"));
        write_counting_plugin(&src, id, prefix, &log, delay_ms, None);
        manager
            .install_plugin(id, Some(src.to_str().unwrap()), true)
            .unwrap();
    }
    invalidate_runtime_cache(None);

    let start = std::time::Instant::now();
    let sessions = manager.discover_all_sessions();
    let elapsed = start.elapsed();

    // Serial execution would be >= 1500ms plus 4x Node startup; parallel-4 stays well below serial sum.
    assert!(
        elapsed < std::time::Duration::from_millis(1300),
        "expected parallel discovery near slowest plugin (450ms), took {:?}",
        elapsed
    );

    let session_ids: Vec<String> = sessions
        .iter()
        .filter_map(|s| {
            s.get("id")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert_eq!(
        session_ids,
        vec![
            "paa_par_a_s2".to_string(),
            "pab_par_b_s2".to_string(),
            "pac_par_c_s2".to_string(),
            "pad_par_d_s2".to_string(),
        ]
    );

    let model_plugin_ids: Vec<String> = manager
        .collect_all_models()
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(
        model_plugin_ids,
        vec![
            "par_a".to_string(),
            "par_b".to_string(),
            "par_c".to_string(),
            "par_d".to_string(),
        ]
    );

    invalidate_runtime_cache(None);
    let view_start = std::time::Instant::now();
    let state = manager.store.load_state();
    let views = manager.build_plugins_view(state, None, "", true);
    let view_elapsed = view_start.elapsed();
    assert!(
        view_elapsed < std::time::Duration::from_millis(1300),
        "expected parallel build_plugins_view near slowest plugin (450ms), took {:?}",
        view_elapsed
    );
    let view_ids: Vec<String> = views
        .iter()
        .filter(|v| v.installed)
        .map(|v| v.id.clone())
        .collect();
    assert_eq!(
        view_ids,
        vec![
            "par_a".to_string(),
            "par_b".to_string(),
            "par_c".to_string(),
            "par_d".to_string(),
        ]
    );
    assert!(views.iter().all(|v| v.available == Some(true)));
}
