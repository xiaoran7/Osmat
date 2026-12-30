// Author: Tanner
// Osmat Native Runner Core — Library Surface, In-Process Win32 Telemetry, Live Probe & Doctor Report
// Upstream protocol attribution: xiaoran7/agenthub (MIT)

mod binary_discovery;
pub mod config;
pub mod control_cli;
pub mod discovery;
pub mod identity_init;
pub(crate) mod identity_validation;
pub mod lifecycle;
pub mod migration;
pub mod process_probe;
pub mod remote_control;
pub mod watchdog;

pub use config::{
    build_unified_runner_launch_spec, configured_runner_port, default_user_home_dir,
    discover_osmat_runner_binary_full, discover_osmat_runner_binary_in,
    ensure_runner_identity_initialized, has_valid_runner_identity, inspect_runner_meta,
    is_ephemeral_workspace_path, is_legacy_binding_migrated, legacy_agenthub_home_dir,
    load_runner_prefs_from, osmat_home_root, osmat_runner_home_dir, read_freshest_local_web_token,
    read_legacy_migration_marker, redact_diagnostic_endpoint_url, save_runner_prefs_to,
    LegacyMigrationMarker, OsmatRunnerPrefs, RunnerPublicMeta, UnifiedRunnerLaunchSpec,
    DEFAULT_RUNNER_PORT, LEGACY_MIGRATION_MARKER_FILE,
};
pub use discovery::{
    discover_local_agent_providers, file_modified_epoch_ms, filter_clean_workspaces,
    probe_local_osmat_hub_sessions, probe_local_osmat_hub_sessions_for_home,
    DiscoveredProviderSummary, LocalOsmatHubSessionsProbe, RunnerDiscoveryReport,
};
pub use lifecycle::{
    apply_runner_auto_start_pref, check_startup_generation, collect_requested_workspaces,
    commit_spawned_runner_if_current, is_within_starting_grace, parse_cli_args,
    read_runner_boot_log_tail, request_managed_runner_stop, resolve_runner_starting,
    run_atomic_runner_restart, wait_for_legacy_runner_release, wait_for_managed_runner_ready,
    CliCommand, LegacyMigrationOutcome, LegacyTakeoverWaitOutcome, OsmatRunnerStatus,
    RunnerActionOutcome, RunnerStartWaitOutcome, StartupCommitOutcome,
    RUNNER_PREFS_SAVE_FAILED_MSG,
};
pub use migration::{
    clear_runner_binding, migrate_legacy_config_between, migrate_legacy_runtime_state_between,
    write_legacy_migration_marker, LegacyMigrationReport,
};
pub use osmat_win_driver::{
    build_doctor_report, collect_system_snapshot, DesktopHostDoctorReport, DeviceSystemSnapshot,
};
pub use process_probe::{
    backup_and_disable_legacy_startup_files, build_local_runner_live_probe,
    classify_runner_executable, default_windows_startup_dir, disable_legacy_startup_after_start,
    format_port_conflict_message, list_running_runner_processes, probe_local_runner_live,
    probe_runner_http_api_status, probe_runner_http_api_status_with_tokens,
    scan_legacy_autostart_entries_in, terminate_verified_legacy_runner, DetectedRunnerProcess,
    LocalRunnerLiveProbe, RunnerHttpStatusProbe,
};
pub use remote_control::{collect_remote_control_status, OsmatRunnerRemoteControlStatus};
pub use watchdog::{
    classify_runner_lifecycle_state, classify_unmanaged_watchdog_probe, format_cooldown_last_error,
    resolve_runner_status_last_error, run_auto_ensure_runner_online,
    should_auto_ensure_runner_online, should_reap_unresponsive_managed_pid, sleep_interruptible,
    try_arm_watchdog_after_failed_boot, try_arm_watchdog_and_clear_stop,
    try_arm_watchdog_if_not_stopped, try_clear_stop_on_auto_start, try_disarm_watchdog_for_stop,
    validate_legacy_takeover_preconditions, AutoEnsureAction, RunnerWatchdogState,
    UnmanagedProbeDisposition, WatchdogRestartDecision, COOLDOWN_LAST_ERROR_MSG,
    COOLDOWN_RETRY_SECS, FAST_BACKOFFS_MS, HEALTHY_RESET_SECS, MANAGED_PROBE_FAILURE_THRESHOLD,
    MANAGED_STARTING_GRACE_SECS, MANAGED_UNRESPONSIVE_LAST_ERROR_MSG,
};

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmatRunnerDoctorReport {
    pub ok: bool,
    pub version: String,
    pub port: u16,
    pub meta: RunnerPublicMeta,
    pub live: LocalRunnerLiveProbe,
    pub osmat_hub_sessions: LocalOsmatHubSessionsProbe,
    pub discovery: RunnerDiscoveryReport,
    pub system: DeviceSystemSnapshot,
    pub host_doctor: DesktopHostDoctorReport,
}

pub fn compute_osmat_runner_doctor_ok(
    system_ok: bool,
    host_doctor_ok: bool,
    live: &LocalRunnerLiveProbe,
) -> bool {
    system_ok
        && host_doctor_ok
        && !live.http_host_not_running
        && !live.port_occupied_by_other
        && !live.duplicate_runners_detected
}

/// Collects a full in-process runner doctor report by linking `osmat-win-driver` natively
/// (zero child-process spawning, zero mock telemetry).
pub fn build_osmat_runner_doctor() -> OsmatRunnerDoctorReport {
    let user_home = default_user_home_dir();
    let osmat_home = osmat_home_root();
    let osmat_runner = osmat_runner_home_dir();
    let legacy_dir = legacy_agenthub_home_dir();
    let port = configured_runner_port();
    let meta = inspect_runner_meta(&osmat_runner, &legacy_dir);
    let live = probe_local_runner_live(port, &osmat_runner, &legacy_dir);
    let osmat_hub_sessions = probe_local_osmat_hub_sessions_for_home(&osmat_home, 1500);
    let discovery = discover_local_agent_providers(&user_home, &osmat_home);
    let system = collect_system_snapshot();
    let host_doctor = build_doctor_report(None);
    OsmatRunnerDoctorReport {
        ok: compute_osmat_runner_doctor_ok(system.ok, host_doctor.ok, &live),
        version: env!("CARGO_PKG_VERSION").to_string(),
        port,
        meta,
        live,
        osmat_hub_sessions,
        discovery,
        system,
        host_doctor,
    }
}

#[cfg(test)]
mod probe_watchdog_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_http_probe;
#[cfg(test)]
mod tests_migration;
