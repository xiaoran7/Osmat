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
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{Error as WinError, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, ERROR_MORE_DATA, HANDLE, WAIT_TIMEOUT};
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
    OpenProcess, OpenThread, ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    THREAD_SUSPEND_RESUME,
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
            return Err("CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD) returned invalid HANDLE".to_string());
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

        if thread_ids.is_empty() {
            return Err(format!("No suspended thread found for jailed child PID {pid}"));
        }

        for tid in thread_ids {
            let thread_handle = OpenThread(THREAD_SUSPEND_RESUME, false, tid)
                .map_err(|e| format!("OpenThread({tid}) failed for PID {pid}: {e}"))?;
            if thread_handle.is_invalid() {
                return Err(format!("OpenThread({tid}) returned invalid HANDLE for PID {pid}"));
            }
            let prev_suspend_count = ResumeThread(thread_handle);
            let resume_err = if prev_suspend_count == u32::MAX {
                Some(WinError::from_thread())
            } else {
                None
            };
            let _ = CloseHandle(thread_handle);
            if let Some(err) = resume_err {
                return Err(format!("ResumeThread({tid}) failed for PID {pid}: {err}"));
            }
        }
    }
    Ok(())
}

fn count_surviving_pids_with<F>(pids: &[u32], mut is_running: F) -> usize
where
    F: FnMut(u32) -> bool,
{
    let mut seen = Vec::with_capacity(pids.len());
    let mut surviving = 0usize;
    for &pid in pids {
        if pid != 0 && !seen.contains(&pid) {
            seen.push(pid);
            if is_running(pid) {
                surviving += 1;
            }
        }
    }
    surviving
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

fn read_bounded_and_drain_into<R: Read, F: FnMut(&[u8])>(
    mut reader: R,
    limit: usize,
    mut on_bytes: F,
) {
    let mut captured = 0usize;
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = limit.saturating_sub(captured);
                if remaining > 0 {
                    let take = n.min(remaining);
                    on_bytes(&chunk[..take]);
                    captured += take;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

#[cfg(test)]
fn read_bounded_and_drain<R: Read>(r: R, limit: u64) -> String {
    let mut buf = Vec::new();
    read_bounded_and_drain_into(r, limit.min(usize::MAX as u64) as usize, |bytes| {
        buf.extend_from_slice(bytes);
    });
    String::from_utf8_lossy(&buf).into_owned()
}

struct PipeState {
    buf: Vec<u8>,
    finished: bool,
}

struct PipeCollector {
    shared: Arc<(Mutex<PipeState>, Condvar)>,
}

impl PipeCollector {
    fn spawn<R: Read + Send + 'static>(pipe: Option<R>, limit: usize) -> Self {
        let Some(reader) = pipe else {
            return Self {
                shared: Arc::new((
                    Mutex::new(PipeState {
                        buf: Vec::new(),
                        finished: true,
                    }),
                    Condvar::new(),
                )),
            };
        };
        let shared = Arc::new((
            Mutex::new(PipeState {
                buf: Vec::new(),
                finished: false,
            }),
            Condvar::new(),
        ));
        let bg = Arc::clone(&shared);
        thread::spawn(move || {
            read_bounded_and_drain_into(reader, limit, |bytes| {
                let (lock, _) = &*bg;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                state.buf.extend_from_slice(bytes);
            });
            let (lock, cvar) = &*bg;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            state.finished = true;
            cvar.notify_all();
        });
        Self { shared }
    }

    fn collect_until(self, deadline: Instant) -> String {
        let (lock, cvar) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !state.finished {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if rem.is_zero() {
                break;
            }
            let (guard, wait_res) = cvar
                .wait_timeout(state, rem)
                .unwrap_or_else(|e| e.into_inner());
            state = guard;
            if wait_res.timed_out() {
                break;
            }
        }
        String::from_utf8_lossy(&state.buf).into_owned()
    }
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

    const MAX_PIPE_BYTES: usize = 2 * 1024 * 1024;
    const PIPE_DRAIN_TIMEOUT_MS: u64 = 500;
    let out_collector = PipeCollector::spawn(child.stdout.take(), MAX_PIPE_BYTES);
    let err_collector = PipeCollector::spawn(child.stderr.take(), MAX_PIPE_BYTES);

    // Kernel-event WaitForSingleObject eliminates the 15ms try_wait polling loop (instant wakeup).
    let wait_ms = timeout_ms.max(50).min(u32::MAX as u64) as u32;
    let proc_handle = HANDLE(child.as_raw_handle() as *mut c_void);
    let wait_res = unsafe { WaitForSingleObject(proc_handle, wait_ms) };
    let timed_out = wait_res == WAIT_TIMEOUT;
    let mut tracked_pids = if timed_out {
        cage.active_pids()
    } else {
        Vec::new()
    };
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

    for pid in cage.active_pids() {
        if pid != 0 && !tracked_pids.contains(&pid) {
            tracked_pids.push(pid);
        }
    }
    if spawned_pid != 0 && !tracked_pids.contains(&spawned_pid) {
        tracked_pids.push(spawned_pid);
    }
    let mut sync_handles = Vec::with_capacity(tracked_pids.len());
    for &pid in &tracked_pids {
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

    let pipe_deadline = Instant::now() + Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS);
    let stdout = out_collector.collect_until(pipe_deadline);
    let stderr = err_collector.collect_until(pipe_deadline);
    let surviving = count_surviving_pids_with(&tracked_pids, is_pid_running);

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
    fn count_surviving_pids_reports_grandchild_and_deduplicates() {
        assert_eq!(
            count_surviving_pids_with(&[100, 200], |pid| pid == 200),
            1
        );
        assert_eq!(
            count_surviving_pids_with(&[100, 200, 200, 0, 300], |pid| pid == 200 || pid == 300),
            2
        );
        assert_eq!(
            count_surviving_pids_with(&[100, 200, 0], |_| false),
            0
        );
        let self_pid = std::process::id();
        assert_eq!(
            count_surviving_pids_with(&[0, self_pid, self_pid], is_pid_running),
            1
        );
    }

    #[test]
    fn bounded_pipe_collector_returns_captured_output_after_deadline() {
        let (reader, mut writer) = io::pipe().expect("io::pipe");
        let collector = PipeCollector::spawn(Some(reader), 1024);
        writer
            .write_all(b"partial output before hang")
            .expect("write partial output");
        writer.flush().expect("flush partial output");

        let started = Instant::now();
        let captured = collector.collect_until(started + Duration::from_millis(120));
        let elapsed = started.elapsed();

        assert_eq!(captured, "partial output before hang");
        assert!(
            elapsed < Duration::from_millis(1_000),
            "collect_until must return promptly after deadline, took {elapsed:?}"
        );
        drop(writer);
    }
}
