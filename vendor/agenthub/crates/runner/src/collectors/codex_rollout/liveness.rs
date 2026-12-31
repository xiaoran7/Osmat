use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
};

use crate::usage_ledger::{contains, read_bounded_ledger_line};

use super::{BoundedLruCache, ROLLOUT_LINE_LIMIT};

#[derive(Clone, Copy, Default)]
struct TurnCheckpoint {
    offset: u64,
    running: Option<bool>,
}

type TurnCache = BoundedLruCache<PathBuf, (SystemTime, u64, TurnCheckpoint)>;
const STALE_AFTER: Duration = Duration::from_secs(30 * 60);

pub(crate) fn codex_rollout_running_state(path: &Path) -> Option<bool> {
    if path.extension().is_some_and(|ext| ext == "zst") {
        return Some(false);
    }
    let mut file = File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    let modified = metadata.modified().ok()?;
    if modified.elapsed().is_ok_and(|age| age > STALE_AFTER)
        && !super::read_codex_rollout_summary_cached(path).is_some_and(|summary| {
            crate::usage_ledger::now_epoch_ms().saturating_sub(summary.last_event_at_ms)
                <= STALE_AFTER.as_millis() as i64
        })
    {
        return Some(false);
    }

    static CACHE: OnceLock<Mutex<TurnCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(BoundedLruCache::new(32)));
    let cached = cache.lock().ok()?.get(path).copied();
    let length = metadata.len();
    let (checkpoint, check_earlier_events) = match cached {
        Some((stamp, size, previous)) if size == length && stamp == modified => {
            return previous.running;
        }
        Some((_, size, previous)) if size < length => (previous, false),
        _ => {
            let tail = length.saturating_sub(64 * 1024);
            file.seek(SeekFrom::Start(tail)).ok()?;
            let mut reader = BufReader::new((&mut file).take(length - tail));
            let skipped = if tail > 0 {
                reader.skip_until(b'\n').ok()?
            } else {
                0
            };
            (
                TurnCheckpoint {
                    offset: tail + skipped as u64,
                    running: None,
                },
                tail > 0,
            )
        }
    };
    file.seek(SeekFrom::Start(checkpoint.offset)).ok()?;
    let mut next = scan_turn_events(
        &mut BufReader::new((&mut file).take(length - checkpoint.offset)),
        checkpoint,
    )?;
    if check_earlier_events && next.running.is_none() {
        file.rewind().ok()?;
        next = scan_turn_events(
            &mut BufReader::new(file.take(length)),
            TurnCheckpoint::default(),
        )?;
    }
    cache
        .lock()
        .ok()?
        .insert(path.to_owned(), (modified, length, next));
    next.running
}

fn scan_turn_events(
    reader: &mut impl BufRead,
    mut checkpoint: TurnCheckpoint,
) -> Option<TurnCheckpoint> {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let (bytes, terminated, oversized) =
            read_bounded_ledger_line(reader, &mut buf, ROLLOUT_LINE_LIMIT).ok()?;
        if bytes == 0 {
            return Some(checkpoint);
        }
        if !oversized
            && [
                b"\"task_started\"".as_slice(),
                b"\"task_complete\"",
                b"\"turn_aborted\"",
            ]
            .iter()
            .any(|marker| contains(&buf, marker))
            && let Ok(event) = serde_json::from_slice::<serde_json::Value>(&buf)
            && event["type"] == "event_msg"
        {
            match event["payload"]["type"].as_str() {
                Some("task_started") => checkpoint.running = Some(true),
                Some("task_complete" | "turn_aborted") => checkpoint.running = Some(false),
                _ => {}
            }
        }
        if !terminated {
            return Some(checkpoint);
        }
        checkpoint.offset += bytes as u64;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn long_desktop_turn_survives_discovery_and_settles_on_its_own_terminal_event() {
        let mut log = tempfile::NamedTempFile::new().unwrap();
        writeln!(
            log,
            "{}",
            json!({"type":"event_msg","payload":{"type":"task_started"}})
        )
        .unwrap();
        writeln!(log, "{}", json!({"type":"response_item","payload":{"type":"function_call_output","output":"x".repeat(512 * 1024)}})).unwrap();
        assert_eq!(codex_rollout_running_state(log.path()), Some(true));
        let mut native = vec![
            json!({"id":"desktop","status":{"type":"notLoaded"}}),
            json!({"id":"other","status":{"type":"active","activeFlags":["waitingOnApproval"]}}),
        ];
        let local = [
            json!({"id":"desktop","desktop_active":true,"last_activity_at_ms":1234}),
            json!({"id":"other","desktop_active":false}),
            json!({"id":"local","archived":true,"name":"historical"}),
        ];
        crate::collectors::codex::merge_local_codex_threads(&mut native, local);
        assert_eq!(native.len(), 3);
        assert_eq!(native[2]["name"], "historical");
        assert_eq!(native[2]["archived"], true);
        assert_eq!(native[0]["status"]["type"], "active");
        assert_eq!(native[1]["status"]["activeFlags"][0], "waitingOnApproval");
        for (kind, expected) in [
            ("task_complete", false),
            ("task_started", true),
            ("turn_aborted", false),
        ] {
            writeln!(
                log,
                "{}",
                json!({"type":"event_msg","payload":{"type":kind}})
            )
            .unwrap();
            assert_eq!(codex_rollout_running_state(log.path()), Some(expected));
        }
    }

    #[test]
    fn growing_windows_rollout_can_have_an_old_file_modification_time() {
        let mut log = tempfile::NamedTempFile::new().unwrap();
        let old_time = SystemTime::now() - STALE_AFTER * 2;
        let old_stamp = chrono::DateTime::<chrono::Utc>::from(old_time).to_rfc3339();
        writeln!(
            log,
            "{}",
            json!({"timestamp":old_stamp,"type":"event_msg","payload":{"type":"task_started"}})
        )
        .unwrap();
        log.as_file().set_modified(old_time).unwrap();
        assert_eq!(codex_rollout_running_state(log.path()), Some(false));
        writeln!(log, "{}", json!({"timestamp":chrono::Utc::now().to_rfc3339(),"type":"response_item","payload":{"type":"function_call_output","output":"done"}})).unwrap();
        log.as_file().set_modified(old_time).unwrap();
        assert_eq!(codex_rollout_running_state(log.path()), Some(true));
    }
}
