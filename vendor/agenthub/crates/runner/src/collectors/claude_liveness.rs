use std::{
    env, fs,
    os::windows::{
        fs::MetadataExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
};

use serde::Deserialize;
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, FILETIME, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        WaitForSingleObject,
    },
};

use super::{BoundedLruCache, read_bounded_json_de};

const MAX_REGISTRATIONS: usize = 512;
/// If no live registered Claude process owns the session in `~/.claude/sessions/`
/// and the transcript has not been written for 10+ minutes, treat an abandoned
/// `tool_use`/`user` tail as exited rather than permanently stuck `Running`.
const STALE_UNREGISTERED_DURATION: Duration = Duration::from_secs(10 * 60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    session_id: String,
    pid: u32,
    proc_start: Option<ProcessStart>,
    pid_domain: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ProcessStart {
    Text(String),
    Number(u64),
}

impl ProcessStart {
    fn ticks(&self) -> Option<u64> {
        match self {
            Self::Text(value) => value.parse().ok(),
            Self::Number(value) => Some(*value),
        }
    }
}

#[derive(PartialEq, Eq)]
struct TranscriptStamp {
    bytes: u64,
    last_write: u64,
}

impl TranscriptStamp {
    fn read(path: &Path) -> Option<Self> {
        let metadata = fs::metadata(path).ok()?;
        Some(Self {
            bytes: metadata.len(),
            last_write: metadata.last_write_time(),
        })
    }
}

struct ObservedWriter {
    process: OwnedHandle,
    transcript: TranscriptStamp,
}

fn observations() -> &'static Mutex<BoundedLruCache<PathBuf, ObservedWriter>> {
    static OBSERVATIONS: OnceLock<Mutex<BoundedLruCache<PathBuf, ObservedWriter>>> =
        OnceLock::new();
    OBSERVATIONS.get_or_init(|| Mutex::new(BoundedLruCache::new(128)))
}

pub(super) fn reconcile_registered_writer(path: &Path, session_id: &str, running: bool) -> bool {
    if !running {
        if let Ok(mut records) = observations().lock() {
            records.remove(path);
        }
        return false;
    }
    !confirmed_exit(path, session_id).unwrap_or(false)
}

fn confirmed_exit(path: &Path, session_id: &str) -> Option<bool> {
    let stamp = TranscriptStamp::read(path)?;
    let project_root = path.parent()?.parent()?;
    if project_root.file_name()? != "projects" {
        return None;
    }
    let registrations = project_root.parent()?.join("sessions");
    let domain = format!("win32:{}", env::var("COMPUTERNAME").ok()?);
    let mut live = None;
    let mut saw_dead_registration = false;
    let entries_iter = match fs::read_dir(&registrations) {
        Ok(it) => Some(it),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return None,
    };
    if let Some(entries) = entries_iter {
        for (index, entry) in entries.enumerate() {
            if index >= MAX_REGISTRATIONS {
                return None;
            }
            let entry = entry.ok()?;
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            let Some(pid) = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .and_then(|stem| stem.parse::<u32>().ok())
                .filter(|pid| *pid > 0)
            else {
                continue;
            };
            let record: Registration =
                read_bounded_json_de(&path, 16 * 1024, "Claude native process registration")
                    .ok()??;
            if record.session_id != session_id {
                continue;
            }
            if record.pid != pid
                || !record
                    .pid_domain
                    .is_some_and(|value| value.eq_ignore_ascii_case(&domain))
            {
                return None;
            }
            if let Some(process) = live_process(pid, record.proc_start?.ticks()?)? {
                if live.is_some() {
                    return None;
                }
                live = Some(process);
            } else {
                saw_dead_registration = true;
            }
        }
    }
    if TranscriptStamp::read(path)? != stamp {
        return None;
    }
    let mut records = observations().lock().ok()?;
    if let Some(process) = live {
        records.insert(
            path.to_path_buf(),
            ObservedWriter {
                process,
                transcript: stamp,
            },
        );
        return Some(false);
    }
    if saw_dead_registration {
        records.remove(path);
        return Some(true);
    }
    if records.get(path).is_some_and(|writer| {
        writer.transcript == stamp
            && unsafe { WaitForSingleObject(writer.process.as_raw_handle(), 0) } == WAIT_OBJECT_0
    }) {
        return Some(true);
    }
    let stale_unregistered = fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > STALE_UNREGISTERED_DURATION);
    Some(stale_unregistered)
}

fn live_process(pid: u32, expected_start: u64) -> Option<Option<OwnedHandle>> {
    let raw = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if raw.is_null() {
        return (std::io::Error::last_os_error().raw_os_error()
            == Some(ERROR_INVALID_PARAMETER as i32))
        .then_some(None);
    }
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
        WAIT_OBJECT_0 => Some(None),
        WAIT_TIMEOUT => {
            let mut creation = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            if unsafe { GetProcessTimes(raw, &mut creation, &mut exit, &mut kernel, &mut user) }
                == 0
            {
                return None;
            }
            let actual_start =
                (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
            (actual_start == expected_start).then_some(Some(process))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::FileTimes;

    #[test]
    fn stale_unregistered_transcript_without_sessions_dir_is_marked_exited() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("projects").join("demo");
        fs::create_dir_all(&proj).unwrap();
        let transcript = proj.join("ed367a1c-test.jsonl");
        fs::write(&transcript, "{\"type\":\"assistant\"}\n").unwrap();
        let stale_time = SystemTime::now() - Duration::from_secs(20 * 60);
        fs::OpenOptions::new()
            .write(true)
            .open(&transcript)
            .unwrap()
            .set_times(FileTimes::new().set_modified(stale_time))
            .unwrap();

        assert!(!reconcile_registered_writer(
            &transcript,
            "ed367a1c-test",
            true
        ));
    }

    #[test]
    fn fresh_unregistered_transcript_remains_running() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("projects").join("demo");
        fs::create_dir_all(&proj).unwrap();
        let transcript = proj.join("fresh-test.jsonl");
        fs::write(&transcript, "{\"type\":\"assistant\"}\n").unwrap();

        assert!(reconcile_registered_writer(&transcript, "fresh-test", true));
    }
}
