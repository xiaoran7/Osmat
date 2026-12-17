use std::{
    collections::HashMap,
    fs::{self, Metadata},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};

use serde::{Deserialize, Serialize};

use super::CodexRolloutSummary;

const CATALOG_LIMIT: usize = 4_096;
const MAX_CATALOG_FILE_BYTES: u64 = 16 * 1024 * 1024;
const WRITE_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::collectors) struct FileStamp {
    pub(super) modified: SystemTime,
    len: u64,
    created: Option<SystemTime>,
}

impl FileStamp {
    pub(in crate::collectors) fn of(metadata: &Metadata) -> Option<Self> {
        Some(Self {
            modified: metadata.modified().ok()?,
            len: metadata.len(),
            created: metadata.created().ok(),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct StoredSummary {
    stamp: FileStamp,
    summary: CodexRolloutSummary,
}

struct CatalogCache {
    path: PathBuf,
    entries: HashMap<String, StoredSummary>,
    dirty: bool,
    last_write: Option<Instant>,
}

impl CatalogCache {
    fn open(path: PathBuf) -> Self {
        let entries = fs::metadata(&path)
            .ok()
            .filter(|meta| meta.is_file() && meta.len() <= MAX_CATALOG_FILE_BYTES)
            .and_then(|_| fs::read(&path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            entries,
            dirty: false,
            last_write: None,
        }
    }

    fn flush(&mut self) {
        if !self.dirty
            || self
                .last_write
                .is_some_and(|last| last.elapsed() < WRITE_INTERVAL)
        {
            return;
        }
        self.entries.retain(|path, _| Path::new(path).is_file());
        if self.entries.len() > CATALOG_LIMIT {
            let mut by_modification: Vec<_> = self.entries.iter().collect();
            by_modification.sort_unstable_by_key(|(_, entry)| entry.stamp.modified);
            let prune = by_modification
                .iter()
                .take(by_modification.len() - CATALOG_LIMIT)
                .map(|(path, _)| (*path).clone())
                .collect::<Vec<_>>();
            for path in prune {
                self.entries.remove(&path);
            }
        }
        if let Ok(bytes) = serde_json::to_vec(&self.entries)
            && bytes.len() as u64 <= MAX_CATALOG_FILE_BYTES
            && crate::device::write_private_file(&self.path, &bytes, ".codex-catalog-", true)
                .is_ok()
        {
            self.dirty = false;
            self.last_write = Some(Instant::now());
        }
    }
}

static CACHE: Mutex<Option<CatalogCache>> = Mutex::new(None);

fn with_catalog<T>(action: impl FnOnce(&mut CatalogCache) -> T) -> Option<T> {
    let path = crate::usage_ledger::active_index_db_path()?.with_extension("codex-catalog-v1.json");
    let mut cache = CACHE.lock().ok()?;
    if cache.as_ref().is_none_or(|cache| cache.path != path) {
        *cache = Some(CatalogCache::open(path));
    }
    cache.as_mut().map(action)
}

pub(in crate::collectors) fn read(path: &Path, stamp: &FileStamp) -> Option<CodexRolloutSummary> {
    let path = path.to_str()?;
    with_catalog(|cache| {
        let entry = cache.entries.get(path)?;
        (&entry.stamp == stamp).then(|| entry.summary.clone())
    })
    .flatten()
}

pub(super) fn remember(path: &Path, stamp: FileStamp, summary: &CodexRolloutSummary) {
    let Some(key) = path.to_str() else {
        return;
    };
    if fs::metadata(path).ok().as_ref().and_then(FileStamp::of) != Some(stamp.clone()) {
        return;
    }
    with_catalog(|cache| {
        cache.entries.insert(
            key.to_owned(),
            StoredSummary {
                stamp,
                summary: summary.clone(),
            },
        );
        cache.dirty = true;
    });
}

pub(in crate::collectors) fn flush() {
    with_catalog(CatalogCache::flush);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_survives_reopening_and_rejects_rewritten_rollout() {
        let tmp = tempfile::tempdir().unwrap();
        let rollout = tmp.path().join("rollout.jsonl");
        fs::write(&rollout, "first").unwrap();
        let index = tmp.path().join("catalog.json");
        let key = rollout.to_str().unwrap();
        let stamp = FileStamp::of(&fs::metadata(&rollout).unwrap()).unwrap();
        let mut cache = CatalogCache::open(index.clone());
        cache.entries.insert(
            key.to_owned(),
            StoredSummary {
                stamp: stamp.clone(),
                summary: CodexRolloutSummary {
                    request_count: 3,
                    ..CodexRolloutSummary::default()
                },
            },
        );
        cache.dirty = true;
        cache.flush();
        let reopened = CatalogCache::open(index);
        assert_eq!(reopened.entries[key].stamp, stamp);
        assert_eq!(reopened.entries[key].summary.request_count, 3);

        fs::write(&rollout, "rewritten").unwrap();
        assert_ne!(
            FileStamp::of(&fs::metadata(&rollout).unwrap()).unwrap(),
            reopened.entries[key].stamp
        );
    }

    #[test]
    fn catalog_reads_new_and_legacy_records_across_buffer_boundaries() {
        use super::super::{RolloutSummaryState, scan_summary};
        use std::io::BufReader;

        let tool_output = "x".repeat(260);
        let history = format!(
            concat!(
                "{{\"timestamp\":\"2026-12-01T00:00:00Z\",\"ordinal\":1,\"type\":\"event_msg\",",
                "\"payload\":{{\"type\":\"user_message\",\"message\":\"Original task\"}}}}\n",
                "{{\"timestamp\":\"2026-12-01T00:00:01Z\",\"ordinal\":2,\"type\":\"response_item\",",
                "\"payload\":{{\"type\":\"function_call_output\",\"output\":\"{}\"}}}}\n",
                "{{\"timestamp\":\"2026-12-01T00:00:02Z\",\"type\":\"token_usage_record\",",
                "\"payload\":{{\"response_id\":\"one\",\"usage\":{{\"input_tokens\":42,\"output_tokens\":8}}}}}}\n",
                "{{ \"payload\": {{\"role\":\"user\",\"content\":[]}}, \"type\": \"response_item\" }}\n",
                "{{ \"payload\": {{\"response_id\":\"two\",\"usage\":{{\"input_tokens\":3,\"output_tokens\":2}}}},",
                " \"type\": \"token_usage_record\" }}\n",
            ),
            tool_output,
        );
        let mut reader = BufReader::with_capacity(211, history.as_bytes());
        let mut state = RolloutSummaryState::default();
        assert!(scan_summary(&mut reader, &mut state));
        assert_eq!(state.summary.title.as_deref(), Some("Original task"));
        assert_eq!(state.summary.request_count, 2);
        assert_eq!(state.summary.net_total_tokens, 55);
        assert!(state.summary.last_event_at_ms > 0);
    }

    #[test]
    fn large_rollout_head_tail_fast_scan_matches_full_scan_and_supports_incremental_append() {
        use super::super::{
            RolloutSummaryState, clear_codex_rollout_caches, read_codex_rollout_summary_cached,
            scan_summary,
        };
        use std::{fs::OpenOptions, io::Write};

        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("rollout-2026-12-01T00-00-00-fast-thread-1.jsonl");
        let mut raw = String::new();
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:00:00Z","type":"session_meta","payload":{"id":"fast-thread-1","cwd":"D:\\proj\\demo","model":"gpt-5.4"}}"#,
        );
        raw.push('\n');
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:00:01Z","type":"event_msg","payload":{"type":"task_started","model_context_window":272000}}"#,
        );
        raw.push('\n');
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:00:02Z","type":"event_msg","payload":{"type":"user_message","message":"Inspect fast scan parity"}}"#,
        );
        raw.push('\n');
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:00:03Z","type":"token_usage_record","payload":{"response_id":"r1","usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":200},"thread_token_usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":200}}}"#,
        );
        raw.push('\n');
        // Pad middle past FAST_SCAN_MIN_BYTES (768 KiB) with giant tool output blobs.
        let filler = "a".repeat(32 * 1024);
        for i in 0..30 {
            raw.push_str(&format!(
                r#"{{"timestamp":"2026-12-01T00:01:{i:02}Z","type":"response_item","payload":{{"type":"function_call_output","output":"{filler}"}}}}"#
            ));
            raw.push('\n');
        }
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:05:00Z","type":"turn_context","payload":{"model":"gpt-5.4-codex","effort":"high"}}"#,
        );
        raw.push('\n');
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:05:01Z","type":"token_usage_record","payload":{"response_id":"r2","usage":{"input_tokens":2000,"cached_input_tokens":1000,"output_tokens":300},"thread_token_usage":{"input_tokens":3000,"cached_input_tokens":1400,"output_tokens":500}}}"#,
        );
        raw.push('\n');
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:05:02Z","type":"event_msg","payload":{"type":"token_count","info":{"model_context_window":272000,"last_token_usage":{"input_tokens":2000,"cached_input_tokens":1000,"output_tokens":300,"total_tokens":2300},"total_token_usage":{"input_tokens":3000,"cached_input_tokens":1400,"output_tokens":500}}}}"#,
        );
        raw.push('\n');
        assert!(raw.len() > 768 * 1024);
        fs::write(&path, &raw).unwrap();

        // Compute ground truth via full streaming scan.
        let mut full_state = RolloutSummaryState::default();
        let mut reader = std::io::BufReader::new(raw.as_bytes());
        assert!(scan_summary(&mut reader, &mut full_state));

        clear_codex_rollout_caches();
        let fast = read_codex_rollout_summary_cached(&path).unwrap();
        assert_eq!(fast.cwd, full_state.summary.cwd);
        assert_eq!(fast.title, full_state.summary.title);
        assert_eq!(fast.model.as_deref(), Some("gpt-5.4-codex"));
        assert_eq!(fast.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(fast.context_window_tokens, 272_000);
        assert_eq!(fast.context_used_tokens, 2_300);
        assert_eq!(fast.prompt_tokens, full_state.summary.prompt_tokens);
        assert_eq!(fast.input_tokens, full_state.summary.input_tokens);
        assert_eq!(fast.cache_read_tokens, full_state.summary.cache_read_tokens);
        assert_eq!(fast.completion_tokens, full_state.summary.completion_tokens);
        assert_eq!(fast.net_total_tokens, full_state.summary.net_total_tokens);

        // Append one more turn and verify incremental cache does not double-count.
        {
            let mut f = OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(
                f,
                r#"{{"timestamp":"2026-12-01T00:06:00Z","type":"token_usage_record","payload":{{"response_id":"r3","usage":{{"input_tokens":500,"cached_input_tokens":100,"output_tokens":50}},"thread_token_usage":{{"input_tokens":3500,"cached_input_tokens":1500,"output_tokens":550}}}}}}"#
            )
            .unwrap();
            writeln!(
                f,
                r#"{{"timestamp":"2026-12-01T00:06:01Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":3500,"cached_input_tokens":1500,"output_tokens":550}}}}}}}}"#
            )
            .unwrap();
        }
        let appended = read_codex_rollout_summary_cached(&path).unwrap();
        assert_eq!(appended.prompt_tokens, 3_500);
        assert_eq!(appended.cache_read_tokens, 1_500);
        assert_eq!(appended.input_tokens, 2_000);
        assert_eq!(appended.completion_tokens, 550);
        assert_eq!(appended.net_total_tokens, 2_550);
    }

    #[test]
    fn large_legacy_rollout_without_thread_token_usage_falls_back_to_full_scan() {
        use super::super::{clear_codex_rollout_caches, read_codex_rollout_summary_cached};

        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("rollout-2026-12-01T00-00-00-legacy-thread-1.jsonl");
        let mut raw = String::new();
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:00:00Z","type":"session_meta","payload":{"id":"legacy-thread-1","cwd":"D:\\proj\\legacy"}}"#,
        );
        raw.push('\n');
        raw.push_str(
            r#"{"timestamp":"2026-12-01T00:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1200,"cached_input_tokens":200,"output_tokens":300}}}}"#,
        );
        raw.push('\n');
        let filler = "b".repeat(32 * 1024);
        for i in 0..30 {
            raw.push_str(&format!(
                r#"{{"timestamp":"2026-12-01T00:01:{i:02}Z","type":"response_item","payload":{{"type":"function_call_output","output":"{filler}"}}}}"#
            ));
            raw.push('\n');
        }
        assert!(raw.len() > 768 * 1024);
        fs::write(&path, &raw).unwrap();

        clear_codex_rollout_caches();
        let summary = read_codex_rollout_summary_cached(&path).unwrap();
        assert_eq!(summary.prompt_tokens, 1_200);
        assert_eq!(summary.input_tokens, 1_000);
        assert_eq!(summary.completion_tokens, 300);
        assert_eq!(summary.net_total_tokens, 1_300);
    }

    #[test]
    fn should_defer_large_zst_rollout_requires_size_and_complete_db_metadata() {
        use super::super::should_defer_large_zst_rollout;

        let dir = tempfile::tempdir().unwrap();
        let small = dir.path().join("rollout-small.jsonl.zst");
        fs::write(&small, vec![0u8; 1024]).unwrap();
        assert!(!should_defer_large_zst_rollout(
            &small, true, true, true, true, true
        ));

        let large = dir.path().join("rollout-large.jsonl.zst");
        fs::write(&large, vec![0u8; 80 * 1024]).unwrap();
        assert!(should_defer_large_zst_rollout(
            &large, true, true, true, true, true
        ));
        assert!(!should_defer_large_zst_rollout(
            &large, true, false, true, true, true
        ));
        assert!(!should_defer_large_zst_rollout(
            &large, true, true, false, true, true
        ));
        assert!(!should_defer_large_zst_rollout(
            &large, true, true, true, false, true
        ));
    }
}
