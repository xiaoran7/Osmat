use std::{
    collections::VecDeque,
    io::{BufReader, BufWriter, Read, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError},
    thread::JoinHandle,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use super::{
    BoundedLine, ChildJob, CollectorError, DEFAULT_COLLECTOR_TIMEOUT, MAX_PROTOCOL_LINE_BYTES,
    ProtocolRead,
    codex_shared::{
        ManagedHubGuard, SharedCodexTarget, WsFrameWriter, build_unix_proxy_command,
        connect_loopback_ws_channel, connect_or_spawn_managed_hub, resolve_shared_target,
        spawn_stdio_reader,
    },
    configure_process_group, read_bounded_line, resolve_codex_app_server_binary,
    sanitize_protocol_message,
};

enum CodexTransport {
    StdioChild {
        child: Child,
        stdin: BufWriter<ChildStdin>,
        reader: Option<JoinHandle<()>>,
        job: Option<ChildJob>,
    },
    LoopbackWs {
        writer: WsFrameWriter,
        managed_hub: Option<ManagedHubGuard>,
    },
}

pub struct CodexAppServer {
    program: String,
    transport: CodexTransport,
    receiver: Receiver<ProtocolRead>,
    pending_messages: VecDeque<Value>,
    next_request_id: u64,
    response_timeout: Duration,
    shared: bool,
    #[cfg(windows)]
    pub(crate) local_control: bool,
}

impl CodexAppServer {
    pub fn start(binary: impl AsRef<Path>) -> Result<Self, CollectorError> {
        Self::start_with_timeout(binary, DEFAULT_COLLECTOR_TIMEOUT)
    }

    pub fn start_with_timeout(
        binary: impl AsRef<Path>,
        response_timeout: Duration,
    ) -> Result<Self, CollectorError> {
        Self::start_mode(binary, response_timeout, false, false)
    }

    /// A long-lived control connection must receive content and tool events.
    /// Metadata collectors retain their original opt-out list.
    pub fn start_interactive(
        binary: impl AsRef<Path>,
        response_timeout: Duration,
    ) -> Result<Self, CollectorError> {
        Self::start_mode(binary, response_timeout, true, true)
    }

    /// Read-only catalog connection with the same model routing as the live host.
    pub(crate) fn start_catalog(
        binary: impl AsRef<Path>,
        response_timeout: Duration,
    ) -> Result<Self, CollectorError> {
        Self::start_mode(binary, response_timeout, false, true)
    }

    /// Connects directly to an already-listening loopback `codex app-server` WebSocket URL.
    pub fn connect_shared_ws(
        ws_url: &str,
        interactive: bool,
        response_timeout: Duration,
    ) -> Result<Self, CollectorError> {
        let program = format!("codex-ws({ws_url})");
        let (sender, receiver) = mpsc::channel();
        let writer = connect_loopback_ws_channel(ws_url, &program, sender)?;
        let mut server = Self {
            program,
            transport: CodexTransport::LoopbackWs {
                writer,
                managed_hub: None,
            },
            receiver,
            pending_messages: VecDeque::new(),
            next_request_id: 1,
            response_timeout,
            shared: true,
            #[cfg(windows)]
            local_control: false,
        };
        server.initialize(interactive)?;
        Ok(server)
    }

    /// True when attached to a multi-client shared `codex app-server` endpoint
    /// rather than an exclusive per-Runner `stdio://` child process.
    pub fn is_shared(&self) -> bool {
        self.shared
    }

    fn start_mode(
        binary: impl AsRef<Path>,
        response_timeout: Duration,
        interactive: bool,
        use_gateway: bool,
    ) -> Result<Self, CollectorError> {
        let configured_binary = binary.as_ref();
        let binary = resolve_codex_app_server_binary(configured_binary);
        let program = binary.display().to_string();
        let gateway = if use_gateway {
            crate::claude_gateway::discover_codex_gateway()
        } else {
            None
        };

        if let Some(target) = resolve_shared_target(interactive, use_gateway) {
            match target {
                SharedCodexTarget::WebSocket(ws_url) => {
                    return Self::connect_shared_ws(&ws_url, interactive, response_timeout);
                }
                SharedCodexTarget::UnixSocket(sock_path) => {
                    let command = build_unix_proxy_command(&binary, &sock_path, gateway.as_ref());
                    return Self::spawn_command(
                        command,
                        program,
                        response_timeout,
                        interactive,
                        true,
                    );
                }
                SharedCodexTarget::ManagedHub => {
                    let (sender, receiver) = mpsc::channel();
                    if let Some((writer, managed_hub)) = connect_or_spawn_managed_hub(
                        &binary,
                        &program,
                        gateway.as_ref(),
                        interactive,
                        sender,
                    )? {
                        let mut server = Self {
                            program,
                            transport: CodexTransport::LoopbackWs {
                                writer,
                                managed_hub,
                            },
                            receiver,
                            pending_messages: VecDeque::new(),
                            next_request_id: 1,
                            response_timeout,
                            shared: true,
                            #[cfg(windows)]
                            local_control: false,
                        };
                        server.initialize(interactive)?;
                        return Ok(server);
                    }
                }
            }
        }

        let command = build_codex_app_server_command(&binary, gateway.as_ref());
        Self::spawn_command(command, program, response_timeout, interactive, false)
    }

    fn spawn_command(
        mut command: Command,
        program: String,
        response_timeout: Duration,
        interactive: bool,
        shared: bool,
    ) -> Result<Self, CollectorError> {
        let mut child = command.spawn().map_err(|source| CollectorError::Start {
            program: program.clone(),
            source,
        })?;
        let job = ChildJob::attach(&child).map_err(|source| {
            let _ = child.kill();
            let _ = child.wait();
            CollectorError::Io {
                program: program.clone(),
                source,
            }
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| CollectorError::MissingStdio {
                program: program.clone(),
            })?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| CollectorError::MissingStdio {
                program: program.clone(),
            })?;
        let (receiver, reader) = spawn_stdio_reader(stdout);
        let mut server = Self {
            program,
            transport: CodexTransport::StdioChild {
                child,
                stdin: BufWriter::new(stdin),
                reader: Some(reader),
                job: Some(job),
            },
            receiver,
            pending_messages: VecDeque::new(),
            next_request_id: 1,
            response_timeout,
            shared,
            #[cfg(windows)]
            local_control: false,
        };
        server.initialize(interactive)?;
        Ok(server)
    }

    fn initialize(&mut self, interactive: bool) -> Result<(), CollectorError> {
        let _info = self.request(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "agent_platform",
                    "title": "AgentPulse Runner",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "experimentalApi": interactive,
                    "optOutNotificationMethods": if interactive { json!([]) } else { json!([
                        "thread/started",
                        "thread/name/updated",
                        "thread/tokenUsage/updated",
                        "turn/diff/updated",
                        "turn/plan/updated",
                        "item/started",
                        "item/completed",
                        "item/agentMessage/delta",
                        "item/plan/delta",
                        "item/reasoning/textDelta",
                        "item/reasoning/summaryTextDelta",
                        "item/reasoning/summaryPartAdded",
                        "item/commandExecution/outputDelta",
                        "item/fileChange/outputDelta",
                        "warning",
                        "configWarning",
                        "error"
                    ]) }
                }
            }),
        )?;
        #[cfg(windows)]
        {
            self.local_control =
                !self.shared || crate::remote_host::osmat_control::same_windows_home(&_info);
        }
        self.send(&json!({"method": "initialized", "params": {}}))?;
        Ok(())
    }

    pub fn list_threads(&mut self, limit: u32) -> Result<Value, CollectorError> {
        self.request(
            "thread/list",
            json!({
                "cursor": null,
                "limit": limit,
                "sortKey": "recency_at",
                "sortDirection": "desc",
                "archived": false,
                "useStateDbOnly": false,
                "sourceKinds": [
                    "cli",
                    "vscode",
                    "exec",
                    "appServer",
                    "subAgent",
                    "subAgentReview",
                    "subAgentCompact",
                    "subAgentThreadSpawn",
                    "subAgentOther",
                    "unknown"
                ]
            }),
        )
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, CollectorError> {
        self.request_with_timeout(method, params, self.response_timeout)
    }

    pub(crate) fn request_with_timeout(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CollectorError> {
        let request_id = self.next_request_id;
        self.next_request_id += 1;
        self.send(&json!({
            "method": method,
            "id": request_id,
            "params": params
        }))?;

        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(CollectorError::Timeout {
                    program: self.program.clone(),
                    timeout_ms: timeout.as_millis(),
                });
            }
            let message = self.read_message(request_id, remaining)?;
            if message.get("method").is_some()
                || message.get("id").and_then(Value::as_u64) != Some(request_id)
            {
                self.pending_messages.push_back(message);
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(CollectorError::Protocol {
                    program: self.program.clone(),
                    code: error
                        .get("code")
                        .map(Value::to_string)
                        .unwrap_or_else(|| "unknown".into()),
                    message: sanitize_protocol_message(
                        error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("error"),
                    ),
                });
            }
            return Ok(message.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    /// Wait for a server notification while preserving unrelated messages for
    /// the normal collector loop. Auth login uses this to keep the app-server
    /// alive until the browser/device-code flow reports completion.
    pub fn wait_for_notification(
        &mut self,
        method: &str,
        timeout: Duration,
    ) -> Result<Option<Value>, CollectorError> {
        if let Some(pos) = self
            .pending_messages
            .iter()
            .position(|m| m.get("method").and_then(Value::as_str) == Some(method))
        {
            let message = self
                .pending_messages
                .remove(pos)
                .expect("notification index in bounds");
            return Ok(message.get("params").cloned());
        }
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(CollectorError::Timeout {
                    program: self.program.clone(),
                    timeout_ms: timeout.as_millis(),
                });
            }
            let message = self.read_message(0, remaining)?;
            if message.get("method").and_then(Value::as_str) == Some(method) {
                return Ok(message.get("params").cloned());
            }
            self.pending_messages.push_back(message);
        }
    }

    fn send(&mut self, message: &Value) -> Result<(), CollectorError> {
        match &mut self.transport {
            CodexTransport::StdioChild { stdin, .. } => {
                serde_json::to_writer(&mut *stdin, message).map_err(|source| {
                    CollectorError::InvalidJson {
                        program: self.program.clone(),
                        source,
                    }
                })?;
                stdin
                    .write_all(b"\n")
                    .and_then(|_| stdin.flush())
                    .map_err(|source| CollectorError::Io {
                        program: self.program.clone(),
                        source,
                    })
            }
            CodexTransport::LoopbackWs { writer, .. } => writer.send_json(message, &self.program),
        }
    }

    /// Answer a server request in its own ID namespace; never allocate a new ID.
    pub fn respond(&mut self, request_id: Value, result: Value) -> Result<(), CollectorError> {
        self.send(&json!({"id": request_id, "result": result}))
    }

    pub fn drain_messages(&mut self) -> Result<Vec<Value>, CollectorError> {
        let mut messages = Vec::new();
        self.drain_messages_into(&mut messages)?;
        Ok(messages)
    }

    pub(crate) fn drain_messages_into(
        &mut self,
        messages: &mut Vec<Value>,
    ) -> Result<(), CollectorError> {
        messages.extend(self.pending_messages.drain(..));
        loop {
            match self.receiver.try_recv() {
                Ok(ProtocolRead::Message(message)) => messages.push(message),
                Ok(ProtocolRead::InvalidJson(source)) => {
                    return Err(CollectorError::InvalidJson {
                        program: self.program.clone(),
                        source,
                    });
                }
                Ok(ProtocolRead::LineTooLarge) => {
                    return Err(CollectorError::ProtocolLineTooLarge {
                        program: self.program.clone(),
                        limit: MAX_PROTOCOL_LINE_BYTES,
                    });
                }
                Ok(ProtocolRead::Io(source)) => {
                    return Err(CollectorError::Io {
                        program: self.program.clone(),
                        source,
                    });
                }
                Ok(ProtocolRead::Eof) => {
                    return Err(CollectorError::UnexpectedEof {
                        program: self.program.clone(),
                        request_id: self.next_request_id,
                    });
                }
                Err(TryRecvError::Empty) => return Ok(()),
                Err(TryRecvError::Disconnected) => {
                    return Err(CollectorError::ReaderStopped {
                        program: self.program.clone(),
                    });
                }
            }
        }
    }

    fn read_message(
        &mut self,
        request_id: u64,
        timeout: Duration,
    ) -> Result<Value, CollectorError> {
        match self.receiver.recv_timeout(timeout) {
            Ok(ProtocolRead::Message(message)) => Ok(message),
            Ok(ProtocolRead::InvalidJson(source)) => Err(CollectorError::InvalidJson {
                program: self.program.clone(),
                source,
            }),
            Ok(ProtocolRead::LineTooLarge) => Err(CollectorError::ProtocolLineTooLarge {
                program: self.program.clone(),
                limit: MAX_PROTOCOL_LINE_BYTES,
            }),
            Ok(ProtocolRead::Io(source)) => Err(CollectorError::Io {
                program: self.program.clone(),
                source,
            }),
            Ok(ProtocolRead::Eof) => Err(CollectorError::UnexpectedEof {
                program: self.program.clone(),
                request_id,
            }),
            Err(RecvTimeoutError::Timeout) => Err(CollectorError::Timeout {
                program: self.program.clone(),
                timeout_ms: timeout.as_millis(),
            }),
            Err(RecvTimeoutError::Disconnected) => Err(CollectorError::ReaderStopped {
                program: self.program.clone(),
            }),
        }
    }
}

fn build_codex_app_server_command(
    binary: &Path,
    gateway: Option<&crate::claude_gateway::CodexGatewayProfile>,
) -> Command {
    let mut command = super::command_for_binary(binary);
    command
        .args(["app-server", "--listen", "stdio://"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_process_group(&mut command);
    if let Some(profile) = gateway {
        let mut ignored_model = None;
        profile.inject_into_command(&mut command, &mut ignored_model);
    }
    command
}

impl Drop for CodexAppServer {
    fn drop(&mut self) {
        match &mut self.transport {
            CodexTransport::StdioChild {
                child, reader, job, ..
            } => {
                let _ = child.kill();
                let _ = child.wait();
                job.take();
                if let Some(reader) = reader.take() {
                    let _ = reader.join();
                }
            }
            CodexTransport::LoopbackWs {
                writer,
                managed_hub,
            } => {
                writer.shutdown();
                managed_hub.take();
            }
        }
    }
}

pub(crate) fn read_protocol(stdout: impl Read, sender: mpsc::Sender<ProtocolRead>) {
    let mut reader = BufReader::new(stdout);
    loop {
        match read_bounded_line(&mut reader) {
            BoundedLine::Eof => {
                let _ = sender.send(ProtocolRead::Eof);
                return;
            }
            BoundedLine::TooLarge => {
                let _ = sender.send(ProtocolRead::LineTooLarge);
                return;
            }
            BoundedLine::Line(line) => match serde_json::from_str(&line) {
                Ok(message) => {
                    if sender.send(ProtocolRead::Message(message)).is_err() {
                        return;
                    }
                    crate::remote_host::wake::notify();
                }
                Err(error) => {
                    let _ = sender.send(ProtocolRead::InvalidJson(error));
                    return;
                }
            },
            BoundedLine::Io(error) => {
                let _ = sender.send(ProtocolRead::Io(error));
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collectors::codex_shared::validate_loopback_ws_url;
    use std::net::TcpListener;
    use std::thread;
    use tungstenite::{Message, accept};

    #[test]
    fn build_codex_app_server_command_injects_explicit_gateway() {
        let profile = crate::claude_gateway::CodexGatewayProfile::new(
            "http://127.0.0.1:8316/v1",
            "sk-codex-test",
            "cc-switch:codex",
            vec![],
        );

        let non_interactive = build_codex_app_server_command(Path::new("codex"), None);
        let non_envs: std::collections::HashMap<String, String> = non_interactive
            .get_envs()
            .filter_map(|(k, v)| {
                v.map(|val| {
                    (
                        k.to_string_lossy().into_owned(),
                        val.to_string_lossy().into_owned(),
                    )
                })
            })
            .collect();
        assert!(!non_envs.contains_key("OPENAI_BASE_URL"));
        assert!(!non_envs.contains_key("OPENAI_API_KEY"));

        let interactive = build_codex_app_server_command(Path::new("codex"), Some(&profile));
        let int_envs: std::collections::HashMap<String, String> = interactive
            .get_envs()
            .filter_map(|(k, v)| {
                v.map(|val| {
                    (
                        k.to_string_lossy().into_owned(),
                        val.to_string_lossy().into_owned(),
                    )
                })
            })
            .collect();
        assert_eq!(
            int_envs.get("OPENAI_BASE_URL").map(String::as_str),
            Some("http://127.0.0.1:8316/v1")
        );
        assert_eq!(
            int_envs.get("OPENAI_API_KEY").map(String::as_str),
            Some("sk-codex-test")
        );
    }

    #[test]
    fn validate_loopback_ws_url_enforces_strict_loopback_boundary() {
        assert!(validate_loopback_ws_url("ws://127.0.0.1:4512", "codex").is_ok());
        assert!(validate_loopback_ws_url("http://127.0.0.1:4512", "codex").is_ok());
        assert!(validate_loopback_ws_url("ws://[::1]:4512", "codex").is_ok());
        assert!(validate_loopback_ws_url("ws://192.168.1.20:4512", "codex").is_err());
        assert!(validate_loopback_ws_url("ws://0.0.0.0:4512", "codex").is_err());
        assert!(validate_loopback_ws_url("ws://example.com:4512", "codex").is_err());
        assert!(validate_loopback_ws_url("wss://127.0.0.1:4512", "codex").is_err());
        assert!(validate_loopback_ws_url("ws://user:pass@127.0.0.1:4512", "codex").is_err());
    }

    #[test]
    fn connect_shared_ws_shares_single_server_across_two_clients() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let server_thread = thread::spawn(move || {
            let mut handles = Vec::new();
            for _ in 0..2 {
                let (stream, _) = listener.accept().expect("accept client");
                handles.push(thread::spawn(move || {
                    let mut ws = accept(stream).expect("ws handshake");
                    while let Ok(msg) = ws.read() {
                        match msg {
                            Message::Text(text) => {
                                let req: Value = serde_json::from_str(text.as_str()).unwrap();
                                let Some(method) = req.get("method").and_then(Value::as_str) else {
                                    continue;
                                };
                                if method == "initialized" {
                                    continue;
                                }
                                let id = req.get("id").cloned().unwrap_or(json!(1));
                                let result = match method {
                                    "initialize" => json!({"serverInfo": {"name": "mock-codex"}}),
                                    "thread/resume" => json!({
                                        "thread": {"id": req["params"]["threadId"], "turns": []}
                                    }),
                                    "thread/unsubscribe" => json!({"status": "unsubscribed"}),
                                    _ => json!({"ok": true}),
                                };
                                ws.send(Message::Text(
                                    json!({"id": id, "result": result}).to_string().into(),
                                ))
                                .unwrap();
                                if method == "thread/resume" {
                                    ws.send(Message::Text(
                                        json!({
                                            "method": "item/agentMessage/delta",
                                            "params": {
                                                "threadId": req["params"]["threadId"],
                                                "delta": "shared-stream-ok"
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .unwrap();
                                }
                            }
                            Message::Close(_) => break,
                            _ => {}
                        }
                    }
                }));
            }
            for h in handles {
                let _ = h.join();
            }
        });

        let ws_url = format!("ws://127.0.0.1:{port}");
        let mut cli_client =
            CodexAppServer::connect_shared_ws(&ws_url, true, Duration::from_secs(3)).unwrap();
        let mut runner_client =
            CodexAppServer::connect_shared_ws(&ws_url, true, Duration::from_secs(3)).unwrap();
        assert!(cli_client.is_shared());
        assert!(runner_client.is_shared());

        let tid = "019f0000-1111-7222-8333-444444444444";
        let cli_res = cli_client
            .request("thread/resume", json!({"threadId": tid}))
            .unwrap();
        let run_res = runner_client
            .request("thread/resume", json!({"threadId": tid}))
            .unwrap();
        assert_eq!(cli_res["thread"]["id"], tid);
        assert_eq!(run_res["thread"]["id"], tid);

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_delta = false;
        while Instant::now() < deadline && !saw_delta {
            for ev in runner_client.drain_messages().unwrap() {
                if ev.get("method").and_then(Value::as_str) == Some("item/agentMessage/delta") {
                    saw_delta = true;
                }
            }
            if !saw_delta {
                thread::sleep(Duration::from_millis(20));
            }
        }
        assert!(saw_delta, "expected live notification over shared ws");

        drop(cli_client);
        drop(runner_client);
        server_thread.join().unwrap();
    }

    #[test]
    fn shared_codex_keeps_completion_before_eof() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut connection = accept(stream).unwrap();
            let initialize = connection.read().unwrap().into_text().unwrap();
            let request: Value = serde_json::from_str(initialize.as_str()).unwrap();
            connection
                .send(Message::Text(
                    json!({"id": request["id"], "result": {"serverInfo": {"name": "fixture"}}})
                        .to_string()
                        .into(),
                ))
                .unwrap();
            connection.read().unwrap();
        });
        let mut codex =
            CodexAppServer::connect_shared_ws(&url, true, Duration::from_secs(5)).unwrap();
        server.join().unwrap();
        let (send, events) = mpsc::channel();
        codex.receiver = events;
        let thread_id = uuid::Uuid::new_v4().to_string();
        send.send(ProtocolRead::Message(json!({
            "method": "turn/started",
            "params": {"threadId": thread_id, "turn": {"id": "fixture-turn", "status": "inProgress"}}
        })))
        .unwrap();
        send.send(ProtocolRead::Message(json!({
            "method": "item/agentMessage/delta",
            "params": {"threadId": thread_id, "turnId": "fixture-turn", "delta": "final text"}
        })))
        .unwrap();
        send.send(ProtocolRead::Message(json!({
            "method": "turn/completed",
            "params": {"threadId": thread_id, "turn": {"id": "fixture-turn", "status": "completed"}}
        })))
        .unwrap();
        send.send(ProtocolRead::Eof).unwrap();

        use crate::remote_host::{MultiProviderTransport, NativeTransport};
        let mut transport = MultiProviderTransport::new(Some(codex));
        let events = transport.drain().unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(events[1]["params"]["delta"], "final text");
        assert_eq!(events[2]["params"]["turn"]["status"], "completed");
        assert!(transport.take_codex_transport_loss());
        assert!(transport.drain().unwrap().is_empty());
    }
}
