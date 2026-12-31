use std::{
    collections::HashMap,
    fs,
    io::BufReader,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, RwLock},
    time::SystemTime,
};

use serde::Deserialize;

use crate::collectors::{JsonOptStr, MAX_SESSION_TITLE_CHARS, metadata_label};

type SessionTitles = Arc<HashMap<String, String>>;
type SessionIndexCache = Option<(PathBuf, u64, Option<SystemTime>, SessionTitles)>;

fn session_index_cache() -> &'static RwLock<SessionIndexCache> {
    static CACHE: OnceLock<RwLock<SessionIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

pub(super) fn clear() {
    if let Ok(mut guard) = session_index_cache().write() {
        *guard = None;
    }
}

/// Reads the authoritative Codex thread titles from `session_index.jsonl`.
pub(crate) fn load_codex_session_index(codex_root: &Path) -> SessionTitles {
    let index_path = codex_root.join("session_index.jsonl");
    let Ok(meta) = fs::metadata(&index_path) else {
        return SessionTitles::default();
    };
    let len = meta.len();
    let mtime = meta.modified().ok();
    if let Ok(guard) = session_index_cache().read()
        && let Some((ref cached_path, cached_len, cached_mtime, ref map)) = *guard
        && cached_path == &index_path
        && cached_len == len
        && cached_mtime == mtime
    {
        return Arc::clone(map);
    }

    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct IndexRow<'a> {
        #[serde(borrow)]
        id: JsonOptStr<'a>,
        #[serde(borrow)]
        thread_name: JsonOptStr<'a>,
    }

    let Ok(file) = fs::File::open(&index_path) else {
        return SessionTitles::default();
    };
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();
    let mut out = HashMap::new();
    loop {
        buf.clear();
        match crate::usage_ledger::read_bounded_ledger_line(&mut reader, &mut buf, 256 * 1024) {
            Ok((0, _, _)) => break,
            Ok((_, _, true)) => continue,
            Ok(_) => {}
            Err(_) => break,
        }
        let Ok(row) = serde_json::from_slice::<IndexRow<'_>>(&buf) else {
            continue;
        };
        if let (Some(id), Some(name)) = (row.id.as_deref(), row.thread_name.as_deref()) {
            let clean_id = id.trim();
            if !clean_id.is_empty()
                && let Some(clean_name) = metadata_label(name, MAX_SESSION_TITLE_CHARS)
            {
                out.insert(clean_id.to_owned(), clean_name);
            }
        }
    }
    let out = Arc::new(out);
    if let Ok(mut guard) = session_index_cache().write() {
        *guard = Some((index_path, len, mtime, Arc::clone(&out)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_refresh_preserves_in_flight_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session_index.jsonl");
        fs::write(&path, r#"{"id":"session","thread_name":"Old"}"#).unwrap();
        let old = load_codex_session_index(dir.path());
        fs::write(&path, r#"{"id":"session","thread_name":"Updated"}"#).unwrap();
        let new = load_codex_session_index(dir.path());
        assert_eq!(old["session"], "Old");
        assert_eq!(new["session"], "Updated");
        fs::remove_file(path).unwrap();
        assert!(load_codex_session_index(dir.path()).is_empty());
    }
}
