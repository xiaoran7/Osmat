// Author: Tanner
// Osmat Native Runner Core — Corrupt Identity Quarantine & Bounded Jailed `device init`

use crate::config::read_valid_runner_json;
use osmat_win_driver::exec_jailed_prepared_command_with_cancel;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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
    shutting_down: Option<&AtomicBool>,
) -> Result<PathBuf, String> {
    if shutting_down.is_some_and(|f| f.load(Ordering::SeqCst)) {
        return Err("APP_SHUTTING_DOWN".to_string());
    }
    let identity_path = osmat_dir.join("identity.json");
    if read_valid_runner_json(&identity_path, true).is_some() {
        return Ok(identity_path);
    }
    fs::create_dir_all(osmat_dir).map_err(|e| format!("Failed to create runner dir: {e}"))?;
    if identity_path.symlink_metadata().is_ok() {
        let _ = backup_invalid_runner_identity_file(&identity_path)?;
    }
    if shutting_down.is_some_and(|f| f.load(Ordering::SeqCst)) {
        return Err("APP_SHUTTING_DOWN".to_string());
    }

    let mut cmd = Command::new(binary_path);
    cmd.env_remove("AGENT_PLATFORM_IDENTITY")
        .args(["device", "init", "--identity"])
        .arg(&identity_path);

    let res = exec_jailed_prepared_command_with_cancel(&mut cmd, timeout_ms, shutting_down)
        .map_err(|e| {
            if e == "APP_SHUTTING_DOWN" {
                e
            } else {
                format!("Failed to run osmat-runner device init: {e}")
            }
        })?;
    if shutting_down.is_some_and(|f| f.load(Ordering::SeqCst)) {
        return Err("APP_SHUTTING_DOWN".to_string());
    }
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
    shutting_down: Option<&AtomicBool>,
) -> Result<PathBuf, String> {
    ensure_runner_identity_initialized_with_timeout(
        binary_path,
        osmat_dir,
        RUNNER_IDENTITY_INIT_TIMEOUT_MS,
        shutting_down,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity_validation::make_test_runner_identity_json;
    use std::env;
    use std::sync::Mutex;
    use tempfile::TempDir;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn write_cmd_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, body.replace('\n', "\r\n")).expect("write test cmd script");
        path
    }

    fn write_fixture(dir: &Path, name: &str, content: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, content).expect("write fixture");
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
        let (_, original) = make_test_runner_identity_json([0x01; 32]);
        fs::write(&identity_path, &original).unwrap();

        let missing_bin = tmp.path().join("nonexistent-osmat-runner.exe");
        let out = ensure_runner_identity_initialized(&missing_bin, &osmat_dir, None)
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

        let (reinit_id, reinit_json) = make_test_runner_identity_json([0x02; 32]);
        let fixture = write_fixture(tmp.path(), "reinit-fixture.json", &reinit_json);
        let fake_runner = write_cmd_script(
            tmp.path(),
            "fake-init-ok.cmd",
            &format!("@echo off\ntype \"{}\">\"%~4\"\n", fixture.display()),
        );

        let out = ensure_runner_identity_initialized(&fake_runner, &osmat_dir, None)
            .expect("corrupt identity should be backed up and reinitialized");
        assert_eq!(out, identity_path);

        let parsed = read_valid_runner_json(&identity_path, true)
            .expect("fresh identity.json must be valid");
        assert_eq!(
            parsed.get("device_id").and_then(|v| v.as_str()),
            Some(reinit_id.as_str())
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
    fn quarantines_semantically_corrupt_identity_with_bad_keypair() {
        let tmp = TempDir::new().expect("tempdir");
        let osmat_dir = tmp.path().join("runner");
        fs::create_dir_all(&osmat_dir).unwrap();
        let identity_path = osmat_dir.join("identity.json");
        let semantic_corrupt = r#"{"version":1,"device_id":"dev_00000000000000000000000000000000","public_key":"abc","private_key":"def","created_at":"2026-01-15T12:00:00Z"}"#;
        fs::write(&identity_path, semantic_corrupt).unwrap();
        assert!(read_valid_runner_json(&identity_path, true).is_none());

        let (reinit_id, reinit_json) = make_test_runner_identity_json([0x04; 32]);
        let fixture = write_fixture(tmp.path(), "reinit-semantic.json", &reinit_json);
        let fake_runner = write_cmd_script(
            tmp.path(),
            "fake-init-semantic.cmd",
            &format!("@echo off\ntype \"{}\">\"%~4\"\n", fixture.display()),
        );

        let out = ensure_runner_identity_initialized(&fake_runner, &osmat_dir, None)
            .expect("semantically corrupt identity must be quarantined and reinitialized");
        assert_eq!(out, identity_path);
        let parsed = read_valid_runner_json(&identity_path, true).expect("valid reinit identity");
        assert_eq!(
            parsed.get("device_id").and_then(|v| v.as_str()),
            Some(reinit_id.as_str())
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
            semantic_corrupt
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
        let (clean_id, clean_json) = make_test_runner_identity_json([0x03; 32]);
        let fixture = write_fixture(tmp.path(), "clean-env-fixture.json", &clean_json);
        let fake_runner = write_cmd_script(
            tmp.path(),
            "fake-init-env.cmd",
            &format!(
                "@echo off\nif defined AGENT_PLATFORM_IDENTITY (\n  echo leaked=%AGENT_PLATFORM_IDENTITY%>&2\n  exit /b 9\n)\ntype \"{}\">\"%~4\"\n",
                fixture.display()
            ),
        );

        let result = ensure_runner_identity_initialized(&fake_runner, &osmat_dir, None);

        match prev {
            Some(v) => env::set_var("AGENT_PLATFORM_IDENTITY", v),
            None => env::remove_var("AGENT_PLATFORM_IDENTITY"),
        }

        let identity_path =
            result.expect("AGENT_PLATFORM_IDENTITY must be stripped for device init");
        let parsed = read_valid_runner_json(&identity_path, true).expect("valid identity");
        assert_eq!(
            parsed.get("device_id").and_then(|v| v.as_str()),
            Some(clean_id.as_str())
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
        let err =
            ensure_runner_identity_initialized_with_timeout(&hung_runner, &osmat_dir, 400, None)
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

    #[test]
    fn aborts_identity_init_immediately_when_shutting_down() {
        let tmp = TempDir::new().expect("tempdir");
        let osmat_dir = tmp.path().join("runner");
        let missing_bin = tmp.path().join("nonexistent-osmat-runner.exe");
        let shutting_down = AtomicBool::new(true);
        let err =
            ensure_runner_identity_initialized(&missing_bin, &osmat_dir, Some(&shutting_down))
                .expect_err("must abort immediately during shutdown");
        assert_eq!(err, "APP_SHUTTING_DOWN");
        assert!(!osmat_dir.exists(), "must not create runner dir on abort");
    }
}
