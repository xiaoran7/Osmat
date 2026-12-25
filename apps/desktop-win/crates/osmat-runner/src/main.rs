// Author: Tanner
// Osmat Native Runner CLI (`osmat-runner-native`) — Native Win32 Doctor, Telemetry, Live Probe, Discovery & Migration

use osmat_runner::{
    build_osmat_runner_doctor, build_unified_runner_launch_spec, collect_remote_control_status,
    collect_system_snapshot, configured_runner_port, default_user_home_dir,
    discover_local_agent_providers, discover_osmat_runner_binary_full, legacy_agenthub_home_dir,
    migrate_legacy_runtime_state_between, osmat_home_root, osmat_runner_home_dir,
    probe_local_runner_live,
};
use std::env;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

fn print_json<T: serde::Serialize>(value: &T) -> ExitCode {
    match serde_json::to_string_pretty(value) {
        Ok(mut text) => {
            text.push('\n');
            let _ = io::stdout().write_all(text.as_bytes());
            let _ = io::stdout().flush();
            ExitCode::SUCCESS
        }
        Err(err) => {
            let _ = writeln!(io::stderr(), "Failed to serialize JSON output: {err}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    let cmd = env::args().nth(1).unwrap_or_else(|| "doctor".to_string());
    match cmd.as_str() {
        "codex-control" => {
            let action = env::args().nth(2).unwrap_or_else(|| "status".to_string());
            match osmat_runner::control_cli::manage(&action) {
                Ok(state) => print_json(&state),
                Err(error) => {
                    let _ = writeln!(io::stderr(), "{error}");
                    ExitCode::FAILURE
                }
            }
        }
        "doctor" => print_json(&build_osmat_runner_doctor()),
        "live-status" => {
            let port = configured_runner_port();
            let probe = probe_local_runner_live(
                port,
                &osmat_runner_home_dir(),
                &legacy_agenthub_home_dir(),
            );
            print_json(&probe)
        }
        "launch-spec" => {
            let osmat_dir = osmat_runner_home_dir();
            let legacy_dir = legacy_agenthub_home_dir();
            let exe_dir = env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(PathBuf::from));
            let bin =
                discover_osmat_runner_binary_full(exe_dir.as_deref(), &osmat_dir, &legacy_dir)
                    .unwrap_or_else(|| osmat_dir.join("osmat-runner.exe"));
            let ws_arg: Vec<PathBuf> = env::args().skip(2).map(PathBuf::from).collect();
            let spec = build_unified_runner_launch_spec(
                &bin,
                &osmat_dir,
                configured_runner_port(),
                &ws_arg,
            );
            print_json(&spec)
        }
        "system-status" => print_json(&collect_system_snapshot()),
        "remote-control-status" => print_json(&collect_remote_control_status()),
        "discover" => {
            let report =
                discover_local_agent_providers(&default_user_home_dir(), &osmat_home_root());
            print_json(&report)
        }
        "migrate-legacy" => {
            let include_db = env::args().skip(2).any(|a| a == "--include-db");
            let osmat_dir = osmat_runner_home_dir();
            let legacy_dir = legacy_agenthub_home_dir();
            let (migrated, skipped) =
                migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, include_db);
            print_json(&serde_json::json!({
                "ok": true,
                "targetDir": osmat_dir.display().to_string(),
                "migratedFiles": migrated,
                "skippedFiles": skipped,
            }))
        }
        "--version" | "-V" | "version" => {
            println!("osmat-runner-native {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        _ => {
            let _ = writeln!(
                io::stderr(),
                "Usage: osmat-runner-native [doctor|live-status|launch-spec|system-status|remote-control-status|codex-control [status|enable|repair|remove]|discover|migrate-legacy [--include-db]|version]"
            );
            ExitCode::from(2)
        }
    }
}
