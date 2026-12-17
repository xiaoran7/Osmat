use super::*;

pub(crate) const MAX_SESSION_ID_CHARS: usize = 160;
pub(crate) const MAX_CONVERSATION_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_CONVERSATION_MESSAGES: usize = 300;
/// Response budget for one IPC frame (`MAX_DAEMON_FRAME_BYTES` is 1 MiB);
/// keeps the serialized preview comfortably inside a single frame.
pub(crate) const MAX_CONVERSATION_RESPONSE_BYTES: usize = 512 * 1024;

pub(crate) struct CachedConversationEntry {
    pub(crate) fingerprints: Vec<(PathBuf, u64, Option<SystemTime>)>,
    pub(crate) messages: std::sync::Arc<Vec<Value>>,
    pub(crate) incremental: Option<super::incremental::IncrementalTranscriptState>,
}

pub(crate) fn conversation_cache() -> &'static RwLock<
    crate::lru_cache::BoundedLruCache<(PathBuf, AgentType, String), CachedConversationEntry>,
> {
    static CACHE: OnceLock<
        RwLock<
            crate::lru_cache::BoundedLruCache<
                (PathBuf, AgentType, String),
                CachedConversationEntry,
            >,
        >,
    > = OnceLock::new();
    CACHE.get_or_init(|| {
        RwLock::new(crate::lru_cache::BoundedLruCache::with_ttl(
            2,
            Duration::from_secs(6),
        ))
    })
}

pub(crate) fn reclaim_conversation_caches() {
    if let Ok(mut guard) = conversation_cache().write() {
        guard.purge_expired();
    }
    if let Ok(mut guard) = claude_path_index().write()
        && guard
            .as_ref()
            .is_some_and(|(ts, _, _, _)| ts.elapsed() >= Duration::from_secs(30))
    {
        *guard = None;
    }
    if let Ok(mut guard) = codex_path_index().write()
        && guard
            .as_ref()
            .is_some_and(|(ts, _, _, _)| ts.elapsed() >= Duration::from_secs(30))
    {
        *guard = None;
    }
}

fn is_watched_claude_root(projects_root: &Path) -> bool {
    if !crate::live_watcher::is_watching_claude() {
        return false;
    }
    if crate::collectors::home_dir()
        .is_some_and(|home| projects_root == home.join(".claude").join("projects"))
    {
        return true;
    }
    if crate::collectors::discover_claude_config_dir()
        .is_ok_and(|cfg| projects_root == cfg.join("projects"))
    {
        return true;
    }
    crate::usage_ledger::claude_transcript_roots()
        .into_iter()
        .any(|(cfg, _)| projects_root == cfg.join("projects"))
}

fn is_watched_codex_root(codex_root: &Path) -> bool {
    crate::live_watcher::is_watching_codex()
        && crate::collectors::home_dir().is_some_and(|home| {
            crate::usage_ledger::codex_homes(&home)
                .into_iter()
                .any(|watched| codex_root == watched)
        })
}

pub(crate) fn claude_path_index()
-> &'static RwLock<Option<(Instant, Option<u64>, PathBuf, HashMap<String, PathBuf>)>> {
    static INDEX: OnceLock<
        RwLock<Option<(Instant, Option<u64>, PathBuf, HashMap<String, PathBuf>)>>,
    > = OnceLock::new();
    INDEX.get_or_init(|| RwLock::new(None))
}

pub(crate) fn ensure_claude_path_index(projects_root: &Path) -> bool {
    let cur_watched_seq =
        is_watched_claude_root(projects_root).then(crate::live_watcher::fs_change_seq_claude);
    if let Ok(guard) = claude_path_index().read() {
        if let Some((cached_at, cached_watched_seq, ref cached_root, ref map)) = *guard {
            if cached_root == projects_root
                && cached_at.elapsed() < Duration::from_secs(30)
                && !map.is_empty()
            {
                match (cached_watched_seq, cur_watched_seq) {
                    // Actively watched root with zero filesystem events since index build:
                    // index is guaranteed fresh, so callers can skip fallback walks on miss.
                    (Some(a), Some(b)) if a == b => return true,
                    // Unwatched root (macOS, custom home, or tests): reuse the warm index
                    // for hits, but return `false` so misses fall back to scanning disk.
                    (None, None) => return false,
                    // Watcher fired or coverage changed -> fall through and rebuild index.
                    _ => {}
                }
            }
        }
    }

    let mut map = HashMap::new();
    populate_claude_index(projects_root, 0, &mut map);
    if let Ok(mut guard) = claude_path_index().write() {
        *guard = Some((
            Instant::now(),
            cur_watched_seq,
            projects_root.to_path_buf(),
            map,
        ));
    }
    true
}

pub(crate) struct CodexPathIndex {
    pub(crate) list: Vec<(String, PathBuf)>,
    pub(crate) by_id: HashMap<String, Vec<PathBuf>>,
}

impl CodexPathIndex {
    pub(crate) fn insert_path(&mut self, path: PathBuf) {
        let Some(name) = path.file_name().and_then(|v| v.to_str()).map(str::to_owned) else {
            return;
        };
        let stem = name
            .strip_suffix(".jsonl.zst")
            .or_else(|| name.strip_suffix(".jsonl"))
            .unwrap_or(&name);
        let entry = self.by_id.entry(stem.to_owned()).or_default();
        if !entry.contains(&path) {
            entry.push(path.clone());
        }
        if stem.len() > 37 && stem.as_bytes()[stem.len() - 37] == b'-' {
            let tail = &stem[stem.len() - 36..];
            if tail.as_bytes()[8] == b'-'
                && tail.as_bytes()[13] == b'-'
                && tail.as_bytes()[18] == b'-'
                && tail.as_bytes()[23] == b'-'
            {
                let tail_entry = self.by_id.entry(tail.to_owned()).or_default();
                if !tail_entry.contains(&path) {
                    tail_entry.push(path.clone());
                }
            }
        }
        if !self.list.iter().any(|(_, existing)| existing == &path) {
            self.list.push((name, path));
        }
    }

    fn from_list(list: Vec<(String, PathBuf)>) -> Self {
        let mut by_id: HashMap<String, Vec<PathBuf>> = HashMap::with_capacity(list.len());
        for (name, path) in &list {
            let stem = name
                .strip_suffix(".jsonl.zst")
                .or_else(|| name.strip_suffix(".jsonl"))
                .unwrap_or(name);
            by_id.entry(stem.to_owned()).or_default().push(path.clone());
            if stem.len() > 37 && stem.as_bytes()[stem.len() - 37] == b'-' {
                let tail = &stem[stem.len() - 36..];
                if tail.as_bytes()[8] == b'-'
                    && tail.as_bytes()[13] == b'-'
                    && tail.as_bytes()[18] == b'-'
                    && tail.as_bytes()[23] == b'-'
                {
                    by_id.entry(tail.to_owned()).or_default().push(path.clone());
                }
            }
        }
        Self { list, by_id }
    }
}

pub(crate) fn codex_path_index()
-> &'static RwLock<Option<(Instant, Option<u64>, PathBuf, CodexPathIndex)>> {
    static INDEX: OnceLock<RwLock<Option<(Instant, Option<u64>, PathBuf, CodexPathIndex)>>> =
        OnceLock::new();
    INDEX.get_or_init(|| RwLock::new(None))
}

pub(crate) fn ensure_codex_path_index(codex_root: &Path) -> bool {
    let cur_watched_seq =
        is_watched_codex_root(codex_root).then(crate::live_watcher::fs_change_seq_codex);
    if let Ok(guard) = codex_path_index().read() {
        if let Some((cached_at, cached_watched_seq, ref cached_root, ref index)) = *guard {
            if cached_root == codex_root
                && cached_at.elapsed() < Duration::from_secs(30)
                && !index.list.is_empty()
            {
                match (cached_watched_seq, cur_watched_seq) {
                    (Some(a), Some(b)) if a == b => return true,
                    (None, None) => return false,
                    _ => {}
                }
            }
        }
    }

    let mut list = Vec::new();
    let sessions_dir = codex_root.join("sessions");
    let archived_dir = codex_root.join("archived_sessions");
    if sessions_dir.is_dir() {
        populate_codex_index(&sessions_dir, 0, &mut list);
    }
    if archived_dir.is_dir() {
        populate_codex_index(&archived_dir, 0, &mut list);
    }
    let index = CodexPathIndex::from_list(list);
    if let Ok(mut guard) = codex_path_index().write() {
        *guard = Some((
            Instant::now(),
            cur_watched_seq,
            codex_root.to_path_buf(),
            index,
        ));
    }
    true
}

fn populate_codex_index(root: &Path, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    if depth > 7 {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            populate_codex_index(&path, depth + 1, out);
        } else if let Some(name) = path.file_name().and_then(|v| v.to_str())
            && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))
        {
            out.push((name.to_string(), path));
        }
    }
}

fn populate_claude_index(root: &Path, depth: usize, map: &mut HashMap<String, PathBuf>) {
    if depth > 3 {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|v| v.to_str()) == Some("jsonl") {
            if let Some(stem) = path.file_stem().and_then(|v| v.to_str()) {
                map.entry(stem.to_string()).or_insert(path);
            }
        } else if path.is_dir() {
            let dir_name = entry.file_name();
            if dir_name == "subagents" || dir_name == "workflows" {
                continue;
            }
            populate_claude_index(&path, depth + 1, map);
        }
    }
}

pub fn validate_session_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.chars().count() > MAX_SESSION_ID_CHARS
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err("invalid_session_id");
    }
    Ok(())
}
