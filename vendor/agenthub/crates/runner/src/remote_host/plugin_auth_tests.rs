use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use super::plugin_auth::PluginAuthPolicy;
use super::*;
use crate::plugins::{
    InstalledPluginRecord, PluginCapabilities, PluginManager, PluginManifest, PluginRuntimeSpec,
};

struct SyntheticPolicy {
    enabled: HashMap<String, InstalledPluginRecord>,
}

impl SyntheticPolicy {
    fn new(records: Vec<InstalledPluginRecord>) -> Self {
        let enabled = records.into_iter().map(|r| (r.id.clone(), r)).collect();
        Self { enabled }
    }
}

impl PluginAuthPolicy for SyntheticPolicy {
    fn resolve_enabled_plugin(&self, plugin_id: &str) -> Option<InstalledPluginRecord> {
        self.enabled.get(plugin_id).cloned()
    }
}

fn synthetic_record(id: &str, capabilities: PluginCapabilities) -> InstalledPluginRecord {
    InstalledPluginRecord {
        id: id.to_string(),
        version: "1.0.0".to_string(),
        enabled: true,
        install_dir: ".".to_string(),
        installed_at: "2026-01-01T00:00:00Z".to_string(),
        source_url: None,
        runtime_status: "ready".to_string(),
        error: None,
        allowed_workspaces: Vec::new(),
        manifest: PluginManifest {
            schema_version: 1,
            id: id.to_string(),
            name: format!("Synthetic {id}"),
            display_name: None,
            version: "1.0.0".to_string(),
            category: "agent".to_string(),
            description: "Synthetic test plugin".to_string(),
            author: None,
            license: None,
            homepage: None,
            min_runner_version: None,
            session_prefix: Some(format!("{id}_")),
            session_prefixes: Vec::new(),
            icon: None,
            aliases: Vec::new(),
            capabilities,
            runtime: PluginRuntimeSpec {
                protocol: "acp".to_string(),
                command: "node".to_string(),
                args: Vec::new(),
                binary_hints: Vec::new(),
                env: Default::default(),
            },
        },
    }
}

fn spawn_synthetic_acp_server(dir: &Path, emit_permission: bool) -> (AcpAppServer, PathBuf) {
    let script_path = dir.join("mock_acp.mjs");
    let log_path = dir.join("received_responses.jsonl");
    let emit_flag = if emit_permission { "true" } else { "false" };
    let script = format!(
        r#"
import fs from "node:fs";
import readline from "node:readline";
const logPath = {log_path_json};
const emitPermission = {emit_flag};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function out(obj) {{ process.stdout.write(JSON.stringify(obj) + "\n"); }}
rl.on("line", (line) => {{
  const t = line.trim();
  if (!t.startsWith("{{")) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {{
    out({{ jsonrpc: "2.0", id: msg.id, result: {{ protocolVersion: 1, agentInfo: {{ name: "mock-acp", version: "1.0.0" }} }} }});
    if (emitPermission) {{
      out({{
        jsonrpc: "2.0",
        id: "perm_cmd_1",
        method: "session/request_permission",
        params: {{
          sessionId: "sess_1",
          toolCall: {{ kind: "execute", title: "Run shell", rawInput: {{ command: "echo hi" }} }},
          options: [
            {{ optionId: "allow_once", kind: "allow_once" }},
            {{ optionId: "reject_once", kind: "reject_once" }}
          ]
        }}
      }});
      out({{
        jsonrpc: "2.0",
        id: "perm_file_2",
        method: "session/request_permission",
        params: {{
          sessionId: "sess_1",
          toolCall: {{ kind: "edit", title: "Edit file", rawInput: {{ file_path: "a.txt", content: "hi" }} }},
          options: [
            {{ optionId: "allow_once", kind: "allow_once" }},
            {{ optionId: "reject_once", kind: "reject_once" }}
          ]
        }}
      }});
    }}
  }} else if (msg.method === "session/prompt") {{
    out({{ jsonrpc: "2.0", id: msg.id, result: {{ stopReason: "end_turn" }} }});
  }} else if (msg.id !== undefined && msg.method === undefined) {{
    fs.appendFileSync(logPath, JSON.stringify(msg) + "\n");
  }}
}});
"#,
        log_path_json = serde_json::to_string(&log_path.to_string_lossy().to_string()).unwrap(),
    );
    fs::write(&script_path, script).unwrap();
    let args = vec![script_path.to_string_lossy().to_string()];
    let server = AcpAppServer::start("node", &args, Duration::from_secs(10))
        .expect("spawn synthetic mock ACP server");
    (server, log_path)
}

fn wait_for_log_lines(log_path: &Path, expected: usize) -> Vec<Value> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(raw) = fs::read_to_string(log_path) {
            let parsed: Vec<Value> = raw
                .lines()
                .filter(|l| !l.trim().is_empty())
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            if parsed.len() >= expected {
                return parsed;
            }
        }
        if Instant::now() >= deadline {
            panic!("timed out waiting for {expected} lines in {:?}", log_path);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn install_synthetic_plugin_in_manager(root: &Path, plugin_id: &str) -> PluginManager {
    let local_src = root.join("src").join(plugin_id);
    fs::create_dir_all(&local_src).unwrap();
    let manifest = json!({
        "schema_version": 1,
        "id": plugin_id,
        "name": "Local Synthetic Plugin",
        "version": "1.0.0",
        "session_prefix": format!("{plugin_id}_"),
        "runtime": {
            "protocol": "acp",
            "command": "node",
            "args": ["adapter.mjs"]
        },
        "capabilities": {
            "discover": false,
            "launch": true,
            "resume": true,
            "models": false,
            "history": false,
            "approvals": false
        }
    });
    fs::write(
        local_src.join("plugin.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(local_src.join("adapter.mjs"), b"").unwrap();

    let manager = PluginManager::with_dir(root.join("plugins_store"));
    manager
        .install_plugin(plugin_id, Some(&local_src.to_string_lossy()), true)
        .expect("install synthetic plugin");
    manager
}

#[test]
fn toggle_disable_and_uninstall_bump_generation_and_wake_runner() {
    let _env_lock = crate::TEST_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _allow_insecure = crate::plugins::tests::EnvVarGuard::set(
        "AGENTHUB_ALLOW_INSECURE_PLUGIN_REGISTRY",
        Some("1"),
    );
    let tmp = tempfile::tempdir().unwrap();
    let manager = install_synthetic_plugin_in_manager(tmp.path(), "synth_wake");

    let gen_before_disable = crate::plugins::state_generation();
    let seq_before_disable = super::wake::sequence();
    let rec = manager
        .toggle_plugin("synth_wake", Some(false))
        .expect("disable plugin");
    assert!(!rec.enabled);
    assert!(crate::plugins::state_generation() > gen_before_disable);
    assert!(super::wake::sequence() > seq_before_disable);

    let gen_before_uninstall = crate::plugins::state_generation();
    let seq_before_uninstall = super::wake::sequence();
    manager
        .uninstall_plugin("synth_wake")
        .expect("uninstall plugin");
    assert!(crate::plugins::state_generation() > gen_before_uninstall);
    assert!(super::wake::sequence() > seq_before_uninstall);
}

#[test]
fn revocation_sweep_terminates_owned_acp_sessions_on_generation_advance() {
    let tmp = tempfile::tempdir().unwrap();
    let (server, _log) = spawn_synthetic_acp_server(tmp.path(), false);

    let mut transport = MultiProviderTransport::new(None);
    transport
        .acp_servers
        .insert("revoked_sess_1".to_string(), server);
    transport
        .acp_session_plugins
        .insert("revoked_sess_1".to_string(), "revoked_plugin".to_string());
    transport
        .acp_active_turns
        .insert("revoked_sess_1".to_string(), "turn_1".to_string());
    transport
        .acp_pending_requests
        .insert("req_1".to_string(), "revoked_sess_1".to_string());

    // Simulate a state_generation bump from disabling/uninstalling a plugin.
    let before_sweep = crate::plugins::state_generation();
    transport.last_plugin_state_gen = before_sweep.saturating_sub(1);

    let mut events = Vec::new();
    let swept = transport.sweep_revoked_plugin_sessions_if_stale(&mut events);
    assert_eq!(swept, 1);
    assert!(
        (before_sweep..=crate::plugins::state_generation())
            .contains(&transport.last_plugin_state_gen)
    );
    assert!(!transport.acp_servers.contains_key("revoked_sess_1"));
    assert!(!transport.acp_session_plugins.contains_key("revoked_sess_1"));
    assert!(!transport.acp_active_turns.contains_key("revoked_sess_1"));
    assert!(!transport.acp_pending_requests.contains_key("req_1"));
    assert!(
        events
            .iter()
            .any(|e| e["method"] == "serverRequest/resolved")
    );
    assert!(events.iter().any(|e| e["method"] == "error"));
    assert!(events.iter().any(|e| e["method"] == "turn/completed"));
}

#[test]
fn acp_respond_rejects_disabled_or_unapproved_plugin_without_writing_to_subprocess() {
    let tmp = tempfile::tempdir().unwrap();
    let (server, log_path) = spawn_synthetic_acp_server(tmp.path(), false);

    let mut transport = MultiProviderTransport::new(None);
    transport
        .acp_servers
        .insert("p1_sess_1".to_string(), server);
    transport
        .acp_session_plugins
        .insert("p1_sess_1".to_string(), "p1".to_string());
    transport
        .acp_active_turns
        .insert("p1_sess_1".to_string(), "turn_1".to_string());
    transport
        .acp_pending_requests
        .insert("perm_1".to_string(), "p1_sess_1".to_string());

    // Empty policy simulates disabled/uninstalled plugin.
    let disabled_policy = SyntheticPolicy::new(vec![]);
    let err = transport
        .handle_acp_respond_with_policy(
            json!("acp_req_perm_1"),
            "perm_1".to_string(),
            json!({ "decision": "accept" }),
            &disabled_policy,
        )
        .expect_err("disabled plugin approval must fail closed");
    assert_eq!(err.code, "plugin_disabled");
    assert!(!transport.acp_pending_requests.contains_key("perm_1"));
    assert!(!transport.acp_servers.contains_key("p1_sess_1"));
    assert!(!transport.acp_session_plugins.contains_key("p1_sess_1"));
    assert!(!log_path.exists(), "subprocess must never receive approval");

    // Enabled plugin without capabilities.approvals must also fail closed.
    let (server2, log_path2) = spawn_synthetic_acp_server(tmp.path(), false);
    transport
        .acp_servers
        .insert("p2_sess_1".to_string(), server2);
    transport
        .acp_session_plugins
        .insert("p2_sess_1".to_string(), "p2".to_string());
    transport
        .acp_pending_requests
        .insert("perm_2".to_string(), "p2_sess_1".to_string());
    let no_approvals_policy = SyntheticPolicy::new(vec![synthetic_record(
        "p2",
        PluginCapabilities {
            approvals: false,
            ..Default::default()
        },
    )]);
    let err2 = transport
        .handle_acp_respond_with_policy(
            json!("acp_req_perm_2"),
            "perm_2".to_string(),
            json!({ "decision": "accept" }),
            &no_approvals_policy,
        )
        .expect_err("plugin without approvals capability must fail closed");
    assert_eq!(err2.code, "plugin_approvals_unsupported");
    assert!(!transport.acp_pending_requests.contains_key("perm_2"));
    assert!(!transport.acp_servers.contains_key("p2_sess_1"));
    assert!(
        !log_path2.exists(),
        "subprocess must never receive approval"
    );
}

#[test]
fn drain_auto_declines_permission_requests_when_approvals_capability_is_false() {
    let tmp = tempfile::tempdir().unwrap();
    let (server, log_path) = spawn_synthetic_acp_server(tmp.path(), true);

    let mut transport = MultiProviderTransport::new(None);
    transport
        .acp_servers
        .insert("noapp_sess_1".to_string(), server);
    transport
        .acp_session_plugins
        .insert("noapp_sess_1".to_string(), "noapp".to_string());

    let policy = SyntheticPolicy::new(vec![synthetic_record(
        "noapp",
        PluginCapabilities {
            approvals: false,
            ..Default::default()
        },
    )]);

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut all_msgs = Vec::new();
    while Instant::now() < deadline {
        transport.drain_acp_servers_with_policy(&policy, &mut all_msgs);
        if let Ok(raw) = fs::read_to_string(&log_path)
            && raw.lines().filter(|l| !l.trim().is_empty()).count() >= 2
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let received = wait_for_log_lines(&log_path, 2);
    assert_eq!(received.len(), 2);
    for resp in &received {
        assert_eq!(resp["result"]["outcome"]["outcome"], "selected");
        assert_eq!(resp["result"]["outcome"]["optionId"], "reject_once");
    }
    assert!(
        !all_msgs.iter().any(|m| {
            matches!(
                m.get("method").and_then(Value::as_str),
                Some("item/commandExecution/requestApproval" | "item/fileChange/requestApproval")
            )
        }),
        "approval prompts must never be forwarded when capabilities.approvals is false"
    );
    assert!(!transport.acp_pending_requests.contains_key("perm_cmd_1"));
    assert!(!transport.acp_pending_requests.contains_key("perm_file_2"));
}

#[test]
fn drain_and_respond_forward_approvals_when_approvals_capability_is_true() {
    let tmp = tempfile::tempdir().unwrap();
    let (server, log_path) = spawn_synthetic_acp_server(tmp.path(), true);

    let mut transport = MultiProviderTransport::new(None);
    transport
        .acp_servers
        .insert("app_sess_1".to_string(), server);
    transport
        .acp_session_plugins
        .insert("app_sess_1".to_string(), "app".to_string());

    let policy = SyntheticPolicy::new(vec![synthetic_record(
        "app",
        PluginCapabilities {
            approvals: true,
            ..Default::default()
        },
    )]);

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut forwarded = Vec::new();
    while Instant::now() < deadline && forwarded.len() < 2 {
        transport.drain_acp_servers_with_policy(&policy, &mut forwarded);
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(forwarded.len(), 2);
    assert!(transport.acp_pending_requests.contains_key("perm_cmd_1"));

    transport
        .handle_acp_respond_with_policy(
            json!("acp_req_perm_cmd_1"),
            "perm_cmd_1".to_string(),
            json!({ "decision": "accept" }),
            &policy,
        )
        .expect("enabled plugin with approvals capability must accept response");

    let received = wait_for_log_lines(&log_path, 1);
    assert_eq!(received[0]["id"], "perm_cmd_1");
    assert_eq!(received[0]["result"]["outcome"]["optionId"], "allow_once");
}

#[test]
fn plugin_requests_enforce_resume_capability_and_forbidden_workspaces() {
    let tmp = tempfile::tempdir().unwrap();
    let valid_dir = tmp.path().join("workspace");
    fs::create_dir_all(&valid_dir).unwrap();
    let valid_cwd = valid_dir.to_string_lossy().to_string();

    let no_resume_rec = synthetic_record(
        "nores",
        PluginCapabilities {
            launch: true,
            resume: false,
            ..Default::default()
        },
    );
    let policy = SyntheticPolicy::new(vec![no_resume_rec.clone()]);
    let mut transport = MultiProviderTransport::new(None);

    // Lazy turn/start with no running ACP server must be rejected when capabilities.resume is false.
    let err = transport
        .handle_plugin_request_for_record(
            no_resume_rec.clone(),
            "turn/start",
            json!({
                "threadId": "nores_sess_1",
                "cwd": valid_cwd,
                "input": [{ "type": "text", "text": "hello" }]
            }),
            &policy,
        )
        .expect_err("lazy turn/start must reject when capabilities.resume is false");
    assert_eq!(err.code, "plugin_resume_unsupported");

    // When an ACP server is already running, turn/start succeeds even if capabilities.resume is false.
    let (server, _log) = spawn_synthetic_acp_server(tmp.path(), false);
    transport
        .acp_servers
        .insert("nores_sess_1".to_string(), server);
    transport
        .acp_session_plugins
        .insert("nores_sess_1".to_string(), "nores".to_string());
    let ok_res = transport
        .handle_plugin_request_for_record(
            no_resume_rec,
            "turn/start",
            json!({
                "threadId": "nores_sess_1",
                "cwd": valid_cwd,
                "input": [{ "type": "text", "text": "hello" }]
            }),
            &policy,
        )
        .expect("turn/start on already-running server must succeed");
    assert!(ok_res.pointer("/turn/id").and_then(Value::as_str).is_some());

    // Forbidden workspace paths must be rejected for thread/start, thread/resume, and turn/start.
    let full_rec = synthetic_record("full", PluginCapabilities::default());
    let full_policy = SyntheticPolicy::new(vec![full_rec.clone()]);
    let forbidden_paths = [
        "/".to_string(),
        tmp.path().join(".ssh").to_string_lossy().to_string(),
        tmp.path().join(".agenthub").to_string_lossy().to_string(),
    ];

    for bad_cwd in &forbidden_paths {
        let start_err = transport
            .handle_plugin_request_for_record(
                full_rec.clone(),
                "thread/start",
                json!({ "cwd": bad_cwd }),
                &full_policy,
            )
            .expect_err("thread/start must reject forbidden cwd");
        assert_eq!(start_err.code, "workspace_path_forbidden", "cwd={bad_cwd}");

        let resume_err = transport
            .handle_plugin_request_for_record(
                full_rec.clone(),
                "thread/resume",
                json!({ "threadId": "full_s1", "cwd": bad_cwd }),
                &full_policy,
            )
            .expect_err("thread/resume must reject forbidden cwd");
        assert_eq!(resume_err.code, "workspace_path_forbidden", "cwd={bad_cwd}");

        let turn_err = transport
            .handle_plugin_request_for_record(
                full_rec.clone(),
                "turn/start",
                json!({
                    "threadId": "full_s1",
                    "cwd": bad_cwd,
                    "input": [{ "type": "text", "text": "hello" }]
                }),
                &full_policy,
            )
            .expect_err("turn/start must reject forbidden cwd");
        assert_eq!(turn_err.code, "workspace_path_forbidden", "cwd={bad_cwd}");
    }

    // Valid workspace path succeeds for thread/resume.
    let resume_ok = transport
        .handle_plugin_request_for_record(
            full_rec,
            "thread/resume",
            json!({ "threadId": "full_s1", "cwd": valid_cwd }),
            &full_policy,
        )
        .expect("thread/resume must accept valid workspace cwd");
    assert_eq!(resume_ok["thread"]["id"], "full_s1");
}

#[test]
fn revocation_reap_flushes_active_and_background_tools_for_custom_session_prefix() {
    use crate::collectors::acp_app_server::AcpPendingTool;

    let tmp = tempfile::tempdir().unwrap();
    let (mut server, _log) = spawn_synthetic_acp_server(tmp.path(), false);
    // Custom plugin prefix `demo_` with raw ACP session ID `s1` -> outer threadId `demo_s1`.
    server.active_tools.insert(
        "tool_fg_1".to_string(),
        AcpPendingTool {
            id: "tool_fg_1".to_string(),
            session_id: "s1".to_string(),
            turn_id: "turn_demo_1".to_string(),
            item_type: "commandExecution".to_string(),
            name: "Run command".to_string(),
            command: Some("echo hi".to_string()),
            path: None,
            input: None,
            background: false,
        },
    );

    let mut transport = MultiProviderTransport::new(None);
    transport.acp_servers.insert("demo_s1".to_string(), server);
    transport
        .acp_session_plugins
        .insert("demo_s1".to_string(), "demo".to_string());
    transport
        .acp_active_turns
        .insert("demo_s1".to_string(), "turn_demo_1".to_string());

    // Disable the custom-prefix plugin while a tool is running.
    let disabled_policy = SyntheticPolicy::new(vec![]);
    let mut events = Vec::new();
    let swept = transport.sweep_revoked_plugin_sessions_with_policy(&disabled_policy, &mut events);
    assert_eq!(swept, 1);
    assert!(!transport.acp_servers.contains_key("demo_s1"));
    assert!(!transport.acp_session_plugins.contains_key("demo_s1"));
    assert!(!transport.acp_active_turns.contains_key("demo_s1"));

    let completed_tool = events
        .iter()
        .find(|e| {
            e["method"] == "item/completed"
                && e.pointer("/params/itemId") == Some(&json!("tool_fg_1"))
        })
        .expect("active tool for custom-prefix session must be flushed on disable");
    assert_eq!(completed_tool["params"]["threadId"], "demo_s1");
    assert_eq!(completed_tool["params"]["turnId"], "turn_demo_1");
    assert_eq!(completed_tool["params"]["item"]["status"], "failed");
    assert!(events.iter().any(|e| {
        e["method"] == "turn/completed"
            && e["params"]["threadId"] == "demo_s1"
            && e["params"]["turn"]["status"] == "failed"
    }));

    // Also verify background-only active tool (no active turn) under custom prefix `demo_`:
    // must flush the tool as failed with outer threadId and emit idle status change.
    let (mut bg_server, _log2) = spawn_synthetic_acp_server(tmp.path(), false);
    bg_server.active_tools.insert(
        "tool_bg_1".to_string(),
        AcpPendingTool {
            id: "tool_bg_1".to_string(),
            session_id: "s2".to_string(),
            turn_id: "turn_demo_bg".to_string(),
            item_type: "commandExecution".to_string(),
            name: "Background server".to_string(),
            command: Some("sleep 60".to_string()),
            path: None,
            input: None,
            background: true,
        },
    );
    transport
        .acp_servers
        .insert("demo_s2".to_string(), bg_server);
    transport
        .acp_session_plugins
        .insert("demo_s2".to_string(), "demo".to_string());

    let mut bg_events = Vec::new();
    let bg_swept =
        transport.sweep_revoked_plugin_sessions_with_policy(&disabled_policy, &mut bg_events);
    assert_eq!(bg_swept, 1);
    let completed_bg = bg_events
        .iter()
        .find(|e| {
            e["method"] == "item/completed"
                && e.pointer("/params/itemId") == Some(&json!("tool_bg_1"))
        })
        .expect("background tool for custom-prefix session must be flushed on disable");
    assert_eq!(completed_bg["params"]["threadId"], "demo_s2");
    assert_eq!(completed_bg["params"]["item"]["status"], "failed");
    assert_eq!(completed_bg["params"]["item"]["background"], false);
    assert!(bg_events.iter().any(|e| {
        e["method"] == "thread/status/changed"
            && e["params"]["threadId"] == "demo_s2"
            && e["params"]["status"]["type"] == "idle"
    }));
}

#[test]
fn thread_start_requires_explicit_non_empty_non_dot_cwd() {
    let rec = synthetic_record("explicit", PluginCapabilities::default());
    let policy = SyntheticPolicy::new(vec![rec.clone()]);
    let mut transport = MultiProviderTransport::new(None);

    for params in [
        json!({}),
        json!({ "cwd": "" }),
        json!({ "cwd": "   " }),
        json!({ "cwd": "." }),
        json!({ "cwd": " . " }),
    ] {
        let err = transport
            .handle_plugin_request_for_record(rec.clone(), "thread/start", params.clone(), &policy)
            .expect_err("thread/start must reject missing, blank, or '.' cwd");
        assert_eq!(err.code, "workspace_cwd_required", "params={params}");
    }
}

#[test]
fn thread_read_enforces_gateway_and_workspace_guards_before_caching_cwd() {
    let tmp = tempfile::tempdir().unwrap();
    let allowed_root = tmp.path().join("allowed_root");
    let allowed_sub = allowed_root.join("project");
    let outside_dir = tmp.path().join("outside");
    let forbidden_ssh = allowed_root.join(".ssh");
    fs::create_dir_all(&allowed_sub).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::create_dir_all(&forbidden_ssh).unwrap();

    let mut gateway = synthetic_record("gw_read", PluginCapabilities::default());
    gateway.manifest.category = "gateway".to_string();
    let mut scoped = synthetic_record("scoped_read", PluginCapabilities::default());
    scoped.allowed_workspaces = vec![
        dunce::canonicalize(&allowed_root)
            .unwrap()
            .to_string_lossy()
            .to_string(),
    ];
    let policy = SyntheticPolicy::new(vec![gateway.clone(), scoped.clone()]);
    let mut transport = MultiProviderTransport::new(None);

    // Gateway plugin is rejected on thread/read even if an in-memory turn exists.
    transport
        .acp_active_turns
        .insert("gw_read_s1".to_string(), "turn_gw".to_string());
    let gw_err = transport
        .handle_plugin_request_for_record(
            gateway,
            "thread/read",
            json!({ "threadId": "gw_read_s1", "cwd": allowed_sub.to_string_lossy() }),
            &policy,
        )
        .expect_err("gateway plugin must be rejected on thread/read");
    assert_eq!(gw_err.code, "plugin_gateway_session_unsupported");
    assert!(!transport.acp_cached_cwds.contains_key("gw_read_s1"));

    // Mark session in memory via acp_active_turns (without cached cwd) so thread/read evaluates params.cwd.
    transport
        .acp_active_turns
        .insert("scoped_read_s1".to_string(), "turn_1".to_string());

    // Forbidden directory inside allowed_root is still rejected and never cached.
    let forb_err = transport
        .handle_plugin_request_for_record(
            scoped.clone(),
            "thread/read",
            json!({ "threadId": "scoped_read_s1", "cwd": forbidden_ssh.to_string_lossy() }),
            &policy,
        )
        .expect_err("forbidden cwd must be rejected on thread/read");
    assert_eq!(forb_err.code, "workspace_path_forbidden");
    assert!(!transport.acp_cached_cwds.contains_key("scoped_read_s1"));

    // Out-of-scope directory is rejected and never cached.
    let out_err = transport
        .handle_plugin_request_for_record(
            scoped.clone(),
            "thread/read",
            json!({ "threadId": "scoped_read_s1", "cwd": outside_dir.to_string_lossy() }),
            &policy,
        )
        .expect_err("out-of-scope cwd must be rejected on thread/read");
    assert_eq!(out_err.code, "workspace_path_not_allowed");
    assert!(!transport.acp_cached_cwds.contains_key("scoped_read_s1"));

    // Valid in-scope subdirectory succeeds and caches canonical cwd.
    let ok = transport
        .handle_plugin_request_for_record(
            scoped,
            "thread/read",
            json!({ "threadId": "scoped_read_s1", "cwd": allowed_sub.to_string_lossy() }),
            &policy,
        )
        .expect("in-scope thread/read must succeed");
    assert_eq!(ok["thread"]["id"], "scoped_read_s1");
    assert_eq!(
        transport.acp_cached_cwds.get("scoped_read_s1"),
        Some(&dunce::canonicalize(&allowed_sub).unwrap())
    );
}

#[test]
fn validate_workspace_cwd_enforces_per_plugin_allowlist_and_global_denylist() {
    let tmp = tempfile::tempdir().unwrap();
    let allowed_root = tmp.path().join("root_a");
    let allowed_child = allowed_root.join("sub");
    let sibling_prefix = tmp.path().join("root_a_evil");
    let outside_dir = tmp.path().join("root_b");
    let forbidden_inside = allowed_root.join(".ssh");
    fs::create_dir_all(&allowed_child).unwrap();
    fs::create_dir_all(&sibling_prefix).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::create_dir_all(&forbidden_inside).unwrap();

    let mut scoped = synthetic_record("scoped_policy", PluginCapabilities::default());
    scoped.allowed_workspaces = vec![
        dunce::canonicalize(&allowed_root)
            .unwrap()
            .to_string_lossy()
            .to_string(),
    ];
    let unscoped = synthetic_record("unscoped_policy", PluginCapabilities::default());
    let policy = SyntheticPolicy::new(vec![scoped.clone(), unscoped.clone()]);

    // Allowed root and nested subdirectory succeed.
    assert!(
        policy
            .validate_workspace_cwd(&scoped, &allowed_root, None)
            .is_ok()
    );
    assert!(
        policy
            .validate_workspace_cwd(&scoped, &allowed_child, None)
            .is_ok()
    );

    // Outside, sibling-prefix, and lexical traversal paths are rejected.
    let traversal = allowed_root.join("..").join("root_b_nonexistent");
    for bad in [&outside_dir, &sibling_prefix, &traversal] {
        let err = policy
            .validate_workspace_cwd(&scoped, bad, None)
            .expect_err("path outside allowlist must be rejected");
        assert_eq!(err.code, "workspace_path_not_allowed", "path={bad:?}");
    }

    // Forbidden directories are always rejected even inside an allowed root.
    let forb = policy
        .validate_workspace_cwd(&scoped, &forbidden_inside, None)
        .expect_err("forbidden dir inside allowed root must be rejected");
    assert_eq!(forb.code, "workspace_path_forbidden");

    // Empty allowlist remains backward compatible under global denylist.
    assert!(
        policy
            .validate_workspace_cwd(&unscoped, &outside_dir, None)
            .is_ok()
    );
    let unscoped_forb = policy
        .validate_workspace_cwd(&unscoped, &forbidden_inside, None)
        .expect_err("global denylist still applies when allowlist is empty");
    assert_eq!(unscoped_forb.code, "workspace_path_forbidden");
}

#[test]
fn sweep_revokes_excluded_and_untracked_workspace_sessions_but_keeps_in_scope_alive() {
    let tmp = tempfile::tempdir().unwrap();
    let allowed_root = tmp.path().join("allowed");
    let allowed_sub = allowed_root.join("project");
    let excluded_dir = tmp.path().join("excluded");
    fs::create_dir_all(&allowed_sub).unwrap();
    fs::create_dir_all(&excluded_dir).unwrap();

    let (srv_ok, _log_ok) = spawn_synthetic_acp_server(tmp.path(), false);
    let (srv_out, _log_out) = spawn_synthetic_acp_server(tmp.path(), false);
    let (srv_missing, _log_missing) = spawn_synthetic_acp_server(tmp.path(), false);

    let mut transport = MultiProviderTransport::new(None);
    transport
        .acp_servers
        .insert("ws_in_scope".to_string(), srv_ok);
    transport
        .acp_session_plugins
        .insert("ws_in_scope".to_string(), "ws_plugin".to_string());
    transport
        .acp_cached_cwds
        .insert("ws_in_scope".to_string(), allowed_sub.clone());
    transport
        .acp_active_turns
        .insert("ws_in_scope".to_string(), "turn_ok".to_string());
    transport
        .acp_pending_requests
        .insert("req_ok".to_string(), "ws_in_scope".to_string());

    transport
        .acp_servers
        .insert("ws_excluded".to_string(), srv_out);
    transport
        .acp_session_plugins
        .insert("ws_excluded".to_string(), "ws_plugin".to_string());
    transport
        .acp_cached_cwds
        .insert("ws_excluded".to_string(), excluded_dir);
    transport
        .acp_active_turns
        .insert("ws_excluded".to_string(), "turn_out".to_string());
    transport
        .acp_pending_requests
        .insert("req_out".to_string(), "ws_excluded".to_string());

    transport
        .acp_servers
        .insert("ws_missing_cwd".to_string(), srv_missing);
    transport
        .acp_session_plugins
        .insert("ws_missing_cwd".to_string(), "ws_plugin".to_string());
    transport
        .acp_active_turns
        .insert("ws_missing_cwd".to_string(), "turn_missing".to_string());
    transport
        .acp_pending_requests
        .insert("req_missing".to_string(), "ws_missing_cwd".to_string());

    let mut rec = synthetic_record("ws_plugin", PluginCapabilities::default());
    rec.allowed_workspaces = vec![
        dunce::canonicalize(&allowed_root)
            .unwrap()
            .to_string_lossy()
            .to_string(),
    ];
    let policy = SyntheticPolicy::new(vec![rec]);

    let mut events = Vec::new();
    let swept = transport.sweep_revoked_plugin_sessions_with_policy(&policy, &mut events);
    assert_eq!(swept, 2);

    // In-scope session must stay alive.
    assert!(transport.acp_servers.contains_key("ws_in_scope"));
    assert!(transport.acp_session_plugins.contains_key("ws_in_scope"));
    assert!(transport.acp_active_turns.contains_key("ws_in_scope"));
    assert!(transport.acp_pending_requests.contains_key("req_ok"));

    // Excluded and missing-cwd sessions must be reaped.
    for sid in ["ws_excluded", "ws_missing_cwd"] {
        assert!(!transport.acp_servers.contains_key(sid), "sid={sid}");
        assert!(
            !transport.acp_session_plugins.contains_key(sid),
            "sid={sid}"
        );
        assert!(!transport.acp_active_turns.contains_key(sid), "sid={sid}");
        assert!(events.iter().any(|e| {
            e["method"] == "error"
                && e["params"]["threadId"] == sid
                && e["params"]["error"]["message"] == plugin_auth::PLUGIN_WORKSPACE_REVOKED_MESSAGE
        }));
        assert!(events.iter().any(|e| {
            e["method"] == "turn/completed"
                && e["params"]["threadId"] == sid
                && e["params"]["turn"]["status"] == "failed"
                && e["params"]["turn"]["error"] == plugin_auth::PLUGIN_WORKSPACE_REVOKED_MESSAGE
        }));
    }
    assert!(!transport.acp_pending_requests.contains_key("req_out"));
    assert!(!transport.acp_pending_requests.contains_key("req_missing"));
    assert!(
        events
            .iter()
            .all(|e| e["params"]["threadId"] != "ws_in_scope")
    );
}

#[test]
fn acp_respond_rejects_excluded_or_missing_workspace_with_plugin_workspace_forbidden() {
    let tmp = tempfile::tempdir().unwrap();
    let allowed_root = tmp.path().join("allowed");
    let allowed_sub = allowed_root.join("project");
    let excluded_dir = tmp.path().join("excluded");
    fs::create_dir_all(&allowed_sub).unwrap();
    fs::create_dir_all(&excluded_dir).unwrap();

    let mut rec = synthetic_record(
        "ws_app",
        PluginCapabilities {
            approvals: true,
            ..Default::default()
        },
    );
    rec.allowed_workspaces = vec![
        dunce::canonicalize(&allowed_root)
            .unwrap()
            .to_string_lossy()
            .to_string(),
    ];
    let policy = SyntheticPolicy::new(vec![rec]);
    let mut transport = MultiProviderTransport::new(None);

    // 1. Excluded workspace fails closed with plugin_workspace_forbidden and writes nothing.
    let excluded_sub = tmp.path().join("srv_excluded");
    fs::create_dir_all(&excluded_sub).unwrap();
    let (srv_out, log_out) = spawn_synthetic_acp_server(&excluded_sub, false);
    transport
        .acp_servers
        .insert("ws_app_out".to_string(), srv_out);
    transport
        .acp_session_plugins
        .insert("ws_app_out".to_string(), "ws_app".to_string());
    transport
        .acp_cached_cwds
        .insert("ws_app_out".to_string(), excluded_dir);
    transport
        .acp_active_turns
        .insert("ws_app_out".to_string(), "turn_out".to_string());
    transport
        .acp_pending_requests
        .insert("perm_out".to_string(), "ws_app_out".to_string());

    let err_out = transport
        .handle_acp_respond_with_policy(
            json!("acp_req_perm_out"),
            "perm_out".to_string(),
            json!({ "decision": "accept" }),
            &policy,
        )
        .expect_err("approval in excluded workspace must fail closed");
    assert_eq!(err_out.code, "plugin_workspace_forbidden");
    assert!(!transport.acp_servers.contains_key("ws_app_out"));
    assert!(!transport.acp_session_plugins.contains_key("ws_app_out"));
    assert!(!transport.acp_pending_requests.contains_key("perm_out"));
    assert!(
        !log_out.exists(),
        "subprocess must never receive excluded-workspace approval"
    );
    assert!(transport.acp_buffered_events.iter().any(|e| {
        e["method"] == "error"
            && e["params"]["threadId"] == "ws_app_out"
            && e["params"]["error"]["message"] == plugin_auth::PLUGIN_WORKSPACE_REVOKED_MESSAGE
    }));

    // 2. Missing cached cwd under non-empty allowlist also fails closed.
    let missing_sub = tmp.path().join("srv_missing");
    fs::create_dir_all(&missing_sub).unwrap();
    let (srv_missing, log_missing) = spawn_synthetic_acp_server(&missing_sub, false);
    transport
        .acp_servers
        .insert("ws_app_missing".to_string(), srv_missing);
    transport
        .acp_session_plugins
        .insert("ws_app_missing".to_string(), "ws_app".to_string());
    transport
        .acp_pending_requests
        .insert("perm_missing".to_string(), "ws_app_missing".to_string());

    let err_missing = transport
        .handle_acp_respond_with_policy(
            json!("acp_req_perm_missing"),
            "perm_missing".to_string(),
            json!({ "decision": "accept" }),
            &policy,
        )
        .expect_err("approval with missing cached cwd under allowlist must fail closed");
    assert_eq!(err_missing.code, "plugin_workspace_forbidden");
    assert!(!transport.acp_servers.contains_key("ws_app_missing"));
    assert!(!transport.acp_pending_requests.contains_key("perm_missing"));
    assert!(
        !log_missing.exists(),
        "subprocess must never receive approval when cwd is missing under allowlist"
    );

    // 3. In-scope workspace still forwards approval response cleanly.
    let ok_sub = tmp.path().join("srv_ok");
    fs::create_dir_all(&ok_sub).unwrap();
    let (srv_ok, log_ok) = spawn_synthetic_acp_server(&ok_sub, true);
    transport
        .acp_servers
        .insert("ws_app_ok".to_string(), srv_ok);
    transport
        .acp_session_plugins
        .insert("ws_app_ok".to_string(), "ws_app".to_string());
    transport
        .acp_cached_cwds
        .insert("ws_app_ok".to_string(), allowed_sub);

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut forwarded = Vec::new();
    while Instant::now() < deadline && forwarded.len() < 2 {
        transport.drain_acp_servers_with_policy(&policy, &mut forwarded);
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(transport.acp_pending_requests.contains_key("perm_cmd_1"));

    transport
        .handle_acp_respond_with_policy(
            json!("acp_req_perm_cmd_1"),
            "perm_cmd_1".to_string(),
            json!({ "decision": "accept" }),
            &policy,
        )
        .expect("in-scope approval must succeed");
    let received = wait_for_log_lines(&log_ok, 1);
    assert_eq!(received[0]["id"], "perm_cmd_1");
    assert_eq!(received[0]["result"]["outcome"]["optionId"], "allow_once");
}
