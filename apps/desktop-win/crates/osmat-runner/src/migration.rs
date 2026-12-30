// Author: Tanner
// Osmat Native Runner Core — Lossless Legacy `~/.agenthub/` Migration with Honest I/O Error Reporting

use crate::config::{
    file_mtime, is_file_strictly_newer, is_legacy_binding_migrated,
    is_legacy_runner_file_compatible, read_non_empty_str, read_valid_runner_json, strip_utf8_bom,
    LegacyMigrationMarker, LEGACY_MIGRATION_MARKER_FILE, LOCAL_WEB_TOKEN_FILE, RUNNER_DB_FILE,
    TRACKED_RUNNER_FILES,
};
use serde::Serialize;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationReport {
    pub migrated: Vec<String>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
}

fn write_atomic_bytes(dst: &Path, content: &[u8]) -> std::io::Result<()> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = dst.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dst.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    if let Err(err) = fs::write(&tmp, content) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, dst) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn align_mtime_if_newer(src: &Path, dst: &Path) {
    if let (Some(src_mtime), Some(dst_mtime)) = (file_mtime(src), file_mtime(dst)) {
        if src_mtime > dst_mtime {
            if let Ok(file) = fs::File::options().write(true).open(dst) {
                let _ = file.set_modified(src_mtime);
            }
        }
    }
}

fn parse_valid_runner_json_bytes(
    bytes: &[u8],
    require_device_id: bool,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let text = std::str::from_utf8(bytes).ok()?;
    let val: serde_json::Value = serde_json::from_str(strip_utf8_bom(text)).ok()?;
    let obj = val.as_object()?.clone();
    if require_device_id && read_non_empty_str(Some(&obj), &["device_id", "deviceId"]).is_none() {
        return None;
    }
    Some(obj)
}

pub(crate) fn format_utc_iso8601(time: SystemTime) -> String {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    // Howard Hinnant's civil-from-days algorithm (proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Atomically persists `~/.Osmat/runner/legacy-migration.json` matching the Node sidecar schema
/// (`{ "version": 1, "bindingMigrated": true, "updatedAt": "<ISO-8601>" }`).
pub fn write_legacy_migration_marker(osmat_dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(osmat_dir)?;
    let marker = LegacyMigrationMarker {
        version: 1,
        binding_migrated: true,
        updated_at: format_utc_iso8601(SystemTime::now()),
    };
    let json = serde_json::to_string_pretty(&marker)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    write_atomic_bytes(
        &osmat_dir.join(LEGACY_MIGRATION_MARKER_FILE),
        format!("{json}\n").as_bytes(),
    )
}

/// Explicitly clears `<osmat_dir>/binding.json` while persisting `legacy-migration.json` first
/// so subsequent managed starts never resurrect `~/.agenthub/binding.json` (which stays read-only).
pub fn clear_runner_binding(osmat_dir: &Path) -> std::io::Result<()> {
    write_legacy_migration_marker(osmat_dir)?;
    match fs::remove_file(osmat_dir.join("binding.json")) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Losslessly copies missing or newer runner files from `~/.agenthub/` into `~/.Osmat/runner/`
/// preserving `device_id`, never overwriting strictly newer Osmat config or deleting legacy files.
/// Records directory creation, read, and atomic write I/O failures in `errors` instead of `skipped`.
pub fn migrate_legacy_config_between(osmat_dir: &Path, legacy_dir: &Path) -> LegacyMigrationReport {
    let mut report = LegacyMigrationReport::default();
    if let Err(err) = fs::create_dir_all(osmat_dir) {
        report
            .errors
            .push(format!("create_dir_all({}): {err}", osmat_dir.display()));
        return report;
    }
    let binding_already_migrated = is_legacy_binding_migrated(osmat_dir);
    let mut binding_confirmed_or_copied = false;
    for file in TRACKED_RUNNER_FILES {
        let src = legacy_dir.join(file);
        let dst = osmat_dir.join(file);
        if !src.is_file() {
            continue;
        }
        if src == dst {
            report.skipped.push(file.to_string());
            continue;
        }
        let bytes = match fs::read(&src) {
            Ok(b) => b,
            Err(err) => {
                report.errors.push(format!("{file}: {err}"));
                continue;
            }
        };
        let is_identity = file == "identity.json";
        let is_binding = file == "binding.json";
        let Some(src_obj) = parse_valid_runner_json_bytes(&bytes, is_identity) else {
            report.skipped.push(file.to_string());
            continue;
        };
        let dst_valid = read_valid_runner_json(&dst, is_identity).is_some();
        if is_binding && dst_valid {
            binding_confirmed_or_copied = true;
        }
        if is_binding && !dst_valid && binding_already_migrated {
            report.skipped.push(file.to_string());
            continue;
        }
        if is_identity && dst_valid {
            report.skipped.push(file.to_string());
            continue;
        }
        if !is_identity && !is_legacy_runner_file_compatible(osmat_dir, legacy_dir, &src_obj) {
            report.skipped.push(file.to_string());
            continue;
        }
        if !is_identity && dst_valid && !is_file_strictly_newer(&src, &dst) {
            report.skipped.push(file.to_string());
            continue;
        }
        let clean = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
        match write_atomic_bytes(&dst, clean) {
            Ok(()) => {
                align_mtime_if_newer(&src, &dst);
                if is_binding {
                    binding_confirmed_or_copied = true;
                }
                report.migrated.push(file.to_string());
            }
            Err(err) => report.errors.push(format!("{file}: {err}")),
        }
    }
    if osmat_dir != legacy_dir && binding_confirmed_or_copied && !binding_already_migrated {
        let _ = write_legacy_migration_marker(osmat_dir);
    }
    report
}

fn is_legacy_runtime_state_compatible(osmat_dir: &Path, legacy_dir: &Path) -> bool {
    let osmat_identity = read_valid_runner_json(&osmat_dir.join("identity.json"), true);
    let Some(osmat_id) = read_non_empty_str(osmat_identity.as_ref(), &["device_id", "deviceId"])
    else {
        return true;
    };
    let legacy_identity = read_valid_runner_json(&legacy_dir.join("identity.json"), true);
    let legacy_id = read_non_empty_str(legacy_identity.as_ref(), &["device_id", "deviceId"]);
    legacy_id.as_deref() == Some(osmat_id.as_str())
}

/// Extends lossless migration with `local-web.token` and optional one-time `agenthub.db` copy
/// (safe to copy DB only when no legacy runner process is actively writing its SQLite WAL).
pub fn migrate_legacy_runtime_state_between(
    osmat_dir: &Path,
    legacy_dir: &Path,
    include_db: bool,
) -> LegacyMigrationReport {
    let mut report = migrate_legacy_config_between(osmat_dir, legacy_dir);
    if !osmat_dir.is_dir() {
        return report;
    }
    let runtime_compatible = is_legacy_runtime_state_compatible(osmat_dir, legacy_dir);

    let token_src = legacy_dir.join(LOCAL_WEB_TOKEN_FILE);
    let token_dst = osmat_dir.join(LOCAL_WEB_TOKEN_FILE);
    if token_src.is_file() && token_src != token_dst {
        if !runtime_compatible {
            report.skipped.push(LOCAL_WEB_TOKEN_FILE.to_string());
        } else {
            match fs::read_to_string(&token_src) {
                Ok(raw) => {
                    let clean = strip_utf8_bom(&raw);
                    if !clean.trim().is_empty() {
                        let dst_has_token = fs::read_to_string(&token_dst)
                            .map(|s| !strip_utf8_bom(&s).trim().is_empty())
                            .unwrap_or(false);
                        if !dst_has_token || is_file_strictly_newer(&token_src, &token_dst) {
                            match write_atomic_bytes(&token_dst, clean.as_bytes()) {
                                Ok(()) => {
                                    align_mtime_if_newer(&token_src, &token_dst);
                                    report.migrated.push(LOCAL_WEB_TOKEN_FILE.to_string());
                                }
                                Err(err) => {
                                    report.errors.push(format!("{LOCAL_WEB_TOKEN_FILE}: {err}"))
                                }
                            }
                        }
                    }
                }
                Err(err) => report.errors.push(format!("{LOCAL_WEB_TOKEN_FILE}: {err}")),
            }
        }
    }

    if include_db {
        let db_src = legacy_dir.join(RUNNER_DB_FILE);
        let db_dst = osmat_dir.join(RUNNER_DB_FILE);
        if !runtime_compatible {
            if db_src.is_file() && db_src != db_dst {
                report.skipped.push(RUNNER_DB_FILE.to_string());
            }
        } else if db_src.is_file() && !db_dst.is_file() {
            match fs::copy(&db_src, &db_dst) {
                Ok(_) => {
                    report.migrated.push(RUNNER_DB_FILE.to_string());
                    for suffix in ["-wal", "-shm"] {
                        let side_name = format!("{RUNNER_DB_FILE}{suffix}");
                        let side_src = legacy_dir.join(&side_name);
                        let side_dst = osmat_dir.join(&side_name);
                        if side_src.is_file() && !side_dst.is_file() {
                            if let Err(err) = fs::copy(&side_src, &side_dst) {
                                report.errors.push(format!("{side_name}: {err}"));
                            }
                        }
                    }
                }
                Err(err) => report.errors.push(format!("{RUNNER_DB_FILE}: {err}")),
            }
        } else if db_dst.is_file() {
            report.skipped.push(RUNNER_DB_FILE.to_string());
        }
    }

    report
}
