// Author: Tanner
// Osmat Desktop — Managed `osmat-runner` Job Cage Reaping & Launch Environment Hygiene

use osmat_runner::{try_disarm_watchdog_for_stop, OsmatRunnerStatus, RunnerActionOutcome};
use osmat_win_driver::FloorJobCage;
use std::ffi::OsStr;
use std::path::Path;
use std::process::{Child, Command};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

pub(crate) trait ReapableJobCage {
    fn terminate_cage(&self, exit_code: u32);
}

impl ReapableJobCage for FloorJobCage {
    fn terminate_cage(&self, exit_code: u32) {
        let _ = self.terminate(exit_code);
    }
}

/// Terminates and drops any active job cage stored in `cage_slot` after releasing the mutex.
pub(crate) fn reap_job_cage_slot<C: ReapableJobCage>(cage_slot: &Mutex<Option<C>>) -> bool {
    let taken_job = cage_slot.lock().ok().and_then(|mut g| g.take());
    if let Some(cage) = taken_job {
        cage.terminate_cage(1);
        drop(cage);
        true
    } else {
        false
    }
}

/// Returns the PID of a still-running managed child. If the tracked child has exited,
/// clears `child_slot`, releases its mutex, and eagerly terminates and drops `cage_slot`.
pub(crate) fn poll_managed_child_or_reap_cage<C: ReapableJobCage>(
    child_slot: &Mutex<Option<Child>>,
    cage_slot: &Mutex<Option<C>>,
) -> Option<u32> {
    let (alive_pid, exited) = {
        let mut guard = child_slot.lock().ok()?;
        let child = guard.as_mut()?;
        match child.try_wait() {
            Ok(None) => (Some(child.id()), false),
            _ => {
                *guard = None;
                (None, true)
            }
        }
    };
    if exited {
        reap_job_cage_slot(cage_slot);
    }
    alive_pid
}

/// Terminates and drops any managed job cage and kills/waits any tracked child handle.
pub(crate) fn reap_managed_child_and_cage<C: ReapableJobCage>(
    child_slot: &Mutex<Option<Child>>,
    cage_slot: &Mutex<Option<C>>,
) {
    let taken_child = child_slot.lock().ok().and_then(|mut g| g.take());
    let _ = reap_job_cage_slot(cage_slot);
    if let Some(mut child) = taken_child {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Reaps any orphaned job cage when `child_slot` is already `None`.
pub(crate) fn reap_orphaned_job_cage<C: ReapableJobCage>(
    child_slot: &Mutex<Option<Child>>,
    cage_slot: &Mutex<Option<C>>,
) -> bool {
    let has_child = child_slot.lock().ok().map(|g| g.is_some()).unwrap_or(true);
    if has_child {
        return false;
    }
    reap_job_cage_slot(cage_slot)
}

/// Reaps any stale managed child or orphaned job cage before checking `port_conflict`,
/// re-probing live status if a stale process or cage was cleaned up.
pub(crate) fn reap_stale_runner_before_port_conflict<C, FProbe>(
    child_slot: &Mutex<Option<Child>>,
    cage_slot: &Mutex<Option<C>>,
    current: OsmatRunnerStatus,
    port_conflict: bool,
    re_probe: FProbe,
) -> (OsmatRunnerStatus, bool)
where
    C: ReapableJobCage,
    FProbe: FnOnce() -> (OsmatRunnerStatus, bool),
{
    if poll_managed_child_or_reap_cage(child_slot, cage_slot).is_some() {
        reap_managed_child_and_cage(child_slot, cage_slot);
        return re_probe();
    }
    if reap_orphaned_job_cage(child_slot, cage_slot) {
        return re_probe();
    }
    (current, port_conflict)
}

/// Stops an Osmat-managed runner while preserving `EXTERNAL_RUNNER_PROTECTED` for external
/// standalone runners and reaping any lingering job cage even when no child handle remains.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_interactive_stop<C, FSetErr, FWake, FRefresh>(
    current: OsmatRunnerStatus,
    stop_requested: &AtomicBool,
    watchdog_armed: &AtomicBool,
    child_slot: &Mutex<Option<Child>>,
    cage_slot: &Mutex<Option<C>>,
    set_last_error: FSetErr,
    notify_wake: FWake,
    refresh_status: FRefresh,
) -> RunnerActionOutcome
where
    C: ReapableJobCage,
    FSetErr: FnOnce(Option<String>),
    FWake: FnOnce(),
    FRefresh: FnOnce() -> OsmatRunnerStatus,
{
    if !try_disarm_watchdog_for_stop(
        &current.state,
        current.host_not_running && !current.managed_by_osmat,
        stop_requested,
        watchdog_armed,
    ) {
        let msg = "当前运行的是外部独立启动的 Runner，Osmat 不会强行终止非自身托管进程".to_string();
        set_last_error(Some(msg.clone()));
        return RunnerActionOutcome {
            ok: false,
            status: OsmatRunnerStatus {
                last_error: Some(msg.clone()),
                ..current
            },
            message: msg,
            error: Some("EXTERNAL_RUNNER_PROTECTED".to_string()),
        };
    }
    notify_wake();
    if current.state != "managed_running"
        && poll_managed_child_or_reap_cage(child_slot, cage_slot).is_none()
    {
        let reaped_cage = reap_job_cage_slot(cage_slot);
        return RunnerActionOutcome {
            ok: true,
            status: if reaped_cage {
                refresh_status()
            } else {
                current
            },
            message: "osmat-runner 当前未在运行".to_string(),
            error: None,
        };
    }
    reap_managed_child_and_cage(child_slot, cage_slot);
    RunnerActionOutcome {
        ok: true,
        status: refresh_status(),
        message: "已安全停止 Osmat 托管的 osmat-runner".to_string(),
        error: None,
    }
}

/// Returns true only when an environment variable is set and contains non-whitespace characters.
pub(crate) fn has_effective_env_value(val: Option<&OsStr>) -> bool {
    val.map(|v| match v.to_str() {
        Some(s) => !s.trim().is_empty(),
        None => !v.is_empty(),
    })
    .unwrap_or(false)
}

/// Strips inherited `AGENT_PLATFORM_IDENTITY` before setting `spec.env_identity` and treats
/// empty or whitespace-only `NODE_BINARY` as unset so the bundled Node binary applies.
pub(crate) fn apply_runner_launch_env_hygiene(
    cmd: &mut Command,
    inherited_node_binary: Option<&OsStr>,
    bundled_node_binary: Option<&Path>,
    env_identity: Option<&str>,
) {
    cmd.env_remove("AGENT_PLATFORM_IDENTITY");
    if let Some(id_env) = env_identity {
        cmd.env("AGENT_PLATFORM_IDENTITY", id_env);
    }
    if !has_effective_env_value(inherited_node_binary) {
        cmd.env_remove("NODE_BINARY");
        if let Some(node) = bundled_node_binary {
            cmd.env("NODE_BINARY", node);
        }
    }
}

pub(crate) enum StartReapResolution {
    ReadyToSpawn(OsmatRunnerStatus, bool),
    ShortCircuit(RunnerActionOutcome),
}

/// Guards automatic start (`clear_stop == false`) and actively starting managed children within
/// the startup grace window (`current.runner_starting && within_starting_grace`) from reaping a
/// live managed child or its job cage, reaps stale managed state when permitted, and re-checks
/// for `external_running` after re-probing so no duplicate runner is spawned.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_start_reap_or_reuse<C, FProbe, FArmLive, FReuseExt>(
    clear_stop: bool,
    within_starting_grace: bool,
    child_slot: &Mutex<Option<Child>>,
    cage_slot: &Mutex<Option<C>>,
    current: OsmatRunnerStatus,
    port_conflict: bool,
    re_probe: FProbe,
    arm_and_wake_live: FArmLive,
    reuse_external: FReuseExt,
) -> StartReapResolution
where
    C: ReapableJobCage,
    FProbe: FnOnce() -> (OsmatRunnerStatus, bool),
    FArmLive: FnOnce(bool),
    FReuseExt: FnOnce(OsmatRunnerStatus) -> RunnerActionOutcome,
{
    if current.state == "external_running" {
        return StartReapResolution::ShortCircuit(reuse_external(current));
    }
    let managed_alive = current.managed_by_osmat
        || poll_managed_child_or_reap_cage(child_slot, cage_slot).is_some();
    if managed_alive && (!clear_stop || (current.runner_starting && within_starting_grace)) {
        arm_and_wake_live(current.binary_found);
        let message = if current.runner_starting {
            "检测到 Osmat 托管的 osmat-runner 正在启动中，已复用当前启动过程".to_string()
        } else {
            "检测到 Osmat 托管的 osmat-runner 进程仍在存活，已交由看门狗继续监测".to_string()
        };
        return StartReapResolution::ShortCircuit(RunnerActionOutcome {
            ok: true,
            status: current,
            message,
            error: None,
        });
    }
    let (current, port_conflict) = reap_stale_runner_before_port_conflict(
        child_slot,
        cage_slot,
        current,
        port_conflict,
        re_probe,
    );
    if current.state == "external_running" {
        return StartReapResolution::ShortCircuit(reuse_external(current));
    }
    StartReapResolution::ReadyToSpawn(current, port_conflict)
}
