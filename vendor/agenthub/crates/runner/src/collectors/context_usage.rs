use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use super::*;

/// Resolves the latest known context usage (`used` and `window` tokens) for a
/// local native session so resumed/restored sessions immediately report their
/// real context fullness to the remote console.
pub fn lookup_session_context_usage(
    home: &Path,
    agent_type: crate::domain::AgentType,
    session_id: &str,
    workspace: Option<&Path>,
) -> Option<ContextUsage> {
    let raw_id = session_id
        .strip_prefix("claude_")
        .or_else(|| session_id.strip_prefix("codex_"))
        .or_else(|| session_id.strip_prefix("antigravity_"))
        .unwrap_or(session_id);
    if !validate_safe_session_id(raw_id) {
        return None;
    }

    match agent_type {
        crate::domain::AgentType::ClaudeCode | crate::domain::AgentType::ClaudeDesktop => {
            if let Some(usage) = cached_claude_context_usage(raw_id) {
                return Some(usage);
            }
            let path = workspace
                .and_then(|ws| {
                    crate::conversation::find_claude_workspace_transcript(home, ws, raw_id)
                })
                .or_else(|| {
                    let config_dir =
                        discover_claude_config_dir().unwrap_or_else(|_| home.join(".claude"));
                    crate::conversation::find_transcript_file(
                        &config_dir.join("projects"),
                        raw_id,
                        0,
                    )
                })?;
            let ctx = read_claude_session_context(&path, "Claude transcript context").ok()??;
            let used = ctx.context_used_tokens.filter(|v| *v > 0)?;
            Some(ContextUsage {
                used,
                window: ctx.context_window_tokens.filter(|v| *v > 0),
            })
        }
        crate::domain::AgentType::Codex => {
            let codex_dir = resolve_codex_home_for(home);
            let db_path = discover_codex_state_database_in(&codex_dir).ok()??;
            let usage_for = |id| {
                codex_context::lookup_codex_session_context_from(&db_path, id)
                    .ok()
                    .flatten()
                    .and_then(context_usage_from_local_session)
            };
            usage_for(raw_id).or_else(|| {
                (raw_id != session_id)
                    .then_some(session_id)
                    .and_then(usage_for)
            })
        }
        crate::domain::AgentType::Antigravity => discover_antigravity_homes_for(home)
            .into_iter()
            .find_map(|root| {
                let context = antigravity::lookup_antigravity_session_context_from(&root, raw_id)?;
                context_usage_from_local_session(context)
            }),
        crate::domain::AgentType::DeepseekHarness | crate::domain::AgentType::Plugin(_) => None,
    }
}

fn context_usage_from_local_session(context: LocalSessionContext) -> Option<ContextUsage> {
    Some(ContextUsage {
        used: context
            .context_used_tokens
            .or(context.session_total_tokens)
            .filter(|value| *value > 0)?,
        window: context.context_window_tokens.filter(|value| *value > 0),
    })
}

fn resolve_codex_home_for(home: &Path) -> PathBuf {
    if let Some(env_path) = std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        && (home_dir().as_deref() == Some(home) || env_path.starts_with(home))
    {
        return env_path;
    }
    home.join(".codex")
}

fn discover_antigravity_homes_for(home: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    let mut push_if_dir = |p: PathBuf| {
        if p.is_dir() && seen.insert(p.clone()) {
            roots.push(p);
        }
    };
    if let Some(env_path) = std::env::var_os("ANTIGRAVITY_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        && (home_dir().as_deref() == Some(home) || env_path.starts_with(home))
    {
        push_if_dir(env_path);
    }
    push_if_dir(home.join(".gemini").join("antigravity"));
    push_if_dir(home.join(".gemini").join("antigravity-cli"));
    push_if_dir(home.join(".antigravity"));
    if home.join("brain").is_dir() {
        push_if_dir(home.to_path_buf());
    }
    roots
}
