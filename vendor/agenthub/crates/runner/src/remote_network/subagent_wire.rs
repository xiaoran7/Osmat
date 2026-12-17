use serde_json::{Map, Value, json};

use super::agent_probe::truncate_utf16;

pub(crate) const MAX_READY_SUBAGENTS_PER_CANDIDATE: usize = 16;
const MAX_SUBAGENT_DESCRIPTION_UTF16: usize = 120;
const MAX_SUBAGENT_ID_UTF16: usize = 256;
const MAX_SUBAGENT_KIND_UTF16: usize = 96;
const MAX_SUBAGENT_MODEL_UTF16: usize = 128;

fn clean_opt_str(obj: &Map<String, Value>, keys: &[&str], cap: usize) -> Option<String> {
    for key in keys {
        if let Some(raw) = obj.get(*key).and_then(Value::as_str) {
            let cleaned = raw.replace('\0', "");
            let trimmed = cleaned.trim();
            if !trimmed.is_empty() {
                return Some(truncate_utf16(trimmed, cap));
            }
        }
    }
    None
}

fn subagent_execution_state(obj: &Map<String, Value>) -> &'static str {
    if let Some(raw) = obj.get("execution_state").and_then(Value::as_str) {
        let lower = raw.trim().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "running" | "active" | "in_progress" | "inprogress" | "generating"
        ) {
            return "running";
        }
        return "idle";
    }
    if obj.get("is_running").and_then(Value::as_bool) == Some(true) {
        return "running";
    }
    "idle"
}

/// Sanitizes and caps `cand["subagents"]` so `ready.discovery` stays compact
/// while preserving live and recent subagents across all engines.
pub(crate) fn sanitize_candidate_subagents(cand_obj: &mut Map<String, Value>) {
    let Some(raw_subs) = cand_obj.remove("subagents") else {
        return;
    };
    let Some(items) = raw_subs.as_array() else {
        return;
    };
    let mut normalized: Vec<(bool, i64, Value)> = Vec::with_capacity(items.len().min(32));
    for raw in items {
        let Some(sub) = raw.as_object() else {
            continue;
        };
        let Some(id) = clean_opt_str(sub, &["id"], MAX_SUBAGENT_ID_UTF16) else {
            continue;
        };
        let provider_session_id =
            clean_opt_str(sub, &["provider_session_id"], MAX_SUBAGENT_ID_UTF16)
                .unwrap_or_else(|| id.clone());
        let kind = clean_opt_str(sub, &["kind", "agent_type"], MAX_SUBAGENT_KIND_UTF16);
        let description = clean_opt_str(sub, &["description"], MAX_SUBAGENT_DESCRIPTION_UTF16);
        let parent = clean_opt_str(sub, &["parent"], MAX_SUBAGENT_ID_UTF16);
        let model = clean_opt_str(sub, &["model"], MAX_SUBAGENT_MODEL_UTF16);
        let depth = sub
            .get("depth")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .clamp(1, 16);
        let exec_state = subagent_execution_state(sub);
        let is_running = exec_state == "running";
        let last_activity_at_ms = sub
            .get("last_activity_at_ms")
            .and_then(Value::as_i64)
            .filter(|v| *v > 0);

        let mut out = Map::new();
        out.insert("id".to_owned(), json!(id));
        out.insert("provider_session_id".to_owned(), json!(provider_session_id));
        if let Some(k) = kind {
            out.insert("kind".to_owned(), json!(k));
        }
        if let Some(d) = description {
            out.insert("description".to_owned(), json!(d));
        }
        if let Some(p) = parent {
            out.insert("parent".to_owned(), json!(p));
        }
        if depth > 1 {
            out.insert("depth".to_owned(), json!(depth));
        }
        out.insert("execution_state".to_owned(), json!(exec_state));
        if let Some(m) = model {
            out.insert("model".to_owned(), json!(m));
        }
        if let Some(ts) = last_activity_at_ms {
            out.insert("last_activity_at_ms".to_owned(), json!(ts));
        }
        normalized.push((
            is_running,
            last_activity_at_ms.unwrap_or(0),
            Value::Object(out),
        ));
    }
    if normalized.is_empty() {
        return;
    }
    // Keep running subagents first, then most recently active.
    normalized.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    normalized.truncate(MAX_READY_SUBAGENTS_PER_CANDIDATE);
    let compact: Vec<Value> = normalized.into_iter().map(|(_, _, v)| v).collect();
    cand_obj.insert("subagents".to_owned(), Value::Array(compact));
}

fn candidate_has_running_subagent(cand: &Value) -> bool {
    cand.get("subagents")
        .and_then(Value::as_array)
        .is_some_and(|subs| {
            subs.iter()
                .any(|s| s.get("execution_state").and_then(Value::as_str) == Some("running"))
        })
}

/// Before dropping whole candidates to fit `max_bytes`, strip `subagents` from
/// the oldest idle candidates so active/recent sessions keep their subagent trees.
pub(crate) fn trim_candidate_subagents_for_budget(discovery: &mut Value, max_bytes: usize) {
    let over_budget = |val: &Value| {
        serde_json::to_vec(val)
            .map(|b| b.len() > max_bytes)
            .unwrap_or(false)
    };
    if !over_budget(discovery) {
        return;
    }
    let Some(candidates) = discovery
        .get_mut("candidates")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    let mut idle_indices: Vec<usize> = candidates
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            c.get("subagents").is_some()
                && c.get("execution_state").and_then(Value::as_str) != Some("running")
                && !candidate_has_running_subagent(c)
        })
        .map(|(i, _)| i)
        .collect();
    // Strip oldest (highest index) first in small batches.
    while !idle_indices.is_empty() && over_budget(&json!({ "candidates": candidates })) {
        let batch = (idle_indices.len() / 4).max(1);
        for _ in 0..batch {
            if let Some(idx) = idle_indices.pop()
                && let Some(obj) = candidates.get_mut(idx).and_then(Value::as_object_mut)
            {
                obj.remove("subagents");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_keeps_running_first_and_caps_count_and_description() {
        let mut subs = Vec::new();
        for i in 0..24 {
            subs.push(json!({
                "id": format!("sub-{i}"),
                "provider_session_id": format!("antigravity_sub-{i}"),
                "kind": "research",
                "description": "D".repeat(200),
                "execution_state": if i == 23 { "running" } else { "idle" },
                "last_activity_at_ms": 1000 + i as i64,
                "prompt_tokens": 99999
            }));
        }
        let mut obj = Map::new();
        obj.insert("subagents".into(), Value::Array(subs));
        sanitize_candidate_subagents(&mut obj);
        let out = obj["subagents"].as_array().unwrap();
        assert_eq!(out.len(), MAX_READY_SUBAGENTS_PER_CANDIDATE);
        assert_eq!(out[0]["id"], "sub-23");
        assert_eq!(out[0]["execution_state"], "running");
        assert_eq!(out[0]["provider_session_id"], "antigravity_sub-23");
        assert!(out[0].get("prompt_tokens").is_none());
        assert!(
            out[0]["description"]
                .as_str()
                .unwrap()
                .encode_utf16()
                .count()
                <= MAX_SUBAGENT_DESCRIPTION_UTF16
        );
    }

    #[test]
    fn budget_trim_strips_oldest_idle_subagents_before_recent_or_running() {
        let mut disc = json!({
            "candidates": [
                {
                    "provider_session_id": "recent-running",
                    "execution_state": "running",
                    "subagents": [{ "id": "s-live", "execution_state": "running", "description": "live task" }]
                },
                {
                    "provider_session_id": "old-idle",
                    "execution_state": "idle",
                    "subagents": [{ "id": "s-old", "execution_state": "idle", "description": "x".repeat(120) }]
                }
            ]
        });
        let compact_budget = serde_json::to_vec(&disc).unwrap().len() - 40;
        trim_candidate_subagents_for_budget(&mut disc, compact_budget);
        assert!(disc["candidates"][0].get("subagents").is_some());
        assert!(disc["candidates"][1].get("subagents").is_none());
    }
}
