use crate::{
    conversation,
    daemon_ipc::{self, DaemonRequestHandler},
    daemon_protocol::{DaemonRequest, DaemonResponse},
    device::DeviceIdentity,
    domain::AgentType,
    remote_network::{
        LocalHostClient, RemoteControl, create_local_host_channel,
        run_with_local_control_and_endpoints,
    },
};
use anyhow::{Context, Result};
use std::{
    path::PathBuf,
    sync::{Arc, atomic::Ordering, mpsc},
    thread,
    time::Duration,
};

pub struct DaemonConfig {
    pub codex_binary: PathBuf,
    pub workspaces: Vec<PathBuf>,
    pub database: PathBuf,
    pub identity: DeviceIdentity,
    pub server: Option<String>,
    pub preferred_servers: Vec<String>,
    pub fallback_servers: Vec<String>,
    pub ipc_endpoint: Option<String>,
    pub enable_web: bool,
    pub web_port: Option<u16>,
    pub open_browser: bool,
    pub enable_tray: bool,
    /// Human-readable name for this computer, shown in the console.
    pub device_name: crate::device_name::DeviceNameSource,
    /// The identity file this Runner was started with.
    pub identity_path: PathBuf,
}

#[derive(Clone)]
struct LocalHandler {
    client: LocalHostClient,
    codex_binary: PathBuf,
    identity: DeviceIdentity,
    control: Arc<RemoteControl>,
    identity_path: Option<PathBuf>,
}

impl DaemonRequestHandler for LocalHandler {
    fn handle(&self, request: DaemonRequest) -> DaemonResponse {
        match request {
            // Conversation previews read local provider transcripts directly and
            // do not need the host channel, so they stay available while starting.
            DaemonRequest::GetSessionConversation {
                agent_type,
                session_id,
            } => session_conversation_response(agent_type, &session_id),
            _ if !self.control.ready.load(Ordering::Acquire) => DaemonResponse::Error {
                code: "daemon_starting".into(),
            },
            DaemonRequest::GetSnapshot => self
                .client
                .snapshot()
                .map(DaemonResponse::Snapshot)
                .unwrap_or_else(error_response),
            DaemonRequest::GetEvents {
                after_cursor,
                limit,
            } => self
                .client
                .events_after(after_cursor, limit)
                .map(DaemonResponse::Events)
                .unwrap_or_else(error_response),
            DaemonRequest::Subscribe { .. } => DaemonResponse::Error {
                code: "invalid_subscription_dispatch".into(),
            },
            DaemonRequest::Execute { command } => self
                .client
                .execute(command)
                .map(DaemonResponse::Receipt)
                .unwrap_or_else(error_response),
            DaemonRequest::AuthorizeWorkspace { workspace } => self
                .client
                .authorize_workspace(workspace)
                .map(DaemonResponse::Workspace)
                .unwrap_or_else(error_response),
            DaemonRequest::SetRemoteEnabled { server_url } => {
                let identity = self
                    .identity_path
                    .as_ref()
                    .and_then(|p| crate::device::DeviceIdentity::load(p).ok())
                    .unwrap_or_else(|| self.identity.clone());
                self.client
                    .set_remote_enabled(server_url, identity)
                    .map(|enabled| DaemonResponse::RemoteState {
                        enabled,
                        connected: self.control.connected.load(Ordering::Acquire),
                    })
                    .unwrap_or_else(error_response)
            }
            DaemonRequest::GetStatus => self
                .control
                .status()
                .map(
                    |(host_generation, workspaces, remote_enabled, remote_connected)| {
                        DaemonResponse::Status {
                            host_generation,
                            workspaces,
                            remote_enabled,
                            remote_connected,
                        }
                    },
                )
                .unwrap_or_else(error_response),
            DaemonRequest::GetCodexControl { hub_session_id } => self
                .client
                .codex_control(hub_session_id)
                .map(DaemonResponse::CodexControl)
                .unwrap_or_else(error_response),
            DaemonRequest::GetModels => self
                .client
                .query_models()
                .map(DaemonResponse::Models)
                .unwrap_or_else(error_response),
            DaemonRequest::Discover => self
                .client
                .discover()
                .map(|mut discovery| {
                    let (plugins, _) = crate::plugins::list_local_plugins_view_cached();
                    let agents = crate::remote_network::agent_probe::probe_available_agents(
                        Some(&self.codex_binary),
                        &plugins,
                    );
                    discovery["available_agents"] = serde_json::Value::Array(agents);
                    discovery["codex_turn_steer"] = serde_json::Value::Bool(true);
                    DaemonResponse::Discovery(discovery)
                })
                .unwrap_or_else(error_response),
        }
    }
}

pub fn run(config: DaemonConfig) -> Result<()> {
    let endpoint = config
        .ipc_endpoint
        .unwrap_or_else(|| daemon_ipc::default_endpoint(config.identity.device_id()));
    let control = Arc::new(RemoteControl::default());
    let ipc_stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let signal = control.clone();
    let ipc_signal = ipc_stopped.clone();
    ctrlc::set_handler(move || {
        signal.stopped.store(true, Ordering::Release);
        ipc_signal.store(true, Ordering::Release);
    })?;

    let (client, channel) = create_local_host_channel();
    // Warm up local transcript scanning immediately in the background so
    // sessions across Claude, Codex, Grok, etc. are ready concurrently.
    crate::remote_host::warm_up_local_store_scan();
    // One tick drives every scan from here on. The console is notified when a
    // pass finds a change, so nothing has to poll the daemon to make it look.
    // It shares the IPC stop flag: both are cleared together when the
    // remote loop returns.
    let stop_control = control.clone();
    crate::live::start_with_on_stop(
        ipc_stopped.clone(),
        crate::remote_host::wake_scan,
        move || {
            stop_control.stopped.store(true, Ordering::Release);
        },
    );
    let ipc_control = ipc_stopped.clone();
    let ipc_handler: Arc<dyn DaemonRequestHandler> = Arc::new(LocalHandler {
        client,
        codex_binary: config.codex_binary.clone(),
        identity: config.identity.clone(),
        control: control.clone(),
        identity_path: Some(config.identity_path.clone()),
    });
    let ipc_endpoint = endpoint.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let ipc_handler_thread = ipc_handler.clone();
    let ipc_thread = thread::Builder::new()
        .name("agenthubd-ipc".into())
        .stack_size(256 * 1024)
        .spawn(move || {
            daemon_ipc::serve_with_ready(&ipc_endpoint, ipc_handler_thread, ipc_control, ready_tx)
        })
        .context("ipc_thread_start_failed")?;
    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => {}
        Ok(Err(code)) => {
            ipc_stopped.store(true, Ordering::Release);
            let _ = ipc_thread.join();
            return Err(anyhow::anyhow!(code));
        }
        Err(_) => {
            ipc_stopped.store(true, Ordering::Release);
            return Err(anyhow::anyhow!("ipc_start_timeout"));
        }
    }

    if config.enable_web {
        let web_cfg = crate::web_server::WebServerConfig {
            port: config.web_port.unwrap_or(4200),
            open_browser: config.open_browser,
            enable_tray: config.enable_tray,
            identity_path: config.identity_path.clone(),
            auth_token: None,
        };
        if let Err(err) =
            crate::web_server::serve(web_cfg, ipc_handler.clone(), ipc_stopped.clone())
        {
            control.stopped.store(true, Ordering::Release);
            ipc_stopped.store(true, Ordering::Release);
            #[cfg(windows)]
            let _ = daemon_ipc::request(
                &endpoint,
                &crate::daemon_protocol::DaemonRequestEnvelope {
                    protocol_version: crate::daemon_protocol::DAEMON_PROTOCOL_VERSION,
                    request_id: "daemon-shutdown".into(),
                    request: DaemonRequest::GetSnapshot,
                },
            );
            let _ = ipc_thread.join();
            return Err(err);
        }
    }

    let result = run_with_local_control_and_endpoints(
        config.codex_binary,
        config.workspaces,
        config.database,
        config.identity,
        config.server,
        config.preferred_servers,
        config.fallback_servers,
        control.clone(),
        Some(channel),
        &config.device_name,
    );
    control.stopped.store(true, Ordering::Release);
    ipc_stopped.store(true, Ordering::Release);
    crate::tray::cleanup_desktop_window();
    #[cfg(windows)]
    let _ = daemon_ipc::request(
        &endpoint,
        &crate::daemon_protocol::DaemonRequestEnvelope {
            protocol_version: crate::daemon_protocol::DAEMON_PROTOCOL_VERSION,
            request_id: "daemon-shutdown".into(),
            request: DaemonRequest::GetSnapshot,
        },
    );
    ipc_thread
        .join()
        .map_err(|_| anyhow::anyhow!("ipc_thread_panicked"))??;
    result
}

fn error_response(code: String) -> DaemonResponse {
    DaemonResponse::Error { code }
}

fn session_conversation_response(agent_type: AgentType, session_id: &str) -> DaemonResponse {
    if conversation::validate_session_id(session_id).is_err() {
        return error_response("invalid_session_id".into());
    }
    let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
    else {
        return DaemonResponse::SessionConversation(Vec::new());
    };
    DaemonResponse::SessionConversation(conversation::load_session_conversation(
        &home, agent_type, session_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_does_not_wait_for_local_command_dispatch() {
        let (client, _channel) = create_local_host_channel();
        let control = Arc::new(RemoteControl::default());
        control.publish_status("test", &[], false);
        control.ready.store(true, Ordering::Release);
        let handler = LocalHandler {
            client,
            control,
            codex_binary: PathBuf::default(),
            identity: DeviceIdentity::generate(),
            identity_path: None,
        };
        assert!(matches!(handler.handle(DaemonRequest::GetStatus),
            DaemonResponse::Status { host_generation, .. } if host_generation == "test"));
    }

    #[test]
    fn pre_ready_status_reports_starting_without_touching_the_host_queue() {
        let (client, _channel) = create_local_host_channel();
        let handler = LocalHandler {
            client,
            codex_binary: PathBuf::default(),
            identity: DeviceIdentity::generate(),
            control: Arc::new(RemoteControl::default()),
            identity_path: None,
        };

        assert!(matches!(
            handler.handle(DaemonRequest::GetStatus),
            DaemonResponse::Error { code } if code == "daemon_starting"
        ));
    }
}
