use super::*;
use serde::Deserialize;

#[path = "workspace_files.rs"]
mod workspace_files;

const HOST_RPC_WORKER_QUEUE_CAP: usize = 16;
const WORKER_IDLE_EXIT: Duration = Duration::from_secs(60);

#[derive(Debug, Deserialize)]
pub(crate) struct HostRpcCommand {
    pub(crate) request_id: String,
    pub(crate) action: String,
    #[serde(default)]
    pub(crate) params: Value,
    #[serde(skip)]
    workspace: Option<PathBuf>,
}

pub(crate) struct HostRpcTaskResult {
    pub(crate) epoch: u64,
    pub(crate) frame: Value,
}

struct HostRpcWorkItem {
    epoch: u64,
    cmd: HostRpcCommand,
}

pub(crate) struct HostRpcWorkerPool {
    worker: LazySingleWorker<HostRpcWorkItem>,
    result_tx: mpsc::Sender<HostRpcTaskResult>,
}

impl HostRpcWorkerPool {
    pub(crate) fn start(result_tx: mpsc::Sender<HostRpcTaskResult>) -> Self {
        Self {
            worker: LazySingleWorker::new(
                "runner-host-rpc-0",
                HOST_RPC_WORKER_QUEUE_CAP,
                WORKER_IDLE_EXIT,
                2 * 1024 * 1024,
            ),
            result_tx,
        }
    }

    pub(crate) fn submit(&self, epoch: u64, cmd: HostRpcCommand) -> Result<(), HostRpcCommand> {
        let res_tx = self.result_tx.clone();
        self.worker
            .submit(HostRpcWorkItem { epoch, cmd }, move || {
                move |item: HostRpcWorkItem| {
                    let frame = execute_host_rpc_command(&item.cmd);
                    if res_tx
                        .send(HostRpcTaskResult {
                            epoch: item.epoch,
                            frame,
                        })
                        .is_err()
                    {
                        return false;
                    }
                    crate::remote_host::wake::notify();
                    true
                }
            })
            .map_err(|item| item.cmd)
    }
}

fn local_page(raw: &str) -> Option<url::Url> {
    if raw.len() > 8192 || raw.chars().any(char::is_control) {
        return None;
    }
    let page = url::Url::parse(raw).ok()?;
    if !matches!(page.scheme(), "http" | "https")
        || !page.username().is_empty()
        || page.password().is_some()
    {
        return None;
    }
    match page.host()? {
        url::Host::Domain("localhost") => Some(page),
        url::Host::Ipv4(ip) if ip.is_loopback() => Some(page),
        url::Host::Ipv6(ip) if ip.is_loopback() => Some(page),
        _ => None,
    }
}

fn host_rpc_ok(request_id: &str, data: Value) -> Value {
    json!({
        "type": "host_rpc_result",
        "request_id": request_id,
        "ok": true,
        "data": data,
    })
}

fn host_rpc_err(request_id: &str, error: &str) -> Value {
    json!({
        "type": "host_rpc_result",
        "request_id": request_id,
        "ok": false,
        "error": error,
    })
}

pub(crate) fn execute_host_rpc_command(cmd: &HostRpcCommand) -> Value {
    let req_id = cmd.request_id.as_str();
    match cmd.action.as_str() {
        "workspace_files" => {
            match workspace_files::execute(cmd.workspace.as_deref(), &cmd.params) {
                Ok(data) => host_rpc_ok(req_id, data),
                Err(code) => host_rpc_err(req_id, code),
            }
        }
        "system_status" => match collect_system_status() {
            Ok(system) => host_rpc_ok(req_id, json!({ "system": system })),
            Err(err) => host_rpc_err(req_id, &err),
        },
        "desktop_screen_info" => desktop_dispatch(req_id, "screen_info", &cmd.params),
        "desktop_list_windows" => desktop_dispatch(req_id, "list_windows", &cmd.params),
        "desktop_capture" => desktop_dispatch(req_id, "capture", &cmd.params),
        "desktop_focus_window" => desktop_dispatch(req_id, "focus_window", &cmd.params),
        "desktop_input" => desktop_dispatch(req_id, "input", &cmd.params),
        "desktop_stream_open" => match super::desktop_stream::open(&cmd.params) {
            Ok(data) => host_rpc_ok(req_id, data),
            Err(code) => host_rpc_err(req_id, &code),
        },
        "desktop_open_local_page" => match cmd.params["url"].as_str().and_then(local_page) {
            Some(page) => {
                desktop_dispatch(req_id, "open_local_page", &json!({"url": page.as_str()}))
            }
            None => host_rpc_err(req_id, "invalid_local_page"),
        },
        "desktop_clipboard_get" => desktop_dispatch(req_id, "clipboard_get", &cmd.params),
        "desktop_clipboard_set" => desktop_dispatch(req_id, "clipboard_set", &cmd.params),
        _ => host_rpc_err(req_id, "unsupported_host_rpc_action"),
    }
}

pub(crate) fn handle_host_rpc_command_frame<T: NativeTransport>(
    epoch: u64,
    frame: &Value,
    durable: &DurableHost<T>,
    queue_control: &mut impl FnMut(NetworkSend),
    host_rpc_pool: Option<&HostRpcWorkerPool>,
) {
    let mut cmd: HostRpcCommand = match serde_json::from_value(frame.clone()) {
        Ok(parsed) => parsed,
        Err(_) => {
            if let Some(req_id) = frame.get("request_id").and_then(Value::as_str) {
                queue_control(NetworkSend::Control(
                    epoch,
                    host_rpc_err(req_id, "invalid_host_rpc_command"),
                ));
            }
            return;
        }
    };
    if cmd.action == "workspace_files" {
        cmd.workspace = cmd.params["hub_session_id"]
            .as_str()
            .and_then(|hub| durable.host.session_binding(hub))
            .map(|binding| binding.workspace_path);
    }
    if let Some(pool) = host_rpc_pool {
        if let Err(rejected) = pool.submit(epoch, cmd) {
            queue_control(NetworkSend::Control(
                epoch,
                host_rpc_err(&rejected.request_id, "runner_backpressure"),
            ));
        }
        return;
    }
    let payload = execute_host_rpc_command(&cmd);
    queue_control(NetworkSend::Control(epoch, payload));
}

#[cfg(windows)]
fn desktop_dispatch(req_id: &str, action: &str, params: &Value) -> Value {
    match super::host_desktop_win::dispatch_desktop_action(action, params) {
        Ok(data) => host_rpc_ok(req_id, data),
        Err(err) => host_rpc_err(req_id, &err),
    }
}

#[cfg(not(windows))]
fn desktop_dispatch(req_id: &str, _action: &str, _params: &Value) -> Value {
    host_rpc_err(req_id, "unsupported_platform")
}

#[cfg(windows)]
fn collect_system_status() -> Result<Value, String> {
    Ok(super::host_desktop_win::collect_windows_system_status())
}

#[cfg(not(windows))]
fn collect_system_status() -> Result<Value, String> {
    let hostname = std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "Workstation".to_string());
    let logical_cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    let cpu_model = std::fs::read_to_string("/proc/cpuinfo")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("model name"))
                .and_then(|l| l.split(':').nth(1))
                .map(|v| v.trim().to_string())
        })
        .unwrap_or_else(|| format!("{} CPU", std::env::consts::OS));

    let read_proc_cpu = || -> Option<(u64, u64)> {
        let raw = std::fs::read_to_string("/proc/stat").ok()?;
        let line = raw.lines().find(|l| l.starts_with("cpu "))?;
        let nums: Vec<u64> = line
            .split_whitespace()
            .skip(1)
            .filter_map(|t| t.parse::<u64>().ok())
            .collect();
        if nums.len() < 4 {
            return None;
        }
        let idle = nums[3].saturating_add(nums.get(4).copied().unwrap_or(0));
        let total: u64 = nums.iter().copied().sum();
        Some((idle, total))
    };

    let cpu_usage_pct = match read_proc_cpu() {
        Some((idle1, tot1)) => {
            std::thread::sleep(Duration::from_millis(120));
            match read_proc_cpu() {
                Some((idle2, tot2)) => {
                    let dt = tot2.saturating_sub(tot1);
                    let di = idle2.saturating_sub(idle1);
                    if dt > 0 {
                        (((dt.saturating_sub(di)) as f64 / dt as f64) * 1000.0).round() / 10.0
                    } else {
                        0.0
                    }
                }
                None => 0.0,
            }
        }
        None => 0.0,
    };

    let (mut mem_total, mut mem_avail) = (0u64, 0u64);
    if let Ok(raw) = std::fs::read_to_string("/proc/meminfo") {
        for line in raw.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                if let Some(kb) = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse::<u64>().ok())
                {
                    mem_total = kb.saturating_mul(1024);
                }
            } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                if let Some(kb) = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse::<u64>().ok())
                {
                    mem_avail = kb.saturating_mul(1024);
                }
            }
        }
    }
    let mem_used = mem_total.saturating_sub(mem_avail);
    let mem_pct = if mem_total > 0 {
        ((mem_used as f64 / mem_total as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let (disk_total, disk_free) = {
        #[cfg(unix)]
        unsafe {
            let mut st: libc::statvfs = std::mem::zeroed();
            let path = std::ffi::CString::new("/").unwrap();
            if libc::statvfs(path.as_ptr(), &mut st) == 0 {
                let bsize = st.f_frsize as u64;
                (
                    (st.f_blocks as u64).saturating_mul(bsize),
                    (st.f_bavail as u64).saturating_mul(bsize),
                )
            } else {
                (0, 0)
            }
        }
        #[cfg(not(unix))]
        {
            (0u64, 0u64)
        }
    };
    let disk_used = disk_total.saturating_sub(disk_free);
    let disk_pct = if disk_total > 0 {
        ((disk_used as f64 / disk_total as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    Ok(json!({
        "ok": true,
        "source": "agenthub-runner",
        "hostname": hostname,
        "osName": std::env::consts::OS,
        "osVersion": "",
        "arch": std::env::consts::ARCH,
        "activityState": "unknown",
        "idleSeconds": Value::Null,
        "power": { "source": "unknown", "batteryPct": Value::Null, "charging": Value::Null },
        "cpu": { "model": cpu_model, "logicalCores": logical_cores, "usagePct": cpu_usage_pct },
        "memory": { "totalBytes": mem_total, "availableBytes": mem_avail, "usedBytes": mem_used, "usedPct": mem_pct },
        "disk": { "mount": "/", "totalBytes": disk_total, "freeBytes": disk_free, "usedBytes": disk_used, "usedPct": disk_pct },
        "version": { "component": "agenthub-runner", "currentVersion": env!("CARGO_PKG_VERSION") },
        "sampledAt": chrono::Utc::now().to_rfc3339(),
    }))
}

#[cfg(test)]
mod tests {
    use super::local_page;

    #[test]
    fn local_page_is_only_for_loopback_http() {
        for page in [
            "http://localhost:8000/demo?x=1#ok",
            "http://127.0.0.2",
            "https://[::1]/",
        ] {
            assert!(local_page(page).is_some());
        }
        for page in [
            "file:///demo",
            "javascript:alert(1)",
            "http://localhost.example.org/",
            "https://localhost@example.org/",
            "http://name@localhost/",
            "http://localhost/\n",
            "http://192.168.1.1/",
        ] {
            assert!(local_page(page).is_none());
        }
    }
}
