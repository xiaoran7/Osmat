//! Magpie-grade Workspace Discovery and Aggregation Engine.
//!
//! Unlike static or shallow directory scanners, this module dynamically aggregates all
//! workspaces from the authoritative session records of all installed AI agent platforms:
//! - Claude Code (`~/.claude/projects/*/` and `.jsonl` transcript records)
//! - OpenAI Codex (`~/.codex/state_5.db` and rollout thread contexts)
//! - ZCode (`~/.zcode/cli/db/db.sqlite` session table)
//! - Antigravity (`~/.gemini/antigravity/brain/*/transcript.jsonl`)
//! - Grok Build (`~/.grok/sessions/*/*/summary.json`)
//!
//! It performs robust path normalization (stripping Windows `\\?\` UNC prefixes,
//! standardizing separators, resolving drive letter casing, and deduplicating aliases),
//! calculates per-workspace session counts, determines the latest active timestamp,
//! identifies participating agents, and detects Git repository status.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
    time::{Duration, Instant, UNIX_EPOCH},
};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// An aggregated workspace discovered from agent session histories.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredWorkspace {
    /// Canonical normalized physical directory path (e.g. `C:\Projects\workspace\agenthub`).
    pub path: String,
    /// Friendly human-readable folder name (e.g. `agenthub`).
    pub name: String,
    /// Total number of sessions linked to this workspace across all agents.
    pub session_count: usize,
    /// Epoch timestamp in milliseconds of the latest session activity.
    pub last_active_at_ms: i64,
    /// Formatted relative or readable active time.
    pub last_active_str: String,
    /// List of agent platforms that have run in this workspace.
    pub agents: Vec<String>,
    /// Whether this workspace contains a `.git` repository folder.
    pub is_git: bool,
}

fn normalized_path_cache()
-> &'static RwLock<super::lru_cache::BoundedLruCache<String, Option<String>>> {
    static CACHE: OnceLock<RwLock<super::lru_cache::BoundedLruCache<String, Option<String>>>> =
        OnceLock::new();
    CACHE.get_or_init(|| {
        RwLock::new(super::lru_cache::BoundedLruCache::with_ttl(
            256,
            Duration::from_secs(120),
        ))
    })
}

pub(crate) fn clear_workspace_idle_caches() {
    if let Ok(mut guard) = normalized_path_cache().write() {
        guard.purge_expired();
    }
    if let Ok(mut guard) = workspace_cache().write() {
        if guard
            .as_ref()
            .is_some_and(|(ts, _)| ts.elapsed() >= Duration::from_secs(60))
        {
            *guard = None;
        }
    }
    if let Ok(mut guard) = claude_project_cwd_cache().write() {
        guard.clear_and_shrink();
    }
}

/// Normalizes raw directory paths from various session formats into a clean, canonical path.
pub fn normalize_workspace_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return None;
    }

    if let Ok(guard) = normalized_path_cache().read()
        && let Some(cached) = guard.get(trimmed)
    {
        return cached.clone();
    }

    #[cfg(windows)]
    let normalized = {
        // Strip UNC/extended prefixes
        let clean = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
        let clean = clean.strip_prefix(r"\\.\").unwrap_or(clean);

        let path = PathBuf::from(clean);
        // If the path exists on disk, canonicalize it to resolve actual disk casing
        let canonical = dunce::canonicalize(&path).unwrap_or(path);

        let s = canonical.to_string_lossy().to_string();
        let s_clean = s.strip_prefix(r"\\?\").unwrap_or(&s);
        let mut norm = s_clean.replace('/', "\\");

        // Standardize drive letter to uppercase (e.g. "d:\" -> "D:\")
        if norm.len() >= 2 && norm.as_bytes()[1] == b':' {
            let first = norm.chars().next().unwrap().to_ascii_uppercase();
            norm.replace_range(0..1, &first.to_string());
        }

        // Strip trailing slash unless it's a root drive like "C:\"
        if norm.len() > 3 && norm.ends_with('\\') {
            norm.pop();
        }
        norm
    };

    #[cfg(not(windows))]
    let normalized = {
        let path = PathBuf::from(trimmed);
        let canonical = dunce::canonicalize(&path).unwrap_or(path);
        let mut norm = canonical.to_string_lossy().into_owned();
        while norm.len() > 1 && norm.ends_with('/') {
            norm.pop();
        }
        norm
    };

    let res = Some(normalized);
    if let Ok(mut guard) = normalized_path_cache().write() {
        guard.insert(trimmed.to_string(), res.clone());
    }
    res
}

/// Derives a clean workspace display name from its path.
pub fn derive_workspace_name(path_str: &str) -> String {
    let trimmed = path_str.trim().trim_end_matches(['/', '\\']);
    if let Some(segment) = trimmed.rsplit(['/', '\\']).next() {
        if !segment.is_empty() {
            return segment.to_string();
        }
    }
    path_str.to_string()
}

/// Formats millisecond timestamp into human-readable relative time string.
pub fn format_relative_time(epoch_ms: i64) -> String {
    if epoch_ms <= 0 {
        return "未知".to_string();
    }

    let now_ms = Utc::now().timestamp_millis();
    let diff_ms = now_ms.saturating_sub(epoch_ms);

    if diff_ms < 60_000 {
        "刚刚".to_string()
    } else if diff_ms < 3_600_000 {
        format!("{} 分钟前", diff_ms / 60_000)
    } else if diff_ms < 86_400_000 {
        format!("{} 小时前", diff_ms / 3_600_000)
    } else if diff_ms < 86_400_000 * 30 {
        format!("{} 天前", diff_ms / 86_400_000)
    } else if let Some(dt) = DateTime::from_timestamp_millis(epoch_ms) {
        dt.format("%Y-%m-%d").to_string()
    } else {
        "历史会话".to_string()
    }
}

/// Internal workspace accumulator.
#[derive(Default)]
struct WorkspaceAccumulator {
    path: String,
    name: String,
    session_count: usize,
    last_active_at_ms: i64,
    agents: HashSet<String>,
    is_git: bool,
}

fn workspace_cache() -> &'static RwLock<Option<(Instant, Vec<DiscoveredWorkspace>)>> {
    static CACHE: OnceLock<RwLock<Option<(Instant, Vec<DiscoveredWorkspace>)>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

/// Explicitly invalidates the cached workspace list.
pub fn invalidate_workspace_cache() {
    if let Ok(mut guard) = workspace_cache().write() {
        *guard = None;
    }
}

/// Discovers and aggregates all workspaces across all supported agents.
pub fn discover_all_workspaces() -> Vec<DiscoveredWorkspace> {
    if let Ok(guard) = workspace_cache().read() {
        if let Some((cached_at, ref list)) = *guard {
            if cached_at.elapsed() < Duration::from_secs(20) {
                return list.clone();
            }
        }
    }

    let mut map: HashMap<String, WorkspaceAccumulator> = HashMap::new();

    // 1. Scan Claude Code projects
    scan_claude_workspaces(&mut map);

    // 2. Scan Codex local state database
    scan_codex_workspaces(&mut map);

    // 3. Scan Antigravity sessions
    scan_antigravity_workspaces(&mut map);

    // 4. Scan installed and enabled ACP plugins
    scan_plugin_workspaces(&mut map);

    // Convert accumulated map to sorted list
    let mut results: Vec<DiscoveredWorkspace> = map
        .into_values()
        .map(|acc| {
            let mut agent_list: Vec<String> = acc.agents.into_iter().collect();
            agent_list.sort();
            let relative_str = format_relative_time(acc.last_active_at_ms);

            DiscoveredWorkspace {
                path: acc.path,
                name: acc.name,
                session_count: acc.session_count,
                last_active_at_ms: acc.last_active_at_ms,
                last_active_str: relative_str,
                agents: agent_list,
                is_git: acc.is_git,
            }
        })
        .collect();

    // Sort by latest active activity descending; workspaces last touched in
    // the same second keep a stable order by path, so the ranking does not
    // reshuffle between snapshots (the map hands its values out unordered)
    results.sort_by(|a, b| {
        b.last_active_at_ms
            .cmp(&a.last_active_at_ms)
            .then_with(|| a.path.cmp(&b.path))
    });

    if let Ok(mut guard) = workspace_cache().write() {
        *guard = Some((Instant::now(), results.clone()));
    }
    results
}

fn add_workspace_record(
    map: &mut HashMap<String, WorkspaceAccumulator>,
    raw_path: &str,
    session_count: usize,
    last_active_ms: i64,
    agent_name: &str,
) {
    let Some(norm_path) = normalize_workspace_path(raw_path) else {
        return;
    };

    #[cfg(windows)]
    let key = norm_path.to_ascii_lowercase();
    #[cfg(not(windows))]
    let key = norm_path.clone();
    let entry = map.entry(key).or_insert_with(|| {
        let name = derive_workspace_name(&norm_path);
        let is_git = Path::new(&norm_path).join(".git").exists();
        WorkspaceAccumulator {
            path: norm_path,
            name,
            session_count: 0,
            last_active_at_ms: 0,
            agents: HashSet::new(),
            is_git,
        }
    });

    entry.session_count += session_count;
    if last_active_ms > entry.last_active_at_ms {
        entry.last_active_at_ms = last_active_ms;
    }
    entry.agents.insert(agent_name.to_string());
}

fn claude_project_cwd_cache()
-> &'static RwLock<super::lru_cache::BoundedLruCache<PathBuf, (PathBuf, i64, Option<String>)>> {
    static CACHE: OnceLock<
        RwLock<super::lru_cache::BoundedLruCache<PathBuf, (PathBuf, i64, Option<String>)>>,
    > = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(super::lru_cache::BoundedLruCache::new(256)))
}

fn extract_claude_project_cwd_cached(
    project_dir: &Path,
    latest_path: &Path,
    latest_mtime: i64,
) -> Option<String> {
    if let Ok(guard) = claude_project_cwd_cache().read()
        && let Some((c_path, c_mtime, c_cwd)) = guard.get(project_dir)
        && c_path == latest_path
        && *c_mtime == latest_mtime
    {
        return c_cwd.clone();
    }

    let mut extracted_cwd = None;
    if let Ok(file) = fs::File::open(latest_path) {
        use std::io::Read as _;
        // Read only a bounded 32 KiB prefix instead of unbounded lines so huge
        // base64 payloads never allocate megabytes just to find `"cwd":"..."`.
        let mut head = Vec::with_capacity(32 * 1024);
        if file.take(32 * 1024).read_to_end(&mut head).is_ok() {
            let text = String::from_utf8_lossy(&head);
            for line in text.lines().take(64) {
                if let Some(pos) = line.find(r#""cwd":""#) {
                    let rest = &line[pos + 7..];
                    if let Some(end_quote) = rest.find('"') {
                        let unescaped = rest[..end_quote].replace(r"\\", r"\");
                        if !unescaped.trim().is_empty() {
                            extracted_cwd = Some(unescaped);
                            break;
                        }
                    }
                }
            }
        }
    }

    if let Ok(mut guard) = claude_project_cwd_cache().write() {
        guard.insert(
            project_dir.to_path_buf(),
            (
                latest_path.to_path_buf(),
                latest_mtime,
                extracted_cwd.clone(),
            ),
        );
    }
    extracted_cwd
}

fn scan_claude_workspaces(map: &mut HashMap<String, WorkspaceAccumulator>) {
    let Some(home) = super::home_dir() else {
        return;
    };
    let projects_dir = home.join(".claude").join("projects");
    if !projects_dir.is_dir() {
        return;
    }

    let Ok(entries) = fs::read_dir(&projects_dir) else {
        return;
    };

    for entry in entries.flatten() {
        if !entry.file_type().map(|k| k.is_dir()).unwrap_or(false) {
            continue;
        }

        let dir_path = entry.path();
        let dir_name = entry.file_name().to_string_lossy().to_string();

        let Ok(files) = fs::read_dir(&dir_path) else {
            continue;
        };

        let mut jsonls = Vec::new();
        for file in files.flatten() {
            let p = file.path();
            if p.extension().and_then(|e| e.to_str()) == Some("jsonl")
                && file.file_type().map(|k| k.is_file()).unwrap_or(false)
            {
                let modified = file
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                jsonls.push((modified, p));
            }
        }

        if jsonls.is_empty() {
            continue;
        }

        // Sort descending by modified time to check the most recent session
        jsonls.sort_by_key(|(m, _)| std::cmp::Reverse(*m));
        let latest_mtime = jsonls.first().map(|(m, _)| *m).unwrap_or(0);
        let total_sessions = jsonls.len();

        // Extract real CWD from latest session jsonl (cached per project mtime)
        let extracted_cwd = jsonls.first().and_then(|(_, latest_path)| {
            extract_claude_project_cwd_cached(&dir_path, latest_path, latest_mtime)
        });

        // Fallback: decode directory name if cwd not found in sample lines
        let final_path = extracted_cwd.unwrap_or_else(|| {
            if dir_name.len() >= 3
                && dir_name.as_bytes()[1] == b'-'
                && dir_name.as_bytes()[2] == b'-'
            {
                let drive = dir_name.chars().next().unwrap().to_ascii_uppercase();
                let rest = &dir_name[3..];
                format!("{}:\\{}", drive, rest.replace('-', "\\"))
            } else {
                dir_name
            }
        });

        add_workspace_record(
            map,
            &final_path,
            total_sessions,
            latest_mtime,
            "Claude Code",
        );
    }
}

fn scan_plugin_workspaces(map: &mut HashMap<String, WorkspaceAccumulator>) {
    for item in crate::plugins::discover_all_plugin_sessions() {
        let Some(cwd) = item
            .get("cwd")
            .or_else(|| item.get("workspace_path"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let label = item
            .get("provider")
            .or_else(|| item.get("agent_name"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("plugin");
        let mtime = item
            .get("last_activity_at_ms")
            .or_else(|| item.get("time_updated"))
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        add_workspace_record(map, cwd, 1, mtime, label);
    }
}

fn scan_codex_workspaces(map: &mut HashMap<String, WorkspaceAccumulator>) {
    let Some(home) = super::home_dir() else {
        return;
    };
    let codex_dir = home.join(".codex");
    let Some(db_path) = [
        "state_5.sqlite",
        "state_5.db",
        "state_4.sqlite",
        "state.sqlite",
    ]
    .into_iter()
    .map(|name| codex_dir.join(name))
    .find(|path| path.is_file()) else {
        return;
    };

    let Ok(conn) = rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = conn.busy_timeout(Duration::from_millis(500));

    let mut stmt = match conn.prepare(
        "SELECT cwd, count(*), max(updated_at) FROM threads \
         WHERE cwd IS NOT NULL AND cwd != '' \
         GROUP BY cwd",
    ) {
        Ok(s) => s,
        Err(_) => return,
    };

    let rows = stmt.query_map([], |row| {
        let cwd: String = row.get(0)?;
        let count: i64 = row.get(1)?;
        let max_time: Option<i64> = row.get(2)?;
        let raw_time = max_time.unwrap_or(0);
        let updated_at = if raw_time > 0 && raw_time < 1_000_000_000_000 {
            raw_time * 1000
        } else {
            raw_time
        };
        Ok((cwd, count as usize, updated_at))
    });

    if let Ok(rows) = rows {
        for row in rows.flatten() {
            let (cwd, count, updated_at) = row;
            add_workspace_record(map, &cwd, count, updated_at, "Codex");
        }
    }
}

fn scan_antigravity_workspaces(map: &mut HashMap<String, WorkspaceAccumulator>) {
    if let Ok(entries) = super::collect_antigravity_sessions_for_remote() {
        for (_, cwd, _, mtime) in entries {
            if !cwd.trim().is_empty() {
                add_workspace_record(map, &cwd, 1, mtime, "Antigravity");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_workspace_path() {
        #[cfg(windows)]
        {
            assert_eq!(
                normalize_workspace_path(r"c:/nonexistent/AgentHub/Project/"),
                Some(r"C:\nonexistent\AgentHub\Project".to_string())
            );
            assert_eq!(
                normalize_workspace_path(r"\\?\C:\nonexistent\AgentHub\Project\"),
                Some(r"C:\nonexistent\AgentHub\Project".to_string())
            );
            assert_eq!(normalize_workspace_path(r"c:\"), Some(r"C:\".to_string()));
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                normalize_workspace_path("/nonexistent/AgentHub/Project/"),
                Some("/nonexistent/AgentHub/Project".to_string())
            );
            assert_eq!(normalize_workspace_path("/"), Some("/".to_string()));
        }
        assert_eq!(normalize_workspace_path("."), None);
        assert_eq!(normalize_workspace_path(".."), None);
        assert_eq!(normalize_workspace_path("   "), None);
    }
}
