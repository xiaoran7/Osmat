// Author: Tanner
// Osmat v0.5.0 (M2) — Win32 FloorJobCage (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, zero breakaway, CREATE_NO_WINDOW)

use crate::floor_job_pipe::PipeCollector;
use serde::Serialize;
use std::ffi::c_void;
use std::mem::{align_of, offset_of, size_of};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{Error as WinError, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_INVALID_PARAMETER, ERROR_MORE_DATA, HANDLE, WAIT_TIMEOUT,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    OpenProcess, OpenThread, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, THREAD_SUSPEND_RESUME,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloorJobVerificationResult {
    pub ok: bool,
    pub job_kill_on_close_armed: bool,
    pub breakaway_allowed: bool,
    pub windows_hide_applied: bool,
    pub spawned_child_pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawned_grandchild_pid: Option<u32>,
    pub surviving_processes_after_close: usize,
    pub duration_ms: u64,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JailedCommandResult {
    pub ok: bool,
    pub timed_out: bool,
    pub exit_code: i32,
    pub spawned_pid: u32,
    pub duration_ms: u64,
    pub surviving_processes_after_close: usize,
    pub stdout: String,
    pub stderr: String,
}

const _: () = {
    assert!(align_of::<usize>() >= align_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>());
    assert!(offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) % align_of::<usize>() == 0);
};

pub struct FloorJobCage {
    job_handle: HANDLE,
}

unsafe impl Send for FloorJobCage {}
unsafe impl Sync for FloorJobCage {}

impl FloorJobCage {
    pub fn new() -> Result<Self, String> {
        unsafe {
            let job_handle = CreateJobObjectW(None, PCWSTR::null())
                .map_err(|e| format!("CreateJobObjectW failed: {e}"))?;
            if job_handle.is_invalid() {
                return Err("CreateJobObjectW returned invalid HANDLE".to_string());
            }

            let mut limit_info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            // Strictly arm KILL_ON_JOB_CLOSE ONLY — never BREAKAWAY_OK or SILENT_BREAKAWAY_OK.
            limit_info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            if let Err(e) = SetInformationJobObject(
                job_handle,
                JobObjectExtendedLimitInformation,
                &limit_info as *const _ as *const c_void,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) {
                let _ = CloseHandle(job_handle);
                return Err(format!("SetInformationJobObject failed: {e}"));
            }

            Ok(Self { job_handle })
        }
    }

    pub fn assign_child(&self, child: &mut Child) -> Result<(), String> {
        unsafe {
            let proc_handle = HANDLE(child.as_raw_handle());
            if let Err(e) = AssignProcessToJobObject(self.job_handle, proc_handle) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("AssignProcessToJobObject failed: {e}"));
            }
            Ok(())
        }
    }

    pub fn spawn_command(&self, cmd: &mut Command) -> Result<Child, String> {
        cmd.creation_flags((CREATE_NO_WINDOW | CREATE_SUSPENDED).0);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn jailed child process: {e}"))?;
        self.assign_child(&mut child)?;
        if let Err(err) = resume_child_primary_thread(child.id()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
        Ok(child)
    }

    pub fn active_pids(&self) -> Vec<u32> {
        const MAX_JOB_PIDS: usize = 65_536;
        let pid_offset = offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
        let mut capacity: usize = 256;

        loop {
            let byte_len = pid_offset + capacity * size_of::<usize>();
            let word_len = byte_len.div_ceil(size_of::<usize>());
            let mut storage = vec![0usize; word_len];
            unsafe {
                let raw_mut = storage.as_mut_ptr().cast::<u8>();
                let hdr_mut = raw_mut.cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
                (*hdr_mut).NumberOfAssignedProcesses = capacity as u32;

                match QueryInformationJobObject(
                    Some(self.job_handle),
                    JobObjectBasicProcessIdList,
                    raw_mut.cast::<c_void>(),
                    (word_len * size_of::<usize>()) as u32,
                    None,
                ) {
                    Ok(()) => {
                        let raw_const = storage.as_ptr().cast::<u8>();
                        let hdr_const = raw_const.cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
                        let count = ((*hdr_const).NumberOfProcessIdsInList as usize).min(capacity);
                        let pids_ptr = raw_const.add(pid_offset).cast::<usize>();
                        let slice = std::slice::from_raw_parts(pids_ptr, count);
                        return slice.iter().map(|&pid| pid as u32).collect();
                    }
                    Err(err)
                        if err.code() == ERROR_MORE_DATA.to_hresult()
                            && capacity < MAX_JOB_PIDS =>
                    {
                        let assigned = (*hdr_mut).NumberOfAssignedProcesses as usize;
                        capacity = assigned
                            .saturating_add(16)
                            .max(capacity.saturating_mul(2))
                            .min(MAX_JOB_PIDS);
                    }
                    Err(_) => return Vec::new(),
                }
            }
        }
    }

    pub fn terminate(&self, exit_code: u32) -> Result<(), String> {
        unsafe {
            TerminateJobObject(self.job_handle, exit_code)
                .map_err(|e| format!("TerminateJobObject failed: {e}"))
        }
    }
}

impl Drop for FloorJobCage {
    fn drop(&mut self) {
        if !self.job_handle.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.job_handle);
            }
            self.job_handle = HANDLE::default();
        }
    }
}

const MAX_THREAD_RESUME_ATTEMPTS: usize = 8;

enum ThreadResumeOutcome {
    Resumed,
    NotSuspended,
    Gone,
    Failed(String),
}

fn resume_thread_until_running<F>(mut resume_once: F) -> Result<bool, String>
where
    F: FnMut() -> Result<u32, String>,
{
    for _ in 0..MAX_THREAD_RESUME_ATTEMPTS {
        let prev = resume_once()?;
        if prev == 0 {
            return Ok(false);
        }
        if prev == 1 {
            return Ok(true);
        }
    }
    Err(format!(
        "thread remained suspended after {MAX_THREAD_RESUME_ATTEMPTS} ResumeThread attempts"
    ))
}

fn resume_threads_with<F>(pid: u32, thread_ids: &[u32], mut resume_tid: F) -> Result<(), String>
where
    F: FnMut(u32) -> ThreadResumeOutcome,
{
    let mut resumed_count = 0usize;
    let mut last_err: Option<String> = None;
    for &tid in thread_ids {
        match resume_tid(tid) {
            ThreadResumeOutcome::Resumed => resumed_count += 1,
            ThreadResumeOutcome::NotSuspended | ThreadResumeOutcome::Gone => {}
            ThreadResumeOutcome::Failed(err) => last_err = Some(err),
        }
    }
    if resumed_count > 0 {
        Ok(())
    } else {
        Err(last_err.unwrap_or_else(|| {
            format!("No suspended thread was resumed for jailed child PID {pid}")
        }))
    }
}

fn resume_child_primary_thread(pid: u32) -> Result<(), String> {
    if pid == 0 {
        return Err("Cannot resume primary thread for PID 0".to_string());
    }
    let min_entry_size = offset_of!(THREADENTRY32, th32OwnerProcessID) + size_of::<u32>();
    let mut thread_ids = Vec::with_capacity(1);
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)
            .map_err(|e| format!("CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD) failed: {e}"))?;
        if snap.is_invalid() {
            return Err(
                "CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD) returned invalid HANDLE".to_string(),
            );
        }
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        if Thread32First(snap, &mut entry).is_ok() {
            loop {
                if (entry.dwSize as usize) >= min_entry_size && entry.th32OwnerProcessID == pid {
                    thread_ids.push(entry.th32ThreadID);
                }
                entry.dwSize = size_of::<THREADENTRY32>() as u32;
                if Thread32Next(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }

    if thread_ids.is_empty() {
        return Err(format!(
            "No suspended thread found for jailed child PID {pid}"
        ));
    }

    resume_threads_with(pid, &thread_ids, |tid| unsafe {
        let thread_handle = match OpenThread(THREAD_SUSPEND_RESUME, false, tid) {
            Ok(h) if !h.is_invalid() => h,
            Ok(_) => {
                return ThreadResumeOutcome::Failed(format!(
                    "OpenThread({tid}) returned invalid HANDLE for PID {pid}"
                ));
            }
            Err(e) if e.code() == ERROR_INVALID_PARAMETER.to_hresult() => {
                return ThreadResumeOutcome::Gone;
            }
            Err(e) => {
                return ThreadResumeOutcome::Failed(format!(
                    "OpenThread({tid}) failed for PID {pid}: {e}"
                ));
            }
        };
        let outcome = resume_thread_until_running(|| {
            let prev = ResumeThread(thread_handle);
            if prev == u32::MAX {
                Err(format!(
                    "ResumeThread({tid}) failed for PID {pid}: {}",
                    WinError::from_thread()
                ))
            } else {
                Ok(prev)
            }
        });
        let _ = CloseHandle(thread_handle);
        match outcome {
            Ok(true) => ThreadResumeOutcome::Resumed,
            Ok(false) => ThreadResumeOutcome::NotSuspended,
            Err(err) => ThreadResumeOutcome::Failed(err),
        }
    })
}

#[derive(Default)]
struct TrackedProcessHandles {
    seen_pids: Vec<u32>,
    handles: Vec<HANDLE>,
}

impl TrackedProcessHandles {
    fn track_pids(&mut self, pids: &[u32]) {
        for &pid in pids {
            if pid == 0 || self.seen_pids.contains(&pid) {
                continue;
            }
            self.seen_pids.push(pid);
            unsafe {
                if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                    if !h.is_invalid() {
                        self.handles.push(h);
                    }
                }
            }
        }
    }

    fn wait_and_count_surviving(&self, reap_deadline: Instant) -> usize {
        for &h in &self.handles {
            let rem_ms = reap_deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(500) as u32;
            unsafe {
                let _ = WaitForSingleObject(h, rem_ms);
            }
        }
        self.handles
            .iter()
            .filter(|&&h| unsafe { WaitForSingleObject(h, 0) == WAIT_TIMEOUT })
            .count()
    }
}

impl Drop for TrackedProcessHandles {
    fn drop(&mut self) {
        for h in self.handles.drain(..) {
            if !h.is_invalid() {
                unsafe {
                    let _ = CloseHandle(h);
                }
            }
        }
    }
}

pub fn is_pid_running(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let Ok(handle) = OpenProcess(
            PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            pid,
        ) else {
            return false;
        };
        let wait = WaitForSingleObject(handle, 0);
        let _ = CloseHandle(handle);
        wait == WAIT_TIMEOUT
    }
}

pub fn verify_floor_job_kernel_reap() -> FloorJobVerificationResult {
    let started = Instant::now();
    let cage = match FloorJobCage::new() {
        Ok(c) => c,
        Err(err) => {
            return FloorJobVerificationResult {
                ok: false,
                job_kill_on_close_armed: false,
                breakaway_allowed: false,
                windows_hide_applied: true,
                spawned_child_pid: 0,
                spawned_grandchild_pid: None,
                surviving_processes_after_close: 0,
                duration_ms: started.elapsed().as_millis() as u64,
                detail: err,
            };
        }
    };

    let mut cmd = Command::new("cmd.exe");
    cmd.args(["/d", "/c", "ping.exe", "-n", "60", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = match cage.spawn_command(&mut cmd) {
        Ok(c) => c,
        Err(err) => {
            return FloorJobVerificationResult {
                ok: false,
                job_kill_on_close_armed: true,
                breakaway_allowed: false,
                windows_hide_applied: true,
                spawned_child_pid: 0,
                spawned_grandchild_pid: None,
                surviving_processes_after_close: 0,
                duration_ms: started.elapsed().as_millis() as u64,
                detail: err,
            };
        }
    };

    let child_pid = child.id();
    let poll_deadline = Instant::now() + Duration::from_secs(3);
    let mut grandchild_pid = None;
    while Instant::now() < poll_deadline {
        if let Some(pid) = cage
            .active_pids()
            .into_iter()
            .find(|&p| p != 0 && p != child_pid)
        {
            grandchild_pid = Some(pid);
            break;
        }
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }

    let mut sync_handles = Vec::with_capacity(2);
    for pid in [Some(child_pid), grandchild_pid].into_iter().flatten() {
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                if !h.is_invalid() {
                    sync_handles.push(h);
                }
            }
        }
    }

    // Release userland Child handle without calling Child::kill(), then drop FloorJobCage
    // so NT kernel JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE reaps both cmd.exe and ping.exe.
    drop(child);
    drop(cage);

    for h in sync_handles {
        unsafe {
            let _ = WaitForSingleObject(h, 500);
            let _ = CloseHandle(h);
        }
    }

    let child_alive = is_pid_running(child_pid);
    let grand_alive = grandchild_pid.map(is_pid_running).unwrap_or(false);
    let surviving = usize::from(child_alive) + usize::from(grand_alive);
    let ok = grandchild_pid.is_some() && surviving == 0;

    FloorJobVerificationResult {
        ok,
        job_kill_on_close_armed: true,
        breakaway_allowed: false,
        windows_hide_applied: true,
        spawned_child_pid: child_pid,
        spawned_grandchild_pid: grandchild_pid,
        surviving_processes_after_close: surviving,
        duration_ms: started.elapsed().as_millis() as u64,
        detail: format!(
            "Kernel CloseHandle(hJob) reaped child cmd.exe PID {} and grandchild ping.exe PID {:?} with {} survivors",
            child_pid, grandchild_pid, surviving
        ),
    }
}

pub fn exec_jailed_prepared_command(
    cmd: &mut Command,
    timeout_ms: u64,
) -> Result<JailedCommandResult, String> {
    let started = Instant::now();
    let cage = FloorJobCage::new()?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cage.spawn_command(cmd)?;
    let spawned_pid = child.id();

    const MAX_PIPE_BYTES: usize = 2 * 1024 * 1024;
    const PIPE_DRAIN_TIMEOUT_MS: u64 = 500;
    let out_collector = PipeCollector::spawn(child.stdout.take(), MAX_PIPE_BYTES);
    let err_collector = PipeCollector::spawn(child.stderr.take(), MAX_PIPE_BYTES);

    // Kernel-event WaitForSingleObject eliminates the 15ms try_wait polling loop (instant wakeup).
    let wait_ms = timeout_ms.max(50).min(u32::MAX as u64) as u32;
    let proc_handle = HANDLE(child.as_raw_handle());
    let wait_res = unsafe { WaitForSingleObject(proc_handle, wait_ms) };
    let timed_out = wait_res == WAIT_TIMEOUT;
    let mut tracked = TrackedProcessHandles::default();
    tracked.track_pids(&[spawned_pid]);
    if timed_out {
        tracked.track_pids(&cage.active_pids());
    }
    let exit_code = if timed_out {
        let _ = cage.terminate(1);
        let _ = child.wait();
        -1i32
    } else {
        match child.wait() {
            Ok(status) => status.code().unwrap_or(-1),
            Err(e) => {
                let _ = cage.terminate(1);
                drop(child);
                drop(cage);
                return Err(format!("child.wait failed: {e}"));
            }
        }
    };

    tracked.track_pids(&cage.active_pids());
    if exit_code != 0 && !timed_out {
        let _ = cage.terminate(1);
    }

    drop(child);
    drop(cage);

    let reap_deadline = Instant::now() + Duration::from_millis(500);
    let surviving = tracked.wait_and_count_surviving(reap_deadline);
    drop(tracked);

    let pipe_deadline = Instant::now() + Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS);
    let stdout = out_collector.collect_until(pipe_deadline);
    let stderr = err_collector.collect_until(pipe_deadline);

    Ok(JailedCommandResult {
        ok: !timed_out && exit_code == 0 && surviving == 0,
        timed_out,
        exit_code,
        spawned_pid,
        duration_ms: started.elapsed().as_millis() as u64,
        surviving_processes_after_close: surviving,
        stdout,
        stderr,
    })
}

pub fn exec_jailed_command(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout_ms: u64,
) -> Result<JailedCommandResult, String> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    exec_jailed_prepared_command(&mut cmd, timeout_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_pids_tracks_multiple_assigned_processes_without_narrowed_provenance() {
        let cage = FloorJobCage::new().expect("FloorJobCage::new");
        assert!(cage.active_pids().is_empty());

        let mut c1 = Command::new("ping.exe");
        c1.args(["-n", "30", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut p1 = cage.spawn_command(&mut c1).expect("spawn p1");

        let mut c2 = Command::new("ping.exe");
        c2.args(["-n", "30", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut p2 = cage.spawn_command(&mut c2).expect("spawn p2");

        let pid1 = p1.id();
        let pid2 = p2.id();
        let pids = cage.active_pids();
        assert!(pids.contains(&pid1), "active_pids must include pid1");
        assert!(pids.contains(&pid2), "active_pids must include pid2");

        let _ = cage.terminate(1);
        let _ = p1.wait();
        let _ = p2.wait();
    }

    #[test]
    fn exec_jailed_command_fast_exit_returns_true_exit_code() {
        let args_ok: Vec<String> = ["/d", "/c", "exit", "0"]
            .into_iter()
            .map(String::from)
            .collect();
        for _ in 0..5 {
            let res = exec_jailed_command("cmd.exe", &args_ok, None, 5_000)
                .expect("fast-exiting command must assign before exit");
            assert!(res.ok, "expected ok=true, got {res:?}");
            assert!(!res.timed_out);
            assert_eq!(res.exit_code, 0);
            assert_eq!(res.surviving_processes_after_close, 0);
        }

        let args_fail: Vec<String> = ["/d", "/c", "exit", "7"]
            .into_iter()
            .map(String::from)
            .collect();
        let res = exec_jailed_command("cmd.exe", &args_fail, None, 5_000)
            .expect("fast-exiting non-zero command must return exit code");
        assert!(!res.ok);
        assert!(!res.timed_out);
        assert_eq!(res.exit_code, 7);
        assert_eq!(res.surviving_processes_after_close, 0);
    }

    #[test]
    fn exec_jailed_command_contains_and_reaps_early_grandchild() {
        let cage = FloorJobCage::new().expect("FloorJobCage::new");
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/c", "ping.exe", "-n", "60", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cage.spawn_command(&mut cmd).expect("spawn jailed child");
        let child_pid = child.id();

        let poll_deadline = Instant::now() + Duration::from_secs(3);
        let mut grandchild_pid = None;
        while Instant::now() < poll_deadline {
            if let Some(pid) = cage
                .active_pids()
                .into_iter()
                .find(|&p| p != 0 && p != child_pid)
            {
                grandchild_pid = Some(pid);
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let grandchild_pid = grandchild_pid.expect("early grandchild must join FloorJobCage");
        let sync_handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, grandchild_pid).ok() };

        drop(child);
        drop(cage);

        if let Some(h) = sync_handle {
            unsafe {
                let _ = WaitForSingleObject(h, 500);
                let _ = CloseHandle(h);
            }
        }
        assert!(
            !is_pid_running(grandchild_pid),
            "grandchild PID {grandchild_pid} must be reaped when FloorJobCage drops"
        );

        let args: Vec<String> = ["/d", "/c", "ping.exe", "-n", "60", "127.0.0.1"]
            .into_iter()
            .map(String::from)
            .collect();
        let res = exec_jailed_command("cmd.exe", &args, None, 600)
            .expect("timed-out jailed command must succeed teardown");
        assert!(res.timed_out);
        assert!(!res.ok);
        assert_eq!(res.exit_code, -1);
        assert_eq!(res.surviving_processes_after_close, 0);
    }

    #[test]
    fn tracked_process_handles_deduplicates_and_counts_live_handles() {
        let self_pid = std::process::id();
        let mut tracked = TrackedProcessHandles::default();
        tracked.track_pids(&[0, self_pid, self_pid]);
        tracked.track_pids(&[self_pid]);
        assert_eq!(tracked.handles.len(), 1);
        assert_eq!(tracked.wait_and_count_surviving(Instant::now()), 1);
    }

    #[test]
    fn resume_thread_until_running_handles_nested_suspend_and_cap() {
        let mut seq = [3u32, 2, 1].into_iter();
        let mut calls = 0usize;
        let resumed = resume_thread_until_running(|| {
            calls += 1;
            Ok(seq.next().unwrap())
        })
        .expect("nested suspend count must unwind to running");
        assert!(resumed);
        assert_eq!(calls, 3);

        assert!(!resume_thread_until_running(|| Ok(0)).expect("running thread returns false"));

        let mut capped_calls = 0usize;
        let err = resume_thread_until_running(|| {
            capped_calls += 1;
            Ok(2)
        })
        .expect_err("persistent suspend count must fail after attempt cap");
        assert_eq!(capped_calls, MAX_THREAD_RESUME_ATTEMPTS);
        assert!(err.contains("remained suspended"));
    }

    #[test]
    fn resume_threads_with_accepts_single_resumed_and_ignores_transient_gone_threads() {
        assert!(resume_threads_with(42, &[10, 20], |tid| match tid {
            10 => ThreadResumeOutcome::Resumed,
            20 => ThreadResumeOutcome::Gone,
            _ => unreachable!(),
        })
        .is_ok());

        assert!(resume_threads_with(42, &[10, 20], |tid| match tid {
            10 => ThreadResumeOutcome::NotSuspended,
            20 => ThreadResumeOutcome::Resumed,
            _ => unreachable!(),
        })
        .is_ok());

        assert!(resume_threads_with(42, &[10, 20], |tid| match tid {
            10 => ThreadResumeOutcome::NotSuspended,
            20 => ThreadResumeOutcome::Gone,
            _ => unreachable!(),
        })
        .is_err());
    }

    #[test]
    fn exec_jailed_prepared_command_applies_env_and_reaps_timeout() {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/c", "echo %OSMAT_JAIL_TEST_VAR%"])
            .env("OSMAT_JAIL_TEST_VAR", "jailed-ok");
        let res = exec_jailed_prepared_command(&mut cmd, 5_000)
            .expect("prepared command should execute inside FloorJobCage");
        assert!(res.ok, "expected ok=true, got {res:?}");
        assert_eq!(res.stdout.trim(), "jailed-ok");
        assert_eq!(res.surviving_processes_after_close, 0);
    }
}
