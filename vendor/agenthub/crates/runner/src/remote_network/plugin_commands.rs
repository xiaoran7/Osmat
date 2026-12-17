use super::*;
use crate::plugins::RemotePluginCommand;

const PLUGIN_WORKER_QUEUE_CAP: usize = 8;

pub(crate) struct PluginCommandTaskResult {
    pub(crate) epoch: u64,
    pub(crate) frame: Value,
}

struct PluginWorkItem {
    epoch: u64,
    cmd: Box<RemotePluginCommand>,
}

const PLUGIN_WORKER_IDLE_EXIT: Duration = Duration::from_secs(60);

type PluginWorkFn =
    Arc<Mutex<Box<dyn FnMut(u64, &RemotePluginCommand) -> PluginCommandTaskResult + Send>>>;

/// Single-threaded lazy bounded worker pool (capacity 8) for remote plugin
/// operations; spawns on first command and exits when idle.
pub(crate) struct PluginWorkerPool {
    worker: LazySingleWorker<PluginWorkItem>,
    result_tx: mpsc::Sender<PluginCommandTaskResult>,
    runner: PluginWorkFn,
}

impl PluginWorkerPool {
    pub(crate) fn start(result_tx: mpsc::Sender<PluginCommandTaskResult>) -> Self {
        Self::start_with_runner(result_tx, execute_plugin_work_item)
    }

    fn start_with_runner(
        result_tx: mpsc::Sender<PluginCommandTaskResult>,
        runner: impl FnMut(u64, &RemotePluginCommand) -> PluginCommandTaskResult + Send + 'static,
    ) -> Self {
        Self {
            worker: LazySingleWorker::new(
                "runner-plugin-0",
                PLUGIN_WORKER_QUEUE_CAP,
                PLUGIN_WORKER_IDLE_EXIT,
                1024 * 1024,
            ),
            result_tx,
            runner: Arc::new(Mutex::new(Box::new(runner))),
        }
    }

    pub(crate) fn submit(
        &self,
        epoch: u64,
        cmd: Box<RemotePluginCommand>,
    ) -> std::result::Result<(), Box<RemotePluginCommand>> {
        let result_tx = self.result_tx.clone();
        let runner = Arc::clone(&self.runner);
        self.worker
            .submit(PluginWorkItem { epoch, cmd }, move || {
                move |item: PluginWorkItem| {
                    let result = {
                        let mut f = runner.lock().unwrap_or_else(|e| e.into_inner());
                        f(item.epoch, &item.cmd)
                    };
                    if result_tx.send(result).is_err() {
                        return false;
                    }
                    crate::remote_host::wake::notify();
                    true
                }
            })
            .map_err(|item| item.cmd)
    }
}

pub(crate) fn build_plugin_state_frame(
    request_id: Option<&str>,
    registry_url: &str,
    plugins: &[crate::plugins::PluginView],
    ok: bool,
    error: Option<&str>,
) -> Value {
    json!({
        "type": "plugin_state",
        "request_id": request_id,
        "registry_url": registry_url,
        "plugins": plugins,
        "ok": ok,
        "error": error,
    })
}

fn execute_plugin_work_item(epoch: u64, cmd: &RemotePluginCommand) -> PluginCommandTaskResult {
    let outcome = crate::plugins::handle_remote_plugin_command(cmd);
    let payload = build_plugin_state_frame(
        cmd.request_id.as_deref(),
        &outcome.registry_url,
        &outcome.plugins,
        outcome.ok,
        outcome.error.as_deref(),
    );
    PluginCommandTaskResult {
        epoch,
        frame: payload,
    }
}

pub(crate) fn handle_plugin_command_frame(
    epoch: u64,
    frame: &Value,
    queue_control: &mut impl FnMut(NetworkSend),
    plugin_pool: Option<&PluginWorkerPool>,
) {
    let cmd = match serde_json::from_value::<RemotePluginCommand>(frame.clone()) {
        Ok(cmd) => cmd,
        Err(err) => {
            let req_id = frame.get("request_id").and_then(Value::as_str);
            let (plugins, reg_url) = crate::plugins::list_local_plugins_view_cached();
            let msg = format!("invalid_plugin_command:{err}");
            let payload = build_plugin_state_frame(req_id, &reg_url, &plugins, false, Some(&msg));
            queue_control(NetworkSend::Control(epoch, payload));
            return;
        }
    };

    if let Some(pool) = plugin_pool {
        let is_install_pid = (cmd.action == "install")
            .then(|| cmd.plugin_id.clone())
            .flatten();
        let req_id = cmd.request_id.clone();
        match pool.submit(epoch, Box::new(cmd)) {
            Ok(()) => {
                if let Some(pid) = is_install_pid {
                    let (views, reg_url) = crate::plugins::list_local_plugins_view_cached();
                    let downloading = crate::plugins::downloading_plugin_state_frame(
                        &views,
                        &pid,
                        req_id.as_deref(),
                        &reg_url,
                    );
                    queue_control(NetworkSend::Control(epoch, downloading));
                }
            }
            Err(rejected) => {
                let (plugins, reg_url) = crate::plugins::list_local_plugins_view_cached();
                let busy = build_plugin_state_frame(
                    rejected.request_id.as_deref(),
                    &reg_url,
                    &plugins,
                    false,
                    Some("plugin_busy"),
                );
                queue_control(NetworkSend::Control(epoch, busy));
            }
        }
        return;
    }

    // Synchronous fallback for isolated unit tests without a worker pool.
    let result = execute_plugin_work_item(epoch, &cmd);
    queue_control(NetworkSend::Control(epoch, result.frame));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_plugin_pool_returns_plugin_busy_when_queue_is_full() {
        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::sync_channel(1);
        let (res_tx, _res_rx) = mpsc::channel();
        let pool = PluginWorkerPool::start_with_runner(res_tx, move |epoch, cmd| {
            let _ = entered_tx.try_send(());
            let _ = release_rx.recv_timeout(Duration::from_secs(2));
            PluginCommandTaskResult {
                epoch,
                frame: json!({
                    "type": "plugin_state",
                    "request_id": cmd.request_id,
                    "ok": true,
                }),
            }
        });

        let first = json!({"type": "plugin_command", "action": "list", "request_id": "req-0"});
        let mut out = Vec::new();
        handle_plugin_command_frame(1, &first, &mut |msg| out.push(msg), Some(&pool));
        entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();

        for idx in 1..=PLUGIN_WORKER_QUEUE_CAP {
            let f = json!({"type": "plugin_command", "action": "list", "request_id": format!("req-{idx}")});
            handle_plugin_command_frame(1, &f, &mut |msg| out.push(msg), Some(&pool));
        }
        assert!(out.is_empty());

        let overflow =
            json!({"type": "plugin_command", "action": "list", "request_id": "req-overflow"});
        handle_plugin_command_frame(1, &overflow, &mut |msg| out.push(msg), Some(&pool));
        assert_eq!(out.len(), 1);
        match &out[0] {
            NetworkSend::Control(_, payload) => {
                assert_eq!(payload["ok"], false);
                assert_eq!(payload["error"], "plugin_busy");
                assert_eq!(payload["request_id"], "req-overflow");
            }
            _ => panic!("expected Control frame"),
        }

        let _ = release_tx.send(());
    }
}
