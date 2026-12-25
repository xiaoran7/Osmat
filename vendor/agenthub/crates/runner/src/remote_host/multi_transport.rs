use super::multi_request_claude::ClaudePendingRequest;
use super::*;

const MAX_TRANSPORT_SESSION_CACHE: usize = 512;
const MAX_ACTIVE_TURN_FLAGS: usize = 128;

/// FIFO-bounded map keeping transport metadata caches capped across long uptimes.
pub(crate) struct BoundedMap<K, V> {
    map: HashMap<K, V>,
    order: VecDeque<K>,
    max_entries: usize,
}

impl<K: Clone + Eq + std::hash::Hash, V> BoundedMap<K, V> {
    pub(crate) fn new(max_entries: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            max_entries: max_entries.max(1),
        }
    }

    pub(crate) fn get<Q>(&self, key: &Q) -> Option<&V>
    where
        K: std::borrow::Borrow<Q>,
        Q: ?Sized + std::hash::Hash + Eq,
    {
        self.map.get(key)
    }

    pub(crate) fn retain_values<F: FnMut(&V) -> bool>(&mut self, mut keep: F) {
        self.map.retain(|_, v| keep(v));
        self.order.retain(|k| self.map.contains_key(k));
    }

    pub(crate) fn contains_key<Q>(&self, key: &Q) -> bool
    where
        K: std::borrow::Borrow<Q>,
        Q: ?Sized + std::hash::Hash + Eq,
    {
        self.map.contains_key(key)
    }

    pub(crate) fn iter(&self) -> std::collections::hash_map::Iter<'_, K, V> {
        self.map.iter()
    }

    pub(crate) fn insert(&mut self, key: K, value: V) {
        if let Some(existing) = self.map.get_mut(&key) {
            *existing = value;
            return;
        }
        while self.map.len() >= self.max_entries {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.map.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.map.insert(key, value);
    }

    pub(crate) fn insert_if_room(&mut self, key: K, value: V) {
        if self.map.len() < self.max_entries && !self.map.contains_key(&key) {
            self.order.push_back(key.clone());
            self.map.insert(key, value);
        }
    }

    fn compact_order(&mut self) {
        self.order.retain(|item| self.map.contains_key(item));
    }

    pub(crate) fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: std::borrow::Borrow<Q>,
        Q: ?Sized + std::hash::Hash + Eq,
    {
        let removed = self.map.remove(key);
        if removed.is_some() && self.order.len() > self.max_entries * 2 {
            self.compact_order();
        }
        removed
    }
}

/// FIFO-bounded set keeping session classification / turn marker sets capped.
pub(crate) struct BoundedSet<K> {
    set: HashSet<K>,
    order: VecDeque<K>,
    max_entries: usize,
}

impl<K: Clone + Eq + std::hash::Hash> BoundedSet<K> {
    pub(crate) fn new(max_entries: usize) -> Self {
        Self {
            set: HashSet::new(),
            order: VecDeque::new(),
            max_entries: max_entries.max(1),
        }
    }

    pub(crate) fn contains<Q>(&self, key: &Q) -> bool
    where
        K: std::borrow::Borrow<Q>,
        Q: ?Sized + std::hash::Hash + Eq,
    {
        self.set.contains(key)
    }

    pub(crate) fn insert(&mut self, key: K) {
        if self.set.contains(&key) {
            return;
        }
        while self.set.len() >= self.max_entries {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.set.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.set.insert(key);
    }

    pub(crate) fn insert_if_room(&mut self, key: K) {
        if self.set.len() < self.max_entries && !self.set.contains(&key) {
            self.order.push_back(key.clone());
            self.set.insert(key);
        }
    }

    fn compact_order(&mut self) {
        self.order.retain(|item| self.set.contains(item));
    }

    pub(crate) fn remove<Q>(&mut self, key: &Q) -> bool
    where
        K: std::borrow::Borrow<Q>,
        Q: ?Sized + std::hash::Hash + Eq,
    {
        let removed = self.set.remove(key);
        if removed && self.order.len() > self.max_entries * 2 {
            self.compact_order();
        }
        removed
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ClaudePendingTool {
    pub(crate) id: String,
    pub(crate) turn_id: String,
    pub(crate) item_type: String,
    pub(crate) name: String,
    pub(crate) command: Option<String>,
    pub(crate) path: Option<String>,
    pub(crate) input: Option<String>,
    pub(crate) description: Option<String>,
    pub(crate) background: bool,
}

pub struct MultiProviderTransport {
    pub(crate) codex: Option<CodexAppServer>,
    pub(crate) codex_boot:
        Option<std::sync::mpsc::Receiver<(Option<CodexAppServer>, PathBuf, PathBuf)>>,
    pub(crate) codex_launch: Option<(PathBuf, Duration)>,
    codex_transport_lost: bool,
    pub(crate) codex_idle_since: Instant,
    pub(crate) codex_models_cache: Option<(Instant, Value)>,
    pub(crate) codex_active_turns: HashMap<String, String>,
    pub(crate) codex_pending_requests: HashMap<String, (String, Value)>,
    pub(crate) codex_buffered_events: VecDeque<Value>,
    pub(crate) codex_bg_processes: HashMap<String, Vec<super::multi_drain::CodexBgProcess>>,
    pub(crate) claude_binary: PathBuf,
    pub(crate) claude_active_turns: HashMap<String, String>,
    pub(crate) claude_cancels: HashMap<String, Arc<AtomicBool>>,
    pub(crate) claude_buffered_events: Arc<Mutex<VecDeque<Value>>>,
    pub(crate) claude_cached_cwds: BoundedMap<String, PathBuf>,
    pub(crate) claude_cached_models: BoundedMap<String, String>,
    pub(crate) claude_desktop_sessions: BoundedSet<String>,
    pub(crate) claude_turn_emitted_text: BoundedSet<String>,
    pub(crate) claude_turn_streamed_deltas: BoundedSet<String>,
    pub(crate) claude_turn_segments:
        HashMap<String, crate::collectors::acp_app_server::AcpTurnSegment>,
    pub(crate) claude_pending_requests: BoundedMap<String, ClaudePendingRequest>,
    pub(crate) claude_known_real_ids: BoundedSet<String>,
    pub(crate) claude_pending_tools: HashMap<String, Vec<ClaudePendingTool>>,
    pub(crate) claude_active_bg_tools:
        HashMap<String, Vec<super::claude_tool_normalize::ClaudeBgTask>>,
    pub(crate) claude_sessions: HashMap<String, ClaudeProcessSession>,
    pub(crate) antigravity_binary: PathBuf,
    pub(crate) antigravity_active_turns: HashMap<String, String>,
    pub(crate) antigravity_cancels: HashMap<String, Arc<AtomicBool>>,
    pub(crate) antigravity_buffered_events: Arc<Mutex<VecDeque<Value>>>,
    pub(crate) antigravity_cached_cwds: BoundedMap<String, PathBuf>,
    pub(crate) antigravity_cached_models: BoundedMap<String, String>,
    pub(crate) antigravity_turn_emitted_text: BoundedSet<String>,
    pub(crate) antigravity_turn_streamed_deltas: BoundedSet<String>,
    pub(crate) antigravity_pending_requests: BoundedMap<String, String>,
    pub(crate) antigravity_known_real_ids: BoundedSet<String>,
    pub(crate) antigravity_sessions: HashMap<String, AntigravityProcessSession>,
    pub(crate) acp_servers: HashMap<String, AcpAppServer>,
    pub(crate) acp_session_plugins: HashMap<String, String>,
    pub(crate) acp_active_turns: HashMap<String, String>,
    pub(crate) acp_pending_requests: BoundedMap<String, String>,
    pub(crate) acp_buffered_events: VecDeque<Value>,
    pub(crate) acp_cached_cwds: BoundedMap<String, PathBuf>,
    #[cfg(test)]
    pub(crate) skip_antigravity_daemon: bool,
}

impl MultiProviderTransport {
    pub fn new(codex: Option<CodexAppServer>) -> Self {
        Self::with_binaries(
            codex,
            crate::collectors::discover_claude_binary(),
            crate::collectors::discover_antigravity_binary(),
        )
    }

    /// Constructs a transport immediately while starting the interactive Codex
    /// app-server and version-ranked CLI discovery on a background thread so
    /// remote WS registration never waits on cold child process launches.
    pub fn with_async_codex(binary: PathBuf, timeout: Duration) -> Self {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let boot_binary = binary.clone();
        let spawned = std::thread::Builder::new()
            .name("agenthub-codex-boot".into())
            .spawn(move || {
                let codex = CodexAppServer::start_interactive(&boot_binary, timeout).ok();
                let claude_bin = crate::collectors::discover_claude_binary();
                let agy_bin = crate::collectors::discover_antigravity_binary();
                let _ = tx.send((codex, claude_bin, agy_bin));
            });
        let fast_claude = crate::agent_binary::claude_candidates()
            .candidates()
            .first()
            .map(|c| c.path.clone())
            .unwrap_or_else(|| PathBuf::from("claude"));
        let fast_agy = crate::collectors::antigravity_candidate_set()
            .candidates()
            .first()
            .map(|c| c.path.clone())
            .unwrap_or_else(|| PathBuf::from("agy"));
        let mut transport = Self::with_binaries(None, fast_claude, fast_agy);
        transport.codex_launch = Some((binary, timeout));
        if spawned.is_ok() {
            transport.codex_boot = Some(rx);
        }
        transport
    }

    fn with_binaries(
        codex: Option<CodexAppServer>,
        claude_binary: PathBuf,
        antigravity_binary: PathBuf,
    ) -> Self {
        Self {
            codex,
            codex_boot: None,
            codex_launch: None,
            codex_transport_lost: false,
            codex_idle_since: Instant::now(),
            codex_models_cache: None,
            codex_active_turns: HashMap::new(),
            codex_pending_requests: HashMap::new(),
            codex_buffered_events: VecDeque::new(),
            codex_bg_processes: HashMap::new(),
            claude_binary,
            claude_active_turns: HashMap::new(),
            claude_cancels: HashMap::new(),
            claude_buffered_events: Arc::new(Mutex::new(VecDeque::new())),
            claude_cached_cwds: BoundedMap::new(MAX_TRANSPORT_SESSION_CACHE),
            claude_cached_models: BoundedMap::new(MAX_TRANSPORT_SESSION_CACHE),
            claude_desktop_sessions: BoundedSet::new(MAX_TRANSPORT_SESSION_CACHE),
            claude_turn_emitted_text: BoundedSet::new(MAX_ACTIVE_TURN_FLAGS),
            claude_turn_streamed_deltas: BoundedSet::new(MAX_ACTIVE_TURN_FLAGS),
            claude_turn_segments: HashMap::new(),
            claude_pending_requests: BoundedMap::new(MAX_ACTIVE_TURN_FLAGS),
            claude_known_real_ids: BoundedSet::new(MAX_TRANSPORT_SESSION_CACHE),
            claude_pending_tools: HashMap::new(),
            claude_active_bg_tools: HashMap::new(),
            claude_sessions: HashMap::new(),
            antigravity_binary,
            antigravity_active_turns: HashMap::new(),
            antigravity_cancels: HashMap::new(),
            antigravity_buffered_events: Arc::new(Mutex::new(VecDeque::new())),
            antigravity_cached_cwds: BoundedMap::new(MAX_TRANSPORT_SESSION_CACHE),
            antigravity_cached_models: BoundedMap::new(MAX_TRANSPORT_SESSION_CACHE),
            antigravity_turn_emitted_text: BoundedSet::new(MAX_ACTIVE_TURN_FLAGS),
            antigravity_turn_streamed_deltas: BoundedSet::new(MAX_ACTIVE_TURN_FLAGS),
            antigravity_pending_requests: BoundedMap::new(MAX_ACTIVE_TURN_FLAGS),
            antigravity_known_real_ids: BoundedSet::new(MAX_TRANSPORT_SESSION_CACHE),
            antigravity_sessions: HashMap::new(),
            acp_servers: HashMap::new(),
            acp_session_plugins: HashMap::new(),
            acp_active_turns: HashMap::new(),
            acp_pending_requests: BoundedMap::new(MAX_ACTIVE_TURN_FLAGS),
            acp_buffered_events: VecDeque::new(),
            acp_cached_cwds: BoundedMap::new(MAX_TRANSPORT_SESSION_CACHE),
            #[cfg(test)]
            skip_antigravity_daemon: false,
        }
    }

    pub(crate) fn poll_codex_boot(&mut self) {
        let Some(ref rx) = self.codex_boot else {
            return;
        };
        match rx.try_recv() {
            Ok((codex, claude_bin, agy_bin)) => {
                if self.codex.is_none() {
                    self.codex = codex;
                    self.codex_idle_since = Instant::now();
                }
                self.claude_binary = claude_bin;
                self.antigravity_binary = agy_bin;
                self.codex_boot = None;
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                self.codex_boot = None;
            }
        }
    }

    pub(crate) fn wait_for_codex_boot(&mut self) {
        if self.codex.is_some() {
            self.codex_boot = None;
            return;
        }
        if let Some(rx) = self.codex_boot.take() {
            if let Ok((codex, claude_bin, agy_bin)) = rx.recv() {
                self.codex = codex;
                self.codex_idle_since = Instant::now();
                self.claude_binary = claude_bin;
                self.antigravity_binary = agy_bin;
            }
        }
    }

    pub(crate) fn antigravity_daemon(
        &self,
    ) -> Option<crate::collectors::antigravity::AntigravityDaemonEndpoint> {
        #[cfg(test)]
        if self.skip_antigravity_daemon {
            return None;
        }
        crate::collectors::antigravity::discover_live_antigravity_daemon()
    }

    pub(crate) fn antigravity_daemon_fresh(
        &self,
    ) -> Option<crate::collectors::antigravity::AntigravityDaemonEndpoint> {
        #[cfg(test)]
        if self.skip_antigravity_daemon {
            return None;
        }
        crate::collectors::antigravity::discover_live_antigravity_daemon_fresh()
    }

    pub fn add_acp_server(
        &mut self,
        session_id: impl Into<String>,
        server: AcpAppServer,
        cwd: PathBuf,
    ) {
        let sid = session_id.into();
        self.acp_cached_cwds.insert(sid.clone(), cwd);
        self.acp_servers.insert(sid, server);
    }

    pub(crate) fn is_claude_desktop_session(&mut self, session_id: &str) -> bool {
        let raw_id = session_id.trim_start_matches("claude_");
        if self.claude_desktop_sessions.contains(session_id)
            || self.claude_desktop_sessions.contains(raw_id)
        {
            return true;
        }
        for item in cached_local_store_sessions().iter() {
            if item.get("id").and_then(Value::as_str) == Some(session_id)
                && item.get("provider").and_then(Value::as_str) == Some("claude_desktop")
            {
                self.claude_desktop_sessions.insert(session_id.to_string());
                self.claude_desktop_sessions.insert(raw_id.to_string());
                return true;
            }
        }
        false
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn get_or_spawn_claude_session(
        &mut self,
        session_id: &str,
        cwd: &Path,
        model: Option<&str>,
        effort: Option<&str>,
        permission_mode: Option<&str>,
        claude_desktop: bool,
        session_exists: Option<bool>,
    ) -> Result<&mut ClaudeProcessSession, NativeError> {
        if let Some(existing) = self.claude_sessions.get(session_id) {
            if existing.is_dead() {
                self.claude_sessions.remove(session_id);
            } else if !existing.is_turn_in_progress() {
                let model_changed = model.is_some() && existing.requested_model() != model;
                let effort_changed = effort.is_some() && existing.reasoning_effort() != effort;
                let mode_changed =
                    permission_mode.is_some() && existing.permission_mode() != permission_mode;
                let client_changed = existing.is_claude_desktop() != claude_desktop;
                if model_changed || effort_changed || mode_changed || client_changed {
                    self.claude_sessions.remove(session_id);
                }
            }
        }
        if !self.claude_sessions.contains_key(session_id) {
            let raw_id = session_id.trim_start_matches("claude_");
            let known_real = self.claude_known_real_ids.contains(session_id)
                || self.claude_known_real_ids.contains(raw_id);
            let resume_id = if raw_id.is_empty() || session_exists == Some(false) {
                None
            } else if known_real
                || crate::collectors::find_claude_session_info(raw_id)
                    .ok()
                    .flatten()
                    .is_some()
            {
                Some(raw_id)
            } else {
                None
            };

            let options = crate::collectors::TurnOptions {
                model,
                reasoning_effort: effort,
                permission_mode,
                claude_desktop,
                ..Default::default()
            };

            let session = ClaudeProcessSession::start(&self.claude_binary, cwd, resume_id, options)
                .map_err(|e| NativeError::rejected(format!("claude_start_failed: {}", e)))?;
            self.claude_sessions.insert(session_id.to_string(), session);
        }

        self.claude_sessions
            .get_mut(session_id)
            .ok_or_else(|| NativeError::rejected("claude_session_not_found"))
    }

    pub(crate) fn get_or_spawn_antigravity_session(
        &mut self,
        session_id: &str,
        cwd: &Path,
        model: Option<&str>,
        effort: Option<&str>,
        permission_mode: Option<&str>,
        session_exists: Option<bool>,
    ) -> Result<&mut AntigravityProcessSession, NativeError> {
        let mut remembered_id: Option<String> = None;
        if let Some(existing) = self.antigravity_sessions.get(session_id) {
            if existing.is_dead() || existing.is_interrupted() {
                let sid = existing.session_id().trim();
                if !sid.is_empty() {
                    remembered_id = Some(sid.to_string());
                }
                self.antigravity_sessions.remove(session_id);
            } else if !existing.is_turn_in_progress() {
                let model_changed = model.is_some() && existing.requested_model() != model;
                let effort_changed = effort.is_some() && existing.reasoning_effort() != effort;
                let mode_changed =
                    permission_mode.is_some() && existing.permission_mode() != permission_mode;
                if model_changed || effort_changed || mode_changed {
                    let sid = existing.session_id().trim();
                    if !sid.is_empty() {
                        remembered_id = Some(sid.to_string());
                    }
                    self.antigravity_sessions.remove(session_id);
                }
            }
        }
        if !self.antigravity_sessions.contains_key(session_id) {
            let raw_id = session_id
                .strip_prefix("antigravity_")
                .unwrap_or(session_id);
            let known_real = self.antigravity_known_real_ids.contains(session_id)
                || self.antigravity_known_real_ids.contains(raw_id);
            let resume_id = if let Some(ref sid) = remembered_id {
                Some(sid.as_str())
            } else if session_exists == Some(false) || raw_id.is_empty() {
                None
            } else if session_exists == Some(true)
                || known_real
                || crate::collectors::find_antigravity_session_info(raw_id)
                    .ok()
                    .flatten()
                    .is_some()
            {
                Some(raw_id)
            } else {
                None
            };
            let options = crate::collectors::TurnOptions {
                model,
                reasoning_effort: effort,
                permission_mode,
                session_exists,
                claude_desktop: false,
            };
            let session =
                AntigravityProcessSession::start(&self.antigravity_binary, cwd, resume_id, options)
                    .map_err(|e| NativeError::rejected(format!("antigravity_start_failed: {e}")))?;
            self.antigravity_sessions
                .insert(session_id.to_string(), session);
        }
        self.antigravity_sessions
            .get_mut(session_id)
            .ok_or_else(|| NativeError::rejected("antigravity_session_not_found"))
    }
}

impl NativeTransport for MultiProviderTransport {
    fn request(&mut self, method: &str, params: Value) -> Result<Value, NativeError> {
        self.handle_request(method, params)
    }

    fn respond(&mut self, id: Value, result: Value) -> Result<(), NativeError> {
        self.handle_respond(id, result)
    }

    fn drain(&mut self) -> Result<Vec<Value>, NativeError> {
        self.handle_drain()
    }

    fn supports_native_slash(&self, session_id: &str, name: &str) -> bool {
        self.acp_servers
            .get(session_id)
            .is_some_and(|server| server.available_commands.contains(name))
    }

    fn codex_is_shared(&self) -> bool {
        self.codex.as_ref().is_some_and(CodexAppServer::is_shared)
    }

    fn take_codex_transport_loss(&mut self) -> bool {
        std::mem::take(&mut self.codex_transport_lost)
    }

    fn reconcile_native_id(&mut self, previous: &str, confirmed: Option<&str>) {
        if previous.starts_with("antigravity_") {
            self.reconcile_antigravity_native_id(previous, confirmed);
        }
    }

    fn persist_empty_codex_thread(&mut self, thread_id: &str) -> bool {
        if self.codex.as_ref().is_none_or(CodexAppServer::is_shared) {
            return false;
        }
        let read_params = json!({ "threadId": thread_id, "includeTurns": false });
        let Ok(response) = self.codex_request("thread/read", read_params.clone()) else {
            return false;
        };
        let thread = &response["thread"];
        if thread["id"].as_str() != Some(thread_id)
            || thread["status"]["type"].as_str() != Some("idle")
        {
            return false;
        }
        if codex_rollout_exists(thread) {
            return true;
        }
        let name = thread["name"]
            .as_str()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("新 Codex 会话");
        self.codex_request(
            "thread/name/set",
            json!({ "threadId": thread_id, "name": name }),
        )
        .is_ok()
            && self
                .codex_request("thread/read", read_params)
                .is_ok_and(|response| {
                    let thread = &response["thread"];
                    thread["id"].as_str() == Some(thread_id)
                        && thread["status"]["type"].as_str() == Some("idle")
                        && codex_rollout_exists(thread)
                })
    }

    fn reclaim_idle_codex(&mut self, now: Instant, timeout: Duration) {
        if self.codex_launch.is_some()
            && self
                .codex
                .as_ref()
                .is_some_and(|server| !server.is_shared())
            && self.codex_active_turns.is_empty()
            && self.codex_bg_processes.is_empty()
            && self.codex_pending_requests.is_empty()
            && now.saturating_duration_since(self.codex_idle_since) >= timeout
        {
            self.codex = None;
            self.codex_models_cache = None;
        }
    }
}

fn codex_rollout_exists(thread: &Value) -> bool {
    thread["path"].as_str().map(Path::new).is_some_and(|path| {
        path.is_absolute()
            && path
                .metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    })
}

pub(crate) fn resolve_antigravity_control_decision(result: &Value) -> &str {
    result
        .get("decision")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            if result.get("answers").is_some() || result.get("response").is_some() {
                "answer"
            } else {
                "decline"
            }
        })
}

impl MultiProviderTransport {
    pub(crate) fn handle_codex_transport_loss(&mut self) {
        let mut buffered = Vec::new();
        let _ = self.drain_codex_messages(&mut buffered);
        self.codex_buffered_events.extend(buffered);
        self.codex = None;
        self.codex_models_cache = None;
        self.codex_transport_lost = true;
        for (_, (thread_id, request_id)) in self.codex_pending_requests.drain() {
            self.codex_buffered_events.push_back(json!({
                "method": "serverRequest/resolved",
                "params": {
                    "threadId": thread_id,
                    "requestId": request_id
                }
            }));
        }
        let err_msg = "Codex 进程连接已断开";
        let active_threads: HashSet<String> = self.codex_active_turns.keys().cloned().collect();
        for (thread_id, list) in self.codex_bg_processes.drain() {
            let had_any = !list.is_empty();
            for bg in list {
                let mut closed_item = bg.item_snapshot;
                closed_item["status"] = json!("failed");
                closed_item["background"] = json!(false);
                if let Some(obj) = closed_item.as_object_mut() {
                    obj.remove("aggregatedOutput");
                    obj.insert("output".into(), json!(err_msg));
                }
                self.codex_buffered_events.push_back(json!({
                    "method": "item/completed",
                    "params": {
                        "threadId": &thread_id,
                        "turnId": bg.turn_id,
                        "itemId": bg.item_id,
                        "item": closed_item
                    }
                }));
            }
            if had_any && !active_threads.contains(&thread_id) {
                self.codex_buffered_events.push_back(json!({
                    "method": "thread/status/changed",
                    "params": { "threadId": thread_id, "status": { "type": "idle" } }
                }));
            }
        }
        for (thread_id, turn_id) in self.codex_active_turns.drain() {
            self.codex_buffered_events.push_back(json!({
                "method": "error",
                "params": {
                    "threadId": &thread_id,
                    "turnId": &turn_id,
                    "willRetry": false,
                    "error": { "message": err_msg }
                }
            }));
            self.codex_buffered_events.push_back(json!({
                "method": "turn/completed",
                "params": {
                    "threadId": thread_id,
                    "turn": {
                        "id": turn_id,
                        "status": "failed",
                        "error": {"message": err_msg}
                    }
                }
            }));
        }
    }

    pub(crate) fn handle_respond(&mut self, id: Value, result: Value) -> Result<(), NativeError> {
        let log_fail = |tag: &str, err: crate::collectors::CollectorError| {
            eprintln!("[MultiProviderTransport] {tag} respond failed: {err}");
            NativeError::rejected("control_response_failed")
        };
        if let Some(id_str) = id.as_str()
            && let Some(actual_id) = id_str.strip_prefix("claude_req_")
        {
            let Some(pending) = self.claude_pending_requests.get(actual_id) else {
                return Err(NativeError::rejected("pending_request_not_found"));
            };
            let Some(session) = self.claude_sessions.get_mut(&pending.session_id) else {
                return Err(NativeError::rejected("pending_request_not_found"));
            };
            session
                .send_control_response(actual_id, "success", pending.permission_response(result))
                .map_err(|e| log_fail("claude", e))?;
            self.claude_pending_requests.remove(actual_id);
            return Ok(());
        }
        if let Some(id_str) = id.as_str()
            && let Some(spec) = id_str.strip_prefix("antigravity_daemon_req_")
        {
            let mut parts = spec.splitn(3, ':');
            let (Some(cascade_id), Some(step_str), Some(kind)) =
                (parts.next(), parts.next(), parts.next())
            else {
                return Err(NativeError::rejected("invalid_daemon_request_id"));
            };
            let Ok(step_idx) = step_str.parse::<u64>() else {
                return Err(NativeError::rejected("invalid_daemon_request_id"));
            };
            if cascade_id.trim().is_empty() || kind.trim().is_empty() {
                return Err(NativeError::rejected("invalid_daemon_request_id"));
            }
            crate::collectors::antigravity::respond_daemon_interaction(
                cascade_id, step_idx, kind, &result,
            )
            .map_err(|e| log_fail("antigravity-daemon", e))?;
            return Ok(());
        }
        if let Some(id_str) = id.as_str()
            && let Some(actual_id) = id_str.strip_prefix("antigravity_req_")
        {
            let decision = resolve_antigravity_control_decision(&result).to_string();
            let Some(owner_sid) = self.antigravity_pending_requests.get(actual_id).cloned() else {
                return Err(NativeError::rejected("pending_request_not_found"));
            };
            let Some(session) = self.antigravity_sessions.get_mut(&owner_sid) else {
                return Err(NativeError::rejected("pending_request_not_found"));
            };
            session
                .send_control_response(actual_id, &decision, result)
                .map_err(|e| log_fail("antigravity-cli", e))?;
            self.antigravity_pending_requests.remove(actual_id);
            return Ok(());
        }
        if let Some(actual_id) = id
            .as_str()
            .and_then(|s| s.strip_prefix("acp_req_"))
            .map(str::to_owned)
        {
            let Some(owner_sid) = self.acp_pending_requests.get(&actual_id).cloned() else {
                return Err(NativeError::rejected("pending_request_not_found"));
            };
            let Some(server) = self.acp_servers.get_mut(&owner_sid) else {
                return Err(NativeError::rejected("pending_request_not_found"));
            };
            let res = if result.get("decision").is_none()
                && (result.get("answers").is_some() || result.get("response").is_some())
            {
                server.respond_by_key(&actual_id, result)
            } else {
                let d = result
                    .get("decision")
                    .and_then(Value::as_str)
                    .unwrap_or("decline");
                server.respond_permission(id, d)
            };
            res.map_err(|e| log_fail("acp", e))?;
            self.acp_pending_requests.remove(&actual_id);
            return Ok(());
        }
        self.poll_codex_boot();
        if let Some(ref mut codex) = self.codex {
            let req_key = id.to_string();
            match codex.respond(id, result) {
                Ok(()) => {
                    self.codex_pending_requests.remove(&req_key);
                    Ok(())
                }
                Err(_) => {
                    self.handle_codex_transport_loss();
                    Err(NativeError::uncertain("codex_provider_lost"))
                }
            }
        } else {
            Err(NativeError::rejected("codex_provider_lost"))
        }
    }
}
