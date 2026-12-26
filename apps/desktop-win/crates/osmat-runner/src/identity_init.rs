// Author: Tanner
// Osmat Native Runner Core — Corrupt Identity Quarantine & Bounded Jailed `device init`

use crate::config::read_valid_runner_json;
use osmat_win_driver::exec_jailed_prepared_command;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const RUNNER_IDENTITY_INIT_TIMEOUT_MS: u64 = 5_000;

/// Moves an existing invalid/corrupt `identity.json` aside as
/// `identity.json.corrupt-<unix_ms>.bak` (adding a unique suffix on collision),
/// matching `backupInvalidRunnerIdentityFile` in `apps/server/src/runner-status-probe.ts`.
pub fn backup_invalid_runner_identity_file(
    identity_path: &Path,
) -> Result<Option<PathBuf>, String> {
    if identity_path.symlink_metadata().is_err() {
        return Ok(None);
    }
    static COLLISION_SEQ: AtomicU64 = AtomicU64::new(0);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let file_name = identity_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("identity.json");
    let mut backup_path = identity_path.with_file_name(format!("{file_name}.corrupt-{ts}.bak"));
    while backup_path.symlink_metadata().is_ok() {
        let seq = COLLISION_SEQ.fetch_add(1, Ordering::Relaxed);
        backup_path = identity_path.with_file_name(format!(
            "{file_name}.corrupt-{ts}-{}-{seq}.bak",
            std::process::id()
        ));
    }
    fs::rename(identity_path, &backup_path).map_err(|e| {
        format!(
            "Failed to quarantine corrupt identity file {} -> {}: {e}",
            identity_path.display(),
            backup_path.display()
        )
    })?;
    Ok(Some(backup_path))
}

fn ensure_runner_identity_initialized_with_timeout(
    binary_path: &Path,
    osmat_dir: &Path,
    timeout_ms: u64,
) -> Result<PathBuf, String> {
    let identity_path = osmat_dir.join("identity.json");
    if read_valid_runner_json(&identity_path, true).is_some() {
        return Ok(identity_path);
    }
    fs::create_dir_all(osmat_dir).map_err(|e| format!("Failed to create runner dir: {e}"))?;
    if identity_path.symlink_metadata().is_ok() {
        let _ = backup_invalid_runner_identity_file(&identity_path)?;
    }

    let mut cmd = Command::new(binary_path);
    cmd.env_remove("AGENT_PLATFORM_IDENTITY")
        .args(["device", "init", "--identity"])
        .arg(&identity_path);

    let res = exec_jailed_prepared_command(&mut cmd, timeout_ms)
        .map_err(|e| format!("Failed to run osmat-runner device init: {e}"))?;
    if res.timed_out {
        return Err(format!(
            "osmat-runner device init timed out after {}ms (surviving processes: {})",
            timeout_ms, res.surviving_processes_after_close
        ));
    }
    if res.exit_code != 0 || read_valid_runner_json(&identity_path, true).is_none() {
        let err = res.stderr.trim();
        return Err(if err.is_empty() {
            format!(
                "osmat-runner device init exited with code {}",
                res.exit_code
            )
        } else {
            err.to_string()
        });
    }
    Ok(identity_path)
}

/// Initializes a real Ed25519 device identity directly inside `~/.Osmat/runner/identity.json`
/// for first-time installs or after quarantining a corrupt `identity.json`.
pub fn ensure_runner_identity_initialized(
    binary_path: &Path,
    osmat_dir: &Path,
) -> Result<PathBuf, String> {
    ensure_runner_identity_initialized_with_timeout(
        binary_path,
        osmat_dir,
        RUNNER_IDENTITY_INIT_TIMEOUT_MS,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::sync::Mutex;
    use tempfile::TempDir;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn write_cmd_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, body.replace('\n', "\r\n")).expect("write test cmd script");
        path
    }

    #[test]
    fn default_identity_init_timeout_matches_sidecar_5000ms() {
        assert_eq!(RUNNER_IDENTITY_INIT_TIMEOUT_MS, 5_000);
    }

    #[test]
    fn preserves_valid_identity_without_backup_or_spawning() {
        let tmp = TempDir::new().expect("tempdir");
        let osmat_dir = tmp.path().join("runner");
        fs::create_dir_all(&osmat_dir).unwrap();
        let identity_path = osmat_dir.join("identity.json");
        let original = r#"{"device_id":"dev-keep-original-123","public_key":"abc"}"#;
        fs::write(&identity_path, original).unwrap();

        let missing_bin = tmp.path().join("nonexistent-osmat-runner.exe");
        let out = ensure_runner_identity_initialized(&missing_bin, &osmat_dir)
            .expect("valid identity must return without invoking binary");
        assert_eq!(out, identity_path);
        assert_eq!(fs::read_to_string(&identity_path).unwrap(), original);

        let backups: Vec<_> = fs::read_dir(&osmat_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
            .collect();
        assert!(
            backups.is_empty(),
            "valid identity must not create .corrupt backup"
        );
    }

    #[test]
    fn quarantines_corrupt_identity_and_reinitializes_cleanly() {
        let tmp = TempDir::new().expect("tempdir");
        let osmat_dir = tmp.path().join("runner");
        fs::create_dir_all(&osmat_dir).unwrap();
        let identity_path = osmat_dir.join("identity.json");
        fs::write(&identity_path, "{broken json").unwrap();

        let fake_runner = write_cmd_script(
            tmp.path(),
            "fake-init-ok.cmd",
            "@echo off\necho {\"device_id\":\"dev-reinit-456\"}>\"%~4\"\n",
        );

        let out = ensure_runner_identity_initialized(&fake_runner, &osmat_dir)
            .expect("corrupt identity should be backed up and reinitialized");
        assert_eq!(out, identity_path);

        let parsed = read_valid_runner_json(&identity_path, true)
            .expect("fresh identity.json must be valid");
        assert_eq!(
            parsed.get("device_id").and_then(|v| v.as_str()),
            Some("dev-reinit-456")
        );

        let backups: Vec<_> = fs::read_dir(&osmat_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                name.starts_with("identity.json.corrupt-") && name.ends_with(".bak")
            })
            .collect();
        assert_eq!(backups.len(), 1, "expected exactly one corrupt backup");
        assert_eq!(
            fs::read_to_string(backups[0].path()).unwrap(),
            "{broken json"
        );
    }

    #[test]
    fn strips_inherited_agent_platform_identity_during_device_init() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = env::var_os("AGENT_PLATFORM_IDENTITY");
        env::set_var(
            "AGENT_PLATFORM_IDENTITY",
            "C:\\stale\\inherited\\identity.json",
        );

        let tmp = TempDir::new().expect("tempdir");
        let osmat_dir = tmp.path().join("runner");
        let fake_runner = write_cmd_script(
            tmp.path(),
            "fake-init-env.cmd",
            "@echo off\nif defined AGENT_PLATFORM_IDENTITY (\n  echo leaked=%AGENT_PLATFORM_IDENTITY%>&2\n  exit /b 9\n)\necho {\"device_id\":\"dev-clean-env-789\"}>\"%~4\"\n",
        );

        let result = ensure_runner_identity_initialized(&fake_runner, &osmat_dir);

        match prev {
            Some(v) => env::set_var("AGENT_PLATFORM_IDENTITY", v),
            None => env::remove_var("AGENT_PLATFORM_IDENTITY"),
        }

        let identity_path =
            result.expect("AGENT_PLATFORM_IDENTITY must be stripped for device init");
        let parsed = read_valid_runner_json(&identity_path, true).expect("valid identity");
        assert_eq!(
            parsed.get("device_id").and_then(|v| v.as_str()),
            Some("dev-clean-env-789")
        );
    }

    #[test]
    fn bounds_hung_device_init_and_reaps_process_tree() {
        let tmp = TempDir::new().expect("tempdir");
        let osmat_dir = tmp.path().join("runner");
        let hung_runner = write_cmd_script(
            tmp.path(),
            "fake-init-hang.cmd",
            "@echo off\nping.exe -n 30 127.0.0.1 >nul\n",
        );

        let started = std::time::Instant::now();
        let err = ensure_runner_identity_initialized_with_timeout(&hung_runner, &osmat_dir, 400)
            .expect_err("hung device init must time out");
        assert!(
            err.contains("timed out after 400ms"),
            "unexpected timeout error: {err}"
        );
        assert!(
            err.contains("surviving processes: 0"),
            "timed out init must leave zero surviving processes: {err}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(4),
            "bounded timeout should return promptly"
        );
    }
}
