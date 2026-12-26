// Author: Tanner
// Osmat Native Runner CLI (`osmat-runner-native`) — Native Win32 Doctor, Telemetry, Live Probe, Discovery & Migration

use osmat_runner::{
    build_osmat_runner_doctor, build_unified_runner_launch_spec, collect_remote_control_status,
    collect_system_snapshot, configured_runner_port, default_user_home_dir,
    discover_local_agent_providers, discover_osmat_runner_binary_full, legacy_agenthub_home_dir,
    migrate_legacy_runtime_state_between, osmat_home_root, osmat_runner_home_dir, parse_cli_args,
    probe_local_runner_live, CliCommand,
};
use std::env;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

fn print_json_with_ok<T: serde::Serialize>(value: &T, ok: bool) -> ExitCode {
    match serde_json::to_string_pretty(value) {
        Ok(mut text) => {
            text.push('\n');
            let _ = io::stdout().write_all(text.as_bytes());
            let _ = io::stdout().flush();
            if ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Err(err) => {
            let _ = writeln!(io::stderr(), "Failed to serialize JSON output: {err}");
            ExitCode::FAILURE
        }
    }
}

fn print_json<T: serde::Serialize>(value: &T) -> ExitCode {
    print_json_with_ok(value, true)
}

fn main() -> ExitCode {
    match parse_cli_args(env::args_os()) {
        CliCommand::CodexControl { action } => match osmat_runner::control_cli::manage(&action) {
            Ok(state) => print_json(&state),
            Err(error) => {
                let _ = writeln!(io::stderr(), "{error}");
                ExitCode::FAILURE
            }
        },
        CliCommand::Doctor => {
            let report = build_osmat_runner_doctor();
            print_json_with_ok(&report, report.ok)
        }
        CliCommand::LiveStatus => {
            let port = configured_runner_port();
            let probe = probe_local_runner_live(
                port,
                &osmat_runner_home_dir(),
                &legacy_agenthub_home_dir(),
            );
            print_json(&probe)
        }
        CliCommand::LaunchSpec { workspaces } => {
            let osmat_dir = osmat_runner_home_dir();
            let legacy_dir = legacy_agenthub_home_dir();
            let exe_dir = env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(PathBuf::from));
            let bin =
                discover_osmat_runner_binary_full(exe_dir.as_deref(), &osmat_dir, &legacy_dir)
                    .unwrap_or_else(|| osmat_dir.join("osmat-runner.exe"));
            let spec = build_unified_runner_launch_spec(
                &bin,
                &osmat_dir,
                configured_runner_port(),
                &workspaces,
            );
            print_json(&spec)
        }
        CliCommand::SystemStatus => {
            let snap = collect_system_snapshot();
            print_json_with_ok(&snap, snap.ok)
        }
        CliCommand::RemoteControlStatus => {
            let rc = collect_remote_control_status();
            print_json_with_ok(&rc, rc.ok)
        }
        CliCommand::Discover => {
            let report =
                discover_local_agent_providers(&default_user_home_dir(), &osmat_home_root());
            print_json(&report)
        }
        CliCommand::MigrateLegacy { include_db } => {
            let osmat_dir = osmat_runner_home_dir();
            let legacy_dir = legacy_agenthub_home_dir();
            let report = migrate_legacy_runtime_state_between(&osmat_dir, &legacy_dir, include_db);
            let ok = report.errors.is_empty();
            print_json_with_ok(
                &serde_json::json!({
                    "ok": ok,
                    "targetDir": osmat_dir.display().to_string(),
                    "migratedFiles": report.migrated,
                    "skippedFiles": report.skipped,
                    "errors": report.errors,
                }),
                ok,
            )
        }
        CliCommand::Version => {
            println!("osmat-runner-native {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        CliCommand::Usage => {
            let _ = writeln!(
                io::stderr(),
                "Usage: osmat-runner-native [doctor|live-status|launch-spec|system-status|remote-control-status|codex-control [status|enable|repair|remove]|discover|migrate-legacy [--include-db]|version]"
            );
            ExitCode::from(2)
        }
    }
}
