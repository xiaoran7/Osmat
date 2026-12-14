// Author: Tanner
// Osmat v0.5.0 (M2) — Win32 FloorJobCage (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, zero breakaway, CREATE_NO_WINDOW)

use serde::Serialize;
use std::ffi::c_void;
use std::io::{self, Read};
use std::mem::{align_of, offset_of, size_of};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_MORE_DATA, HANDLE, WAIT_TIMEOUT};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    OpenProcess, WaitForSingleObject, CREATE_NO_WINDOW, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE,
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
            let proc_handle = HANDLE(child.as_raw_handle() as *mut c_void);
            if let Err(e) = AssignProcessToJobObject(self.job_handle, proc_handle) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("AssignProcessToJobObject failed: {e}"));
            }
            Ok(())
        }
    }

    pub fn spawn_command(&self, cmd: &mut Command) -> Result<Child, String> {
        cmd.creation_flags(CREATE_NO_WINDOW.0);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn jailed child process: {e}"))?;
        self.assign_child(&mut child)?;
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

fn read_bounded_and_drain<R: Read>(mut r: R, limit: u64) -> String {
    let mut buf = Vec::new();
    let _ = (&mut r).take(limit).read_to_end(&mut buf);
    let _ = io::copy(&mut r, &mut io::sink());
    String::from_utf8_lossy(&buf).into_owned()
}

pub fn exec_jailed_command(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout_ms: u64,
) -> Result<JailedCommandResult, String> {
    let started = Instant::now();
    let cage = FloorJobCage::new()?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let mut child = cage.spawn_command(&mut cmd)?;
    let spawned_pid = child.id();

    const MAX_PIPE_BYTES: u64 = 2 * 1024 * 1024;
    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    let out_handle = thread::spawn(move || {
        out_pipe
            .map(|r| read_bounded_and_drain(r, MAX_PIPE_BYTES))
            .unwrap_or_default()
    });
    let err_handle = thread::spawn(move || {
        err_pipe
            .map(|r| read_bounded_and_drain(r, MAX_PIPE_BYTES))
            .unwrap_or_default()
    });

    // Kernel-event WaitForSingleObject eliminates the 15ms try_wait polling loop (instant wakeup).
    let wait_ms = timeout_ms.max(50).min(u32::MAX as u64) as u32;
    let proc_handle = HANDLE(child.as_raw_handle() as *mut c_void);
    let wait_res = unsafe { WaitForSingleObject(proc_handle, wait_ms) };
    let timed_out = wait_res == WAIT_TIMEOUT;
    let exit_code = if timed_out {
        let _ = cage.terminate(1);
        let _ = child.wait();
        -1i32
    } else {
        match child.wait() {
            Ok(status) => status.code().unwrap_or(-1),
            Err(e) => return Err(format!("child.wait failed: {e}")),
        }
    };

    let mut tracked_pids = cage.active_pids();
    if !tracked_pids.contains(&spawned_pid) {
        tracked_pids.push(spawned_pid);
    }
    let mut sync_handles = Vec::with_capacity(tracked_pids.len());
    for pid in tracked_pids {
        if pid != 0 {
            unsafe {
                if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                    if !h.is_invalid() {
                        sync_handles.push(h);
                    }
                }
            }
        }
    }

    drop(child);
    drop(cage);

    let reap_deadline = Instant::now() + Duration::from_millis(500);
    for h in sync_handles {
        let rem_ms = reap_deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(500) as u32;
        unsafe {
            let _ = WaitForSingleObject(h, rem_ms);
            let _ = CloseHandle(h);
        }
    }

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    let surviving = usize::from(is_pid_running(spawned_pid));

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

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
    fn read_bounded_and_drain_prevents_broken_pipe_above_limit() {
        let (mut reader, mut writer) = io::pipe().expect("io::pipe");
        let writer_thread = thread::spawn(move || {
            let chunk = vec![b'x'; 64 * 1024];
            // Write 2.5 MiB (> 2 MiB cap) and assert zero BrokenPipe errors.
            for _ in 0..40 {
                writer.write_all(&chunk).expect("pipe write must not EPIPE");
            }
        });
        let captured = read_bounded_and_drain(&mut reader, 2 * 1024 * 1024);
        writer_thread.join().expect("writer thread join");
        assert_eq!(captured.len(), 2 * 1024 * 1024);
    }
}
