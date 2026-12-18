use serde_json::{Value, json};
use std::{collections::HashSet, env, path::Path};

pub(crate) const MAX_READY_AVAILABLE_AGENTS: usize = 64;
pub(crate) const MAX_AGENT_LABEL_UTF16: usize = 128;
pub(crate) const MAX_AGENT_REASON_UTF16: usize = 256;
pub(crate) const MAX_WORKSPACE_LABEL_UTF16: usize = 160;

/// Truncates `input` so its UTF-16 code unit count never exceeds `max_units`
/// (matching JS `string.length` checks in `@agent-pulse/contracts`).
pub(crate) fn truncate_utf16(input: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in input.chars() {
        let ch_units = ch.len_utf16();
        if units + ch_units > max_units {
            break;
        }
        out.push(ch);
        units += ch_units;
    }
    out
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn executable_exists_in_path(name: &str) -> bool {
    let Some(path_var) = env::var_os("PATH") else {
        return false;
    };
    #[cfg(windows)]
    let exts = ["", ".exe", ".cmd", ".bat"];
    #[cfg(not(windows))]
    let exts = [""];
    env::split_paths(&path_var).any(|dir| {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            return false;
        }
        exts.iter().any(|ext| {
            let candidate = if ext.is_empty() || name.ends_with(ext) {
                dir.join(name)
            } else {
                dir.join(format!("{name}{ext}"))
            };
            is_executable_file(&candidate)
        })
    })
}

fn is_codex_available(codex_binary: Option<&Path>) -> bool {
    if let Some(bin) = codex_binary {
        let resolved = crate::collectors::provider_binary::resolve_codex_app_server_binary(bin);
        if is_executable_file(&resolved) || is_executable_file(bin) {
            return true;
        }
        if bin.parent().is_none_or(|p| p.as_os_str().is_empty()) {
            let stem = bin.to_string_lossy();
            if !stem.is_empty() && executable_exists_in_path(&stem) {
                return true;
            }
        }
        return false;
    }
    executable_exists_in_path("codex")
}

fn is_claude_code_available() -> bool {
    crate::agent_binary::claude_candidates()
        .candidates()
        .iter()
        .any(|candidate| {
            let path = &candidate.path;
            if is_executable_file(path) {
                return true;
            }
            if path.parent().is_none_or(|p| p.as_os_str().is_empty()) {
                let stem = path.to_string_lossy();
                return !stem.is_empty() && executable_exists_in_path(&stem);
            }
            false
        })
}

/// Checks Antigravity without starting its engine or blocking the Runner.
fn is_antigravity_available() -> bool {
    if crate::collectors::is_antigravity_binary_present() {
        return true;
    }
    crate::collectors::poll_live_antigravity_daemon()
}

/// Non-blocking probe of all native engines and installed/enabled plugins
/// available on this Runner host. Included in `ready.available_agents` so
/// mobile/web launch pickers render only real host capabilities.
pub(crate) fn probe_available_agents(
    codex_binary: Option<&Path>,
    plugins: &[crate::plugins::PluginView],
) -> Vec<Value> {
    let mut agents = Vec::new();
    let mut seen_ids = HashSet::new();

    let codex_ok = is_codex_available(codex_binary);
    seen_ids.insert("codex".to_string());
    agents.push(json!({
        "id": "codex",
        "label": "Codex",
        "kind": "native",
        "available": codex_ok,
        "launchable": codex_ok,
        "reason": if codex_ok { Value::Null } else { json!("binary_not_found") },
    }));

    let claude_ok = is_claude_code_available();
    seen_ids.insert("claude_code".to_string());
    agents.push(json!({
        "id": "claude_code",
        "label": "Claude Code",
        "kind": "native",
        "available": claude_ok,
        "launchable": claude_ok,
        "reason": if claude_ok { Value::Null } else { json!("binary_not_found") },
    }));

    let agy_ok = is_antigravity_available();
    seen_ids.insert("antigravity".to_string());
    agents.push(json!({
        "id": "antigravity",
        "label": "Antigravity",
        "kind": "native",
        "available": agy_ok,
        "launchable": agy_ok,
        "reason": if agy_ok { Value::Null } else { json!("runtime_not_found") },
    }));

    if crate::collectors::discover_acp_binary().is_some() {
        seen_ids.insert("acp".to_string());
        agents.push(json!({
            "id": "acp",
            "label": "ACP",
            "kind": "native",
            "available": true,
            "launchable": true,
        }));
    }

    for plugin in plugins {
        if agents.len() >= MAX_READY_AVAILABLE_AGENTS {
            break;
        }
        if !plugin.installed || !plugin.enabled {
            continue;
        }
        if !crate::domain::AgentType::is_valid_slug(&plugin.id)
            || !seen_ids.insert(plugin.id.clone())
        {
            continue;
        }
        let available = plugin
            .available
            .unwrap_or(plugin.runtime_status != "error" && plugin.runtime_status != "disabled");
        let launchable = available && plugin.capabilities.launch;
        let raw_label = if !plugin.display_name.trim().is_empty() {
            plugin.display_name.trim()
        } else if !plugin.name.trim().is_empty() {
            plugin.name.trim()
        } else {
            plugin.id.as_str()
        };
        let label = truncate_utf16(raw_label, MAX_AGENT_LABEL_UTF16);
        let reason = plugin
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_utf16(s, MAX_AGENT_REASON_UTF16));
        let mut obj = json!({
            "id": plugin.id,
            "label": label,
            "kind": "plugin",
            "available": available,
            "launchable": launchable,
        });
        if let Some(r) = reason {
            obj["reason"] = json!(r);
        }
        agents.push(obj);
    }

    for entry in &mut agents {
        if let Some(map) = entry.as_object_mut()
            && map.get("reason").is_some_and(Value::is_null)
        {
            map.remove("reason");
        }
    }
    agents
}

/// Re-clamps post-sanitization strings (`available_agents[*].reason`, `workspace_labels`)
/// so `[local_path_redacted]` expansion can never push a `ready` frame past contract caps.
pub(crate) fn clamp_ready_payload_limits(payload: &mut Value) {
    if let Some(agents) = payload
        .get_mut("available_agents")
        .and_then(Value::as_array_mut)
    {
        agents.truncate(MAX_READY_AVAILABLE_AGENTS);
        for agent in agents.iter_mut() {
            if let Some(map) = agent.as_object_mut() {
                if let Some(label) = map.get("label").and_then(Value::as_str).map(str::to_owned) {
                    map.insert(
                        "label".to_string(),
                        json!(truncate_utf16(&label, MAX_AGENT_LABEL_UTF16)),
                    );
                }
                match map.get("reason").and_then(Value::as_str) {
                    Some(reason) if !reason.trim().is_empty() => {
                        let clamped = truncate_utf16(reason.trim(), MAX_AGENT_REASON_UTF16);
                        map.insert("reason".to_string(), json!(clamped));
                    }
                    _ => {
                        map.remove("reason");
                    }
                }
            }
        }
    }
    if let Some(labels) = payload
        .get_mut("workspace_labels")
        .and_then(Value::as_object_mut)
    {
        for (_, val) in labels.iter_mut() {
            if let Some(text) = val.as_str() {
                *val = json!(truncate_utf16(text, MAX_WORKSPACE_LABEL_UTF16));
            }
        }
    }
    const MAX_READY_PLUGINS: usize = 128;
    if let Some(plugins) = payload.get_mut("plugins").and_then(Value::as_array_mut) {
        plugins.truncate(MAX_READY_PLUGINS);
    }
    const MAX_READY_DISCOVERY_CANDIDATES: usize = 1024;
    const MAX_READY_DISCOVERY_BYTES: usize = 960 * 1024;
    if let Some(discovery) = payload.get_mut("discovery") {
        if let Some(candidates) = discovery
            .get_mut("candidates")
            .and_then(Value::as_array_mut)
        {
            candidates.retain_mut(|cand| {
                let Some(obj) = cand.as_object_mut() else {
                    return false;
                };
                super::subagent_wire::sanitize_candidate_subagents(obj);
                // Enforce packages/contracts/src/remote-bounds.ts candidate invariants.
                let Some(sid) = obj
                    .get("provider_session_id")
                    .and_then(Value::as_str)
                    .map(|s| s.replace('\0', ""))
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                else {
                    return false;
                };
                obj.insert(
                    "provider_session_id".to_string(),
                    json!(truncate_utf16(&sid, 256)),
                );
                let ws = obj
                    .get("workspace_path")
                    .and_then(Value::as_str)
                    .map(|s| s.replace('\0', ""))
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| ".".to_owned());
                obj.insert(
                    "workspace_path".to_string(),
                    json!(truncate_utf16(&ws, 512)),
                );
                match obj.get("model").and_then(Value::as_str) {
                    Some(raw_model) => {
                        let cleaned = raw_model.replace('\0', "");
                        let trimmed = cleaned.trim();
                        if trimmed.is_empty() {
                            obj.insert("model".to_string(), Value::Null);
                        } else {
                            obj.insert("model".to_string(), json!(truncate_utf16(trimmed, 256)));
                        }
                    }
                    None => {
                        if obj.get("model").is_some_and(|v| !v.is_null()) {
                            obj.insert("model".to_string(), Value::Null);
                        }
                    }
                }
                let keys: Vec<String> = obj.keys().cloned().collect();
                for key in keys {
                    if matches!(
                        key.as_str(),
                        "provider_session_id" | "workspace_path" | "model"
                    ) {
                        continue;
                    }
                    if let Some(val) = obj.get(&key).and_then(Value::as_str).map(str::to_owned) {
                        let clean = val.replace('\0', "");
                        let cap = match key.as_str() {
                            "provider" | "execution_state" => 128,
                            "title" => 256,
                            _ => 2048,
                        };
                        obj.insert(key, json!(truncate_utf16(&clean, cap)));
                    }
                }
                true
            });
            candidates.sort_by_key(|c| {
                std::cmp::Reverse(
                    c.get("last_activity_at_ms")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                )
            });
            if candidates.len() > MAX_READY_DISCOVERY_CANDIDATES {
                candidates.truncate(MAX_READY_DISCOVERY_CANDIDATES);
                discovery["has_more"] = json!(true);
            }
        }
        super::subagent_wire::trim_candidate_subagents_for_budget(
            discovery,
            MAX_READY_DISCOVERY_BYTES,
        );
        loop {
            let count = discovery
                .get("candidates")
                .and_then(Value::as_array)
                .map(|c| c.len())
                .unwrap_or(0);
            if count == 0 {
                break;
            }
            let over_budget = serde_json::to_vec(discovery)
                .map(|b| b.len() > MAX_READY_DISCOVERY_BYTES)
                .unwrap_or(false);
            if !over_budget {
                break;
            }
            if let Some(candidates) = discovery
                .get_mut("candidates")
                .and_then(Value::as_array_mut)
            {
                let drop_n = (candidates.len() / 8).max(1);
                let keep = candidates.len().saturating_sub(drop_n);
                candidates.truncate(keep);
                discovery["has_more"] = json!(true);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_always_returns_well_formed_native_entries() {
        let probed = probe_available_agents(None, &[]);
        assert!(probed.len() >= 3);
        let ids: Vec<&str> = probed
            .iter()
            .filter_map(|v| v.get("id").and_then(Value::as_str))
            .collect();
        assert!(ids.contains(&"codex"));
        assert!(ids.contains(&"claude_code"));
        assert!(ids.contains(&"antigravity"));
        for entry in &probed {
            assert!(entry.get("label").and_then(Value::as_str).is_some());
            assert!(entry.get("kind").and_then(Value::as_str).is_some());
            assert!(entry.get("available").and_then(Value::as_bool).is_some());
            assert!(entry.get("launchable").and_then(Value::as_bool).is_some());
            assert!(!entry.get("reason").is_some_and(Value::is_null));
        }
    }

    #[test]
    fn truncate_utf16_and_clamp_enforce_contract_caps() {
        let emoji_heavy = "😀".repeat(150); // 300 UTF-16 code units
        let clamped = truncate_utf16(&emoji_heavy, 256);
        assert!(clamped.encode_utf16().count() <= 256);

        let mut payload = json!({
            "available_agents": [{
                "id": "demo",
                "label": "A".repeat(200),
                "kind": "plugin",
                "available": false,
                "launchable": false,
                "reason": "R".repeat(300)
            }],
            "workspace_labels": {
                "ws-1": "L".repeat(200)
            }
        });
        clamp_ready_payload_limits(&mut payload);
        assert!(
            payload["available_agents"][0]["label"]
                .as_str()
                .unwrap()
                .encode_utf16()
                .count()
                <= MAX_AGENT_LABEL_UTF16
        );
        assert!(
            payload["available_agents"][0]["reason"]
                .as_str()
                .unwrap()
                .encode_utf16()
                .count()
                <= MAX_AGENT_REASON_UTF16
        );
        assert!(
            payload["workspace_labels"]["ws-1"]
                .as_str()
                .unwrap()
                .encode_utf16()
                .count()
                <= MAX_WORKSPACE_LABEL_UTF16
        );
    }

    #[test]
    fn ready_marks_partial_discovery_for_count_and_byte_limits() {
        for (count, path_len) in [(0, 1), (1024, 1), (1025, 1), (800, 512)] {
            let candidates: Vec<_> = (0..count)
                .map(|i| {
                    json!({
                        "provider_session_id": format!("session-{i}"),
                        "workspace_path": "界".repeat(path_len)
                    })
                })
                .collect();
            let mut payload = json!({"discovery": {"candidates": candidates, "has_more": false}});
            clamp_ready_payload_limits(&mut payload);
            let discovery = &payload["discovery"];
            let remaining = discovery["candidates"].as_array().unwrap().len();
            let trimmed = count > 1024 || path_len == 512;
            assert_eq!(remaining < count, trimmed);
            assert_eq!(discovery["has_more"], trimmed);
            assert!(serde_json::to_vec(discovery).unwrap().len() <= 960 * 1024);
        }
    }

    #[test]
    fn clamp_ready_payload_sanitizes_discovery_candidates() {
        let mut payload = json!({
            "discovery": {
                "candidates": [
                    {
                        "provider_session_id": "   ",
                        "workspace_path": "/tmp/a"
                    },
                    {
                        "provider_session_id": "sess-ok",
                        "workspace_path": "",
                        "model": "   ",
                        "title": format!("hello\0{}", "x".repeat(400)),
                        "subagents": [{"id": "sub-1"}],
                        "last_activity_at_ms": 100
                    },
                    {
                        "provider_session_id": "sess-long",
                        "workspace_path": "w".repeat(700),
                        "model": format!("m\0{}", "y".repeat(300)),
                        "last_activity_at_ms": 200
                    }
                ]
            }
        });
        clamp_ready_payload_limits(&mut payload);
        let cands = payload["discovery"]["candidates"].as_array().unwrap();
        assert_eq!(cands.len(), 2, "empty provider_session_id must be dropped");
        assert_eq!(cands[0]["provider_session_id"], "sess-long");
        assert_eq!(
            cands[0]["workspace_path"]
                .as_str()
                .unwrap()
                .encode_utf16()
                .count(),
            512
        );
        let model = cands[0]["model"].as_str().unwrap();
        assert!(!model.contains('\0'));
        assert_eq!(model.encode_utf16().count(), 256);
        assert_eq!(cands[1]["provider_session_id"], "sess-ok");
        assert_eq!(cands[1]["workspace_path"], ".");
        assert!(cands[1]["model"].is_null());
        assert_eq!(cands[1]["subagents"][0]["id"], "sub-1");
        assert_eq!(cands[1]["subagents"][0]["provider_session_id"], "sub-1");
        let title = cands[1]["title"].as_str().unwrap();
        assert!(!title.contains('\0'));
        assert_eq!(title.encode_utf16().count(), 256);
    }

    #[test]
    fn clamp_ready_payload_truncates_plugins_to_128() {
        let plugins: Vec<Value> = (0..160)
            .map(|i| json!({ "id": format!("plug-{i}"), "name": format!("Plugin {i}") }))
            .collect();
        let mut payload = json!({ "plugins": plugins });
        clamp_ready_payload_limits(&mut payload);
        assert_eq!(payload["plugins"].as_array().map(Vec::len), Some(128));
    }
}
