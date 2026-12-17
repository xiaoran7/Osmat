use super::*;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

const INSIGHTS_WORKER_QUEUE_CAP: usize = 8;
const MAX_INSIGHTS_SERIES: usize = 64;
const MAX_INSIGHTS_RANK_ROWS: usize = 20;
const MAX_INSIGHTS_HEAT_DAYS: usize = 375;
const MAX_INSIGHTS_SUMMARY_HEAT_DAYS: usize = 112;
const MAX_INSIGHTS_SESSION_ROWS: usize = 25;
const MAX_INSIGHTS_SKILLS: usize = 128;
const MAX_INSIGHTS_MCP_SERVERS: usize = 64;
const MAX_INSIGHTS_HOOKS: usize = 64;
const MAX_INSIGHTS_ARGS: usize = 16;
const MAX_INSIGHTS_KEYS: usize = 32;
const MAX_INSIGHTS_ERROR_UTF16: usize = 200;

#[derive(Debug, Deserialize)]
pub(crate) struct RemoteInsightsCommand {
    pub(crate) request_id: String,
    pub(crate) action: String,
    #[serde(default)]
    pub(crate) period: Option<String>,
    #[serde(default)]
    pub(crate) force: Option<bool>,
    #[serde(default)]
    pub(crate) summary_only: Option<bool>,
}

pub(crate) struct InsightsCommandTaskResult {
    pub(crate) epoch: u64,
    pub(crate) frame: Value,
}

struct InsightsWorkItem {
    epoch: u64,
    cmd: RemoteInsightsCommand,
}

const INSIGHTS_WORKER_IDLE_EXIT: Duration = Duration::from_secs(60);

/// Bounded lazy worker pool for on-demand usage & capability insight queries.
pub(crate) struct InsightsWorkerPool {
    worker: LazySingleWorker<InsightsWorkItem>,
    result_tx: mpsc::Sender<InsightsCommandTaskResult>,
    codex_binary: Arc<Option<PathBuf>>,
}

impl InsightsWorkerPool {
    pub(crate) fn start(
        result_tx: mpsc::Sender<InsightsCommandTaskResult>,
        codex_binary: Option<PathBuf>,
    ) -> Self {
        Self {
            worker: LazySingleWorker::new(
                "runner-insights-0",
                INSIGHTS_WORKER_QUEUE_CAP,
                INSIGHTS_WORKER_IDLE_EXIT,
                1024 * 1024,
            ),
            result_tx,
            codex_binary: Arc::new(codex_binary),
        }
    }

    pub(crate) fn submit(
        &self,
        epoch: u64,
        cmd: RemoteInsightsCommand,
    ) -> Result<(), RemoteInsightsCommand> {
        let res_tx = self.result_tx.clone();
        let codex_clone = Arc::clone(&self.codex_binary);
        self.worker
            .submit(InsightsWorkItem { epoch, cmd }, move || {
                move |item: InsightsWorkItem| {
                    let frame = execute_insights_command(&item.cmd, codex_clone.as_deref());
                    if res_tx
                        .send(InsightsCommandTaskResult {
                            epoch: item.epoch,
                            frame,
                        })
                        .is_err()
                    {
                        return false;
                    }
                    crate::remote_host::wake::notify();
                    true
                }
            })
            .map_err(|item| item.cmd)
    }
}

fn insights_error_frame(request_id: &str, action: &str, code: &str) -> Value {
    json!({
        "type": "insights_result",
        "request_id": request_id,
        "action": action,
        "ok": false,
        "error": truncate_utf16(code, MAX_INSIGHTS_ERROR_UTF16),
    })
}

fn normalize_period_key(raw: Option<&str>) -> Option<&'static str> {
    match raw.unwrap_or("7d").trim() {
        "today" => Some("today"),
        "7d" => Some("7d"),
        "30d" => Some("30d"),
        "all" => Some("all"),
        _ => None,
    }
}

pub(crate) fn sanitize_workspace_label(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "Workspace".to_string();
    }
    let last = trimmed
        .rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or("Workspace");
    truncate_utf16(last, 96)
}

fn finite_f64(v: f64) -> f64 {
    if v.is_finite() && v >= 0.0 { v } else { 0.0 }
}

fn is_sensitive_token_name(lower: &str) -> bool {
    [
        "token",
        "secret",
        "password",
        "passwd",
        "apikey",
        "api_key",
        "api-key",
        "auth",
        "bearer",
        "cookie",
        "session",
        "private",
        "credential",
        "header",
        "key",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn looks_like_secret_value(raw: &str) -> bool {
    let s = raw.trim();
    if s.len() >= 32
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains(' ')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'=' | b'+'))
    {
        return true;
    }
    let lower = s.to_ascii_lowercase();
    lower.starts_with("sk-")
        || lower.starts_with("ghp_")
        || lower.starts_with("gho_")
        || lower.starts_with("xoxb-")
        || lower.starts_with("bearer ")
        || lower.starts_with("basic ")
        || lower.starts_with("authorization:")
        || lower.starts_with("cookie:")
        || lower.starts_with("x-api-key:")
        || lower.starts_with("eyj")
}

pub(crate) fn sanitize_mcp_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let (scheme, rest) = without_query.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if !matches!(scheme_lower.as_str(), "http" | "https" | "ws" | "wss") {
        return None;
    }
    let (authority, path_suffix) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    if host_port.is_empty() {
        return None;
    }
    Some(truncate_utf16(
        &format!("{scheme_lower}://{host_port}{path_suffix}"),
        256,
    ))
}

pub(crate) fn sanitize_command_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let first = trimmed.split_whitespace().next().unwrap_or(trimmed);
    let base = Path::new(first)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(first);
    if base.is_empty() {
        return None;
    }
    Some(truncate_utf16(base, 96))
}

pub(crate) fn sanitize_mcp_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut redact_next = false;
    for arg in args.iter().take(MAX_INSIGHTS_ARGS) {
        let trimmed = arg.trim();
        if trimmed.is_empty() {
            continue;
        }
        if redact_next {
            out.push("[redacted]".to_string());
            redact_next = false;
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("ws://")
            || lower.starts_with("wss://")
        {
            out.push(sanitize_mcp_url(trimmed).unwrap_or_else(|| "[url]".to_string()));
            continue;
        }
        if let Some((lhs, rhs)) = trimmed.split_once('=') {
            let lhs_lower = lhs.to_ascii_lowercase();
            if is_sensitive_token_name(&lhs_lower) || looks_like_secret_value(rhs) {
                out.push(format!("{}=[redacted]", truncate_utf16(lhs, 48)));
                continue;
            }
            let rhs_lower = rhs.to_ascii_lowercase();
            if rhs_lower.starts_with("http://")
                || rhs_lower.starts_with("https://")
                || rhs_lower.starts_with("ws://")
                || rhs_lower.starts_with("wss://")
            {
                let safe_url = sanitize_mcp_url(rhs).unwrap_or_else(|| "[url]".to_string());
                out.push(format!("{}={}", truncate_utf16(lhs, 48), safe_url));
                continue;
            }
        }
        if trimmed == "-H" || (trimmed.starts_with('-') && is_sensitive_token_name(&lower)) {
            out.push(truncate_utf16(trimmed, 48));
            redact_next = true;
            continue;
        }
        if looks_like_secret_value(trimmed) {
            out.push("[redacted]".to_string());
            continue;
        }
        // Scrub full local filesystem paths to basename only so local usernames never leak.
        let cleaned = if trimmed.contains('/') || trimmed.contains('\\') {
            if lower.starts_with("http://")
                || lower.starts_with("https://")
                || lower.starts_with("ws://")
                || lower.starts_with("wss://")
            {
                sanitize_mcp_url(trimmed).unwrap_or_else(|| "[url]".to_string())
            } else {
                sanitize_workspace_label(trimmed)
            }
        } else {
            trimmed.to_string()
        };
        out.push(truncate_utf16(&cleaned, 96));
    }
    out
}

pub(crate) fn sorted_sanitized_keys(map: &HashMap<String, String>) -> Vec<String> {
    let mut keys: Vec<String> = map
        .keys()
        .map(|k| truncate_utf16(k.trim(), 64))
        .filter(|k| !k.is_empty())
        .collect();
    keys.sort();
    keys.dedup();
    keys.truncate(MAX_INSIGHTS_KEYS);
    keys
}

fn sanitize_hook_command_preview(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split_whitespace();
    let cmd = parts.next().and_then(sanitize_command_name)?;
    let arg_vec: Vec<String> = parts.take(3).map(ToOwned::to_owned).collect();
    let safe_args = sanitize_mcp_args(&arg_vec);
    let preview = if safe_args.is_empty() {
        cmd
    } else {
        format!("{cmd} {}", safe_args.join(" "))
    };
    Some(truncate_utf16(&preview, 120))
}

fn normalize_session_title(raw: &str, session_id: &str) -> Option<String> {
    let cleaned = crate::privacy::redact_paths_inside_text(raw);
    let collapsed: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() || trimmed == session_id {
        return None;
    }
    let raw_id = session_id
        .strip_prefix("antigravity_")
        .or_else(|| session_id.strip_prefix("claude_"))
        .unwrap_or(session_id);
    if trimmed == raw_id {
        return None;
    }
    Some(truncate_utf16(trimmed, 96))
}

fn fallback_usage_session_label(workspace: &str, session_id: &str) -> String {
    let short_id: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if short_id.is_empty() {
        truncate_utf16(workspace, 96)
    } else if workspace.is_empty() || workspace == "Workspace" {
        format!("会话 #{short_id}")
    } else {
        truncate_utf16(&format!("{workspace} · #{short_id}"), 96)
    }
}

fn resolve_usage_session_titles(
    sessions: &[&crate::usage_ledger::SessionRow],
) -> HashMap<String, String> {
    let mut titles = HashMap::new();
    if sessions.is_empty() {
        return titles;
    }
    let needed: std::collections::HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();

    for item in crate::remote_host::cached_local_store_sessions().iter() {
        let Some(raw_id) = item
            .get("id")
            .or_else(|| item.get("session_id"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let bare_id = raw_id
            .strip_prefix("antigravity_")
            .or_else(|| raw_id.strip_prefix("claude_"))
            .or_else(|| raw_id.strip_prefix("acp_"))
            .unwrap_or(raw_id);
        let matched_key = if needed.contains(raw_id) {
            raw_id
        } else if needed.contains(bare_id) {
            bare_id
        } else {
            continue;
        };
        let raw_title = item
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| item.get("name").and_then(Value::as_str));
        if let Some(title) = raw_title.and_then(|t| normalize_session_title(t, matched_key)) {
            titles.entry(matched_key.to_owned()).or_insert(title);
        }
    }

    if sessions.iter().any(|s| s.agent == "codex")
        && let Some(home) = crate::collectors::home_dir()
    {
        for root in crate::usage_ledger::codex_homes(&home) {
            let indexed = crate::collectors::codex_rollout::load_codex_session_index(&root);
            for session in sessions.iter().filter(|session| session.agent == "codex") {
                if !titles.contains_key(&session.id)
                    && let Some(title) = indexed
                        .get(&session.id)
                        .and_then(|raw| normalize_session_title(raw, &session.id))
                {
                    titles.insert(session.id.clone(), title);
                }
            }
        }
    }

    titles
}

fn build_compact_usage_value(
    digest: &crate::usage_ledger::LedgerDigest,
    summary_only: bool,
) -> Value {
    let series: Vec<Value> = digest
        .series
        .iter()
        .rev()
        .take(MAX_INSIGHTS_SERIES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|p| {
            json!({
                "t": p.t,
                "calls": p.calls,
                "input": p.input,
                "output": p.output,
                "cache_read": p.cache_read,
                "cache_write": p.cache_write,
                "tokens": p.tokens,
                "cost": finite_f64(p.cost),
                "errors": p.errors,
                "decode_out": p.timing.decode_out,
                "decode_ms": p.timing.decode_ms,
                "decode_n": p.timing.decode_n,
                "ttft_ms": p.timing.ttft_ms,
                "ttft_n": p.timing.ttft_n,
                "floor_out": p.timing.floor_out,
                "floor_ms": p.timing.floor_ms,
                "floor_n": p.timing.floor_n,
            })
        })
        .collect();

    let project_rank = |rows: &[crate::usage_ledger::RankRow]| -> Vec<Value> {
        rows.iter()
            .take(MAX_INSIGHTS_RANK_ROWS)
            .map(|r| {
                let mut obj = json!({
                    "id": truncate_utf16(&r.id, 128),
                    "name": truncate_utf16(&r.name, 128),
                    "calls": r.calls,
                    "input": r.input,
                    "output": r.output,
                    "cache_read": r.cache_read,
                    "cache_write": r.cache_write,
                    "tokens": r.tokens,
                    "cost": finite_f64(r.cost),
                    "errors": r.errors,
                    "decode_out": r.timing.decode_out,
                    "decode_ms": r.timing.decode_ms,
                    "decode_n": r.timing.decode_n,
                    "ttft_ms": r.timing.ttft_ms,
                    "ttft_n": r.timing.ttft_n,
                    "floor_out": r.timing.floor_out,
                    "floor_ms": r.timing.floor_ms,
                    "floor_n": r.timing.floor_n,
                });
                if !r.agent.is_empty() {
                    obj["agent"] = json!(truncate_utf16(&r.agent, 64));
                }
                obj
            })
            .collect()
    };

    let heat_limit = if summary_only {
        MAX_INSIGHTS_SUMMARY_HEAT_DAYS
    } else {
        MAX_INSIGHTS_HEAT_DAYS
    };
    let heat: Vec<Value> = digest
        .heat
        .iter()
        .rev()
        .take(heat_limit)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|d| {
            json!({
                "date": truncate_utf16(&d.date, 16),
                "calls": d.calls,
                "tokens": d.tokens,
                "cost": finite_f64(d.cost),
                "errors": d.errors,
            })
        })
        .collect();

    let session_rows: Vec<Value> = if summary_only {
        Vec::new()
    } else {
        let mut sorted_sessions: Vec<&crate::usage_ledger::SessionRow> =
            digest.session_rows.iter().collect();
        sorted_sessions.sort_by(|a, b| {
            b.cost
                .total_cmp(&a.cost)
                .then_with(|| b.tokens.cmp(&a.tokens))
                .then_with(|| b.last.cmp(&a.last))
        });
        let top_sessions: Vec<&crate::usage_ledger::SessionRow> = sorted_sessions
            .into_iter()
            .take(MAX_INSIGHTS_SESSION_ROWS)
            .collect();
        let title_map = resolve_usage_session_titles(&top_sessions);
        top_sessions
            .into_iter()
            .map(|s| {
                let models: Vec<String> = s
                    .models
                    .iter()
                    .take(4)
                    .map(|m| truncate_utf16(m, 96))
                    .collect();
                let workspace = sanitize_workspace_label(&s.cwd);
                let label = title_map
                    .get(&s.id)
                    .cloned()
                    .unwrap_or_else(|| fallback_usage_session_label(&workspace, &s.id));
                let mut row = json!({
                    "id": truncate_utf16(&s.id, 128),
                    "agent": truncate_utf16(s.agent, 64),
                    "agent_name": truncate_utf16(s.agent_name, 64),
                    "label": label,
                    "calls": s.calls,
                    "tokens": s.tokens,
                    "cost": finite_f64(s.cost),
                    "errors": s.errors,
                    "first": s.first,
                    "last": s.last,
                    "model": truncate_utf16(&s.model, 96),
                    "models": models,
                    "context": s.context,
                });
                if !workspace.is_empty() && workspace != "Workspace" {
                    row["workspace"] = json!(workspace);
                }
                row
            })
            .collect()
    };

    json!({
        "period": digest.period,
        "from": digest.from,
        "to": digest.to,
        "heat_from": digest.heat_from,
        "heat_to": digest.heat_to,
        "calls": digest.calls,
        "sessions": digest.sessions,
        "input": digest.input,
        "output": digest.output,
        "cache_read": digest.cache_read,
        "cache_write": digest.cache_write,
        "tokens": digest.tokens,
        "cost": finite_f64(digest.cost),
        "errors": digest.errors,
        "recovered": digest.recovered,
        "retried": digest.retried,
        "decode_out": digest.timing.decode_out,
        "decode_ms": digest.timing.decode_ms,
        "decode_n": digest.timing.decode_n,
        "ttft_ms": digest.timing.ttft_ms,
        "ttft_n": digest.timing.ttft_n,
        "floor_out": digest.timing.floor_out,
        "floor_ms": digest.timing.floor_ms,
        "floor_n": digest.timing.floor_n,
        "series": series,
        "by": {
            "model": project_rank(&digest.by.model),
            "agent": project_rank(&digest.by.agent),
            "provider": project_rank(&digest.by.provider),
        },
        "heat": heat,
        "session_rows": session_rows,
    })
}

pub(crate) fn build_sanitized_capabilities_value(
    caps: &crate::collectors::capabilities::CapabilitiesSummary,
) -> Value {
    let skills: Vec<Value> = caps
        .skills
        .iter()
        .take(MAX_INSIGHTS_SKILLS)
        .map(|s| {
            let agents: Vec<String> = s
                .agents
                .iter()
                .take(8)
                .map(|a| truncate_utf16(a, 64))
                .collect();
            json!({
                "id": truncate_utf16(&s.id, 128),
                "name": truncate_utf16(&s.name, 128),
                "description": truncate_utf16(&s.description, 320),
                "source": truncate_utf16(&s.source, 64),
                "agents": agents,
                "enabled": s.enabled,
                "has_scripts": s.has_scripts,
            })
        })
        .collect();

    let mcp_servers: Vec<Value> = caps
        .mcp_servers
        .iter()
        .take(MAX_INSIGHTS_MCP_SERVERS)
        .map(|m| {
            let agents: Vec<String> = m
                .agents
                .iter()
                .take(8)
                .map(|a| truncate_utf16(a, 64))
                .collect();
            let mut obj = json!({
                "id": truncate_utf16(&m.id, 128),
                "name": truncate_utf16(&m.name, 128),
                "transport": truncate_utf16(&m.transport, 32),
                "args": sanitize_mcp_args(&m.args),
                "env_keys": sorted_sanitized_keys(&m.env),
                "header_keys": sorted_sanitized_keys(&m.headers),
                "source": truncate_utf16(&m.source, 64),
                "agents": agents,
                "status": truncate_utf16(&m.status, 32),
            });
            if let Some(cmd) = m.command.as_deref().and_then(sanitize_command_name) {
                obj["command"] = json!(cmd);
            }
            if let Some(url) = m.url.as_deref().and_then(sanitize_mcp_url) {
                obj["url"] = json!(url);
            }
            obj
        })
        .collect();

    let hooks: Vec<Value> = caps
        .hooks
        .iter()
        .take(MAX_INSIGHTS_HOOKS)
        .map(|h| {
            let agents: Vec<String> = h
                .agents
                .iter()
                .take(8)
                .map(|a| truncate_utf16(a, 64))
                .collect();
            let mut obj = json!({
                "id": truncate_utf16(&h.id, 128),
                "name": truncate_utf16(&h.name, 128),
                "event": truncate_utf16(&h.event, 64),
                "event_display": truncate_utf16(&h.event_display, 64),
                "timeout_sec": h.timeout_sec,
                "source": truncate_utf16(&h.source, 64),
                "agents": agents,
                "enabled": h.enabled,
            });
            if let Some(ref matcher) = h.matcher
                && !matcher.trim().is_empty()
            {
                obj["matcher"] = json!(truncate_utf16(matcher.trim(), 96));
            }
            if let Some(preview) = sanitize_hook_command_preview(&h.command) {
                obj["command_preview"] = json!(preview);
            }
            obj
        })
        .collect();

    json!({
        "skills": skills,
        "mcp_servers": mcp_servers,
        "hooks": hooks,
        "total_skills": caps.total_skills,
        "total_mcp_servers": caps.total_mcp_servers,
        "total_hooks": caps.total_hooks,
    })
}

pub(crate) fn execute_insights_command(
    cmd: &RemoteInsightsCommand,
    codex_binary: Option<&Path>,
) -> Value {
    let force = cmd.force.unwrap_or(false);
    match cmd.action.as_str() {
        "usage" => {
            let Some(period_key) = normalize_period_key(cmd.period.as_deref()) else {
                return insights_error_frame(&cmd.request_id, "usage", "invalid_usage_period");
            };
            if !crate::usage_ledger::prepare_remote_usage() {
                return insights_error_frame(&cmd.request_id, "usage", "usage_indexing");
            }
            let period = crate::usage_ledger::Period::parse(Some(period_key));
            let (_gen, digest) = crate::usage_ledger::digest_cached_remote(period, 0, force);
            let summary_only = cmd.summary_only.unwrap_or(false);
            let usage = build_compact_usage_value(digest.as_ref(), summary_only);
            json!({
                "type": "insights_result",
                "request_id": cmd.request_id,
                "action": "usage",
                "period": period_key,
                "ok": true,
                "usage": usage,
            })
        }
        "capabilities" => {
            if force {
                crate::collectors::capabilities::invalidate_capabilities_cache();
            }
            let caps = crate::collectors::capabilities::discover_capabilities(None);
            let sanitized_caps = build_sanitized_capabilities_value(&caps);
            let (plugins, _) = crate::plugins::list_local_plugins_view_cached();
            let agents = probe_available_agents(codex_binary, &plugins);
            json!({
                "type": "insights_result",
                "request_id": cmd.request_id,
                "action": "capabilities",
                "ok": true,
                "capabilities": sanitized_caps,
                "agents": agents,
            })
        }
        other => insights_error_frame(&cmd.request_id, other, "unsupported_insights_action"),
    }
}

pub(crate) fn handle_insights_command_frame(
    epoch: u64,
    frame: &Value,
    queue_control: &mut impl FnMut(NetworkSend),
    insights_pool: Option<&InsightsWorkerPool>,
    codex_binary: Option<&Path>,
) {
    let Ok(cmd) = serde_json::from_value::<RemoteInsightsCommand>(frame.clone()) else {
        if let Some(req_id) = frame.get("request_id").and_then(Value::as_str) {
            queue_control(NetworkSend::InsightsResponse(
                epoch,
                insights_error_frame(req_id, "usage", "invalid_insights_command"),
            ));
        }
        return;
    };
    if cmd.request_id.trim().is_empty() || cmd.request_id.len() > 128 {
        return;
    }
    if let Some(pool) = insights_pool {
        if let Err(rejected) = pool.submit(epoch, cmd) {
            queue_control(NetworkSend::InsightsResponse(
                epoch,
                insights_error_frame(&rejected.request_id, &rejected.action, "insights_busy"),
            ));
        }
        return;
    }
    let payload = execute_insights_command(&cmd, codex_binary);
    queue_control(NetworkSend::InsightsResponse(epoch, payload));
}

#[cfg(test)]
#[path = "insights_commands_tests.rs"]
mod tests;
