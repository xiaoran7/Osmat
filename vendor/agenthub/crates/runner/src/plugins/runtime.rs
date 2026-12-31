use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use crate::collectors::AcpAppServer;

use super::types::{InstalledPluginRecord, PluginManifest, is_gateway_category};

const METADATA_CACHE_TTL: Duration = Duration::from_secs(30);
const NEGATIVE_METADATA_CACHE_TTL: Duration = Duration::from_secs(30);
const PLUGIN_RPC_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_PARALLEL_METADATA_WORKERS: usize = 4;

#[derive(Debug, Clone, Default)]
pub struct PluginMetadataSnapshot {
    pub fetched_at: Option<Instant>,
    pub available: Option<bool>,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
    pub sessions: Vec<Value>,
    pub models: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct InFlightKey {
    plugin_id: String,
    version: String,
    install_dir: String,
    epoch: (u64, u64),
}

#[derive(Default)]
struct InFlightState {
    completed: bool,
    snapshot: Option<PluginMetadataSnapshot>,
}

#[derive(Default)]
struct InFlightRefresh {
    state: Mutex<InFlightState>,
    done: Condvar,
}

impl InFlightRefresh {
    fn wait(&self) -> Option<PluginMetadataSnapshot> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !st.completed {
            st = self.done.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        st.snapshot.clone()
    }

    fn complete(&self, snapshot: Option<PluginMetadataSnapshot>) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.completed = true;
        st.snapshot = snapshot;
        self.done.notify_all();
    }
}

struct InFlightLeaderGuard {
    key: InFlightKey,
    cache_key_version: String,
    flight: Arc<InFlightRefresh>,
    finished: bool,
}

impl InFlightLeaderGuard {
    fn finish(mut self, snapshot: PluginMetadataSnapshot) -> PluginMetadataSnapshot {
        if let Ok(mut guard) = metadata_cache().lock() {
            if guard
                .in_flight
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.flight))
            {
                guard.in_flight.remove(&self.key);
            }
            if guard.epoch_for(&self.key.plugin_id) == self.key.epoch {
                guard.entries.insert(
                    self.key.plugin_id.clone(),
                    (self.cache_key_version.clone(), snapshot.clone()),
                );
            }
        }
        self.flight.complete(Some(snapshot.clone()));
        self.finished = true;
        snapshot
    }
}

impl Drop for InFlightLeaderGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        if let Ok(mut guard) = metadata_cache().lock()
            && guard
                .in_flight
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.flight))
        {
            guard.in_flight.remove(&self.key);
        }
        self.flight.complete(None);
    }
}

#[derive(Default)]
struct MetadataCacheState {
    entries: HashMap<String, (String, PluginMetadataSnapshot)>,
    in_flight: HashMap<InFlightKey, Arc<InFlightRefresh>>,
    plugin_epochs: HashMap<String, u64>,
    global_epoch: u64,
}

impl MetadataCacheState {
    fn epoch_for(&self, plugin_id: &str) -> (u64, u64) {
        (
            self.global_epoch,
            self.plugin_epochs.get(plugin_id).copied().unwrap_or(0),
        )
    }
}

fn metadata_cache() -> &'static Mutex<MetadataCacheState> {
    static CACHE: OnceLock<Mutex<MetadataCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(MetadataCacheState::default()))
}

pub fn invalidate_runtime_cache(plugin_id: Option<&str>) {
    if let Ok(mut guard) = metadata_cache().lock() {
        if let Some(id) = plugin_id {
            guard.entries.remove(id);
            *guard.plugin_epochs.entry(id.to_string()).or_insert(0) += 1;
        } else {
            guard.entries.clear();
            guard.global_epoch += 1;
        }
    }
}

pub fn resolve_runtime_command(
    manifest: &PluginManifest,
    install_dir: &Path,
) -> Result<(PathBuf, Vec<String>), String> {
    super::installer::validate_runtime_spec(&manifest.runtime, install_dir)?;
    let cmd = manifest.runtime.command.trim();
    if cmd.eq_ignore_ascii_case("node") {
        let program = crate::collectors::resolve_node_executable();
        let mut args = manifest.runtime.args.clone();
        if let Some(first) = args.first_mut() {
            let entrypoint = super::installer::resolve_contained_entrypoint(
                install_dir,
                first,
                "missing_plugin_entrypoint",
            )?;
            *first = entrypoint.to_string_lossy().to_string();
        }
        Ok((program, args))
    } else {
        let entrypoint = super::installer::resolve_contained_entrypoint(
            install_dir,
            cmd,
            "forbidden_runtime_command",
        )?;
        Ok((entrypoint, manifest.runtime.args.clone()))
    }
}

fn spawn_plugin_server_at(
    plugin_id: &str,
    manifest: &PluginManifest,
    install_dir: &Path,
    timeout: Duration,
) -> Result<AcpAppServer, String> {
    let (program, args) = resolve_runtime_command(manifest, install_dir)?;
    let safe_env: std::collections::BTreeMap<String, String> = manifest
        .runtime
        .env
        .iter()
        .filter(|(k, _)| !super::installer::is_forbidden_plugin_env_key(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    // Avoid holding an open CWD directory handle on Windows while running Node scripts,
    // which would otherwise block uninstall/reinstall with OS error 32 sharing violations.
    let working_dir = if manifest.runtime.command.trim().eq_ignore_ascii_case("node") {
        None
    } else {
        Some(install_dir)
    };
    AcpAppServer::start_with_options(&program, &args, working_dir, &safe_env, false, timeout)
        .map_err(|e| format!("plugin_start_failed:{plugin_id}: {e}"))
}

pub fn spawn_plugin_server(
    record: &InstalledPluginRecord,
    timeout: Duration,
) -> Result<AcpAppServer, String> {
    spawn_plugin_server_at(
        &record.id,
        &record.manifest,
        Path::new(&record.install_dir),
        timeout,
    )
}

pub fn cached_plugin_metadata(record: &InstalledPluginRecord) -> Option<PluginMetadataSnapshot> {
    let cache_key_version = format!("{}:{}", record.version, record.install_dir);
    metadata_cache().lock().ok().and_then(|guard| {
        guard
            .entries
            .get(&record.id)
            .filter(|(ver, _)| *ver == cache_key_version)
            .map(|(_, snap)| snap.clone())
    })
}

fn is_method_not_found(err: &crate::collectors::CollectorError) -> bool {
    matches!(
        err,
        crate::collectors::CollectorError::Protocol { code, message, .. }
            if code == "-32601" || message.contains("Method not found")
    )
}

fn run_probe_rpc(
    server: &mut AcpAppServer,
    manifest: &PluginManifest,
    snapshot: &mut PluginMetadataSnapshot,
) -> Result<(), String> {
    match server.request_raw("agenthub/probe", json!({})) {
        Ok(val) => {
            snapshot.available = val.get("available").and_then(Value::as_bool);
            snapshot.binary_path = val
                .get("binary_path")
                .and_then(Value::as_str)
                .map(str::to_string);
            snapshot.version = val
                .get("version")
                .and_then(Value::as_str)
                .map(str::to_string);
            snapshot.error = val
                .get("error")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string);
            Ok(())
        }
        Err(err) if is_method_not_found(&err) => {
            snapshot.available = Some(true);
            Ok(())
        }
        Err(err) => {
            let msg = err.to_string();
            snapshot.available = Some(false);
            snapshot.error = Some(msg.clone());
            Err(format!("plugin_probe_failed:{}: {msg}", manifest.id))
        }
    }
}

fn is_discovered_session_workspace_allowed(record: &InstalledPluginRecord, item: &Value) -> bool {
    let cwd = item
        .get("cwd")
        .or_else(|| item.get("workspace_path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if cwd.is_empty() || cwd == "." {
        return record.allowed_workspaces.is_empty();
    }
    super::security::validate_plugin_workspace_path(
        record,
        Path::new(cwd),
        &crate::remote_network::is_forbidden_workspace_dir,
    )
    .is_ok()
}

fn collect_secondary_metadata(
    server: &mut AcpAppServer,
    record: &InstalledPluginRecord,
    snapshot: &mut PluginMetadataSnapshot,
) {
    if !is_gateway_category(&record.manifest.category) && record.manifest.capabilities.discover {
        match server.request_raw("agenthub/discover", json!({})) {
            Ok(val) => {
                if let Some(arr) = val.get("sessions").and_then(Value::as_array) {
                    let prefix = record.manifest.effective_session_prefix();
                    let resumable_allowed =
                        snapshot.available.unwrap_or(true) && record.manifest.capabilities.resume;
                    snapshot.sessions = arr
                        .iter()
                        .filter_map(|raw| {
                            normalize_plugin_session(raw, &record.id, &prefix, resumable_allowed)
                                .filter(|item| {
                                    is_discovered_session_workspace_allowed(record, item)
                                })
                        })
                        .collect();
                }
            }
            Err(err) if is_method_not_found(&err) => {}
            Err(_) => {}
        }
    }

    if record.manifest.capabilities.models {
        match server.request_raw("agenthub/models", json!({})) {
            Ok(val) => {
                if let Some(arr) = val.get("models").and_then(Value::as_array) {
                    let mut seen = HashSet::new();
                    for item in arr {
                        let Some(id) = item
                            .get("id")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        if !seen.insert(id.to_ascii_lowercase()) {
                            continue;
                        }
                        let mut model = item.clone();
                        if let Some(obj) = model.as_object_mut() {
                            obj.entry("id").or_insert_with(|| json!(id));
                            obj.entry("name").or_insert_with(|| json!(id));
                            obj.entry("display_name").or_insert_with(|| json!(id));
                        }
                        snapshot.models.push(model);
                    }
                }
            }
            Err(err) if is_method_not_found(&err) => {}
            Err(_) => {}
        }
    }
}

/// Probes a staged plugin directory using ACP `initialize` + `agenthub/probe`
/// without touching `metadata_cache`.
pub(crate) fn probe_staged_plugin(
    manifest: &PluginManifest,
    staged_dir: &Path,
) -> Result<(), String> {
    let mut server = spawn_plugin_server_at(&manifest.id, manifest, staged_dir, PLUGIN_RPC_TIMEOUT)
        .map_err(|err| format!("plugin_probe_failed:{}: {err}", manifest.id))?;
    let mut snapshot = PluginMetadataSnapshot::default();
    let res = run_probe_rpc(&mut server, manifest, &mut snapshot);
    drop(server);
    res
}

/// Probes an activated plugin at its final `install_dir`, caching metadata on
/// success and returning an explicit error on failure.
pub(crate) fn probe_installed_plugin(record: &InstalledPluginRecord) -> Result<(), String> {
    let mut server = spawn_plugin_server(record, PLUGIN_RPC_TIMEOUT)
        .map_err(|err| format!("plugin_probe_failed:{}: {err}", record.id))?;
    run_probe_rpc(
        &mut server,
        &record.manifest,
        &mut PluginMetadataSnapshot::default(),
    )
}

fn metadata_snapshot_ttl(snap: &PluginMetadataSnapshot) -> Duration {
    if snap.available == Some(false) && snap.error.is_some() {
        NEGATIVE_METADATA_CACHE_TTL
    } else {
        METADATA_CACHE_TTL
    }
}

fn fetch_plugin_metadata_uncached(record: &InstalledPluginRecord) -> PluginMetadataSnapshot {
    let mut snapshot = PluginMetadataSnapshot {
        fetched_at: Some(Instant::now()),
        ..Default::default()
    };

    match spawn_plugin_server(record, PLUGIN_RPC_TIMEOUT) {
        Ok(mut server) => {
            let _ = run_probe_rpc(&mut server, &record.manifest, &mut snapshot);
            collect_secondary_metadata(&mut server, record, &mut snapshot);
        }
        Err(err) => {
            snapshot.available = Some(false);
            snapshot.error = Some(err);
        }
    }
    snapshot
}

type DeferredRefresh = (InstalledPluginRecord, InFlightLeaderGuard);

fn refresh_in_background(pending: Vec<DeferredRefresh>) {
    if pending.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("plugin-metadata".into())
        .spawn(move || {
            for (record, leader) in pending {
                leader.finish(fetch_plugin_metadata_uncached(&record));
            }
        });
}

fn query_plugin_metadata_with_mode(
    record: &InstalledPluginRecord,
    force_refresh: bool,
    pending: &mut Vec<DeferredRefresh>,
) -> PluginMetadataSnapshot {
    let cache_key_version = format!("{}:{}", record.version, record.install_dir);
    let (leader, stale) = {
        let Ok(mut guard) = metadata_cache().lock() else {
            return fetch_plugin_metadata_uncached(record);
        };
        let expected_epoch = guard.epoch_for(&record.id);
        let key = InFlightKey {
            plugin_id: record.id.clone(),
            version: record.version.clone(),
            install_dir: record.install_dir.clone(),
            epoch: expected_epoch,
        };

        let cached = guard
            .entries
            .get(&record.id)
            .filter(|(ver, _)| *ver == cache_key_version)
            .map(|(_, snapshot)| snapshot);
        if let Some(snapshot) = cached
            && snapshot
                .fetched_at
                .is_some_and(|at| at.elapsed() < metadata_snapshot_ttl(snapshot))
        {
            return snapshot.clone();
        }
        let stale = cached
            .filter(|snapshot| !force_refresh && snapshot.fetched_at.is_some())
            .cloned();
        if let Some(flight) = guard.in_flight.get(&key).cloned() {
            drop(guard);
            return stale
                .or_else(|| flight.wait())
                .unwrap_or_else(|| fetch_plugin_metadata_uncached(record));
        }
        let flight = Arc::new(InFlightRefresh::default());
        guard.in_flight.insert(key.clone(), Arc::clone(&flight));
        let leader = InFlightLeaderGuard {
            key,
            cache_key_version,
            flight,
            finished: false,
        };
        (leader, stale)
    };
    if let Some(snapshot) = stale {
        pending.push((record.clone(), leader));
        snapshot
    } else {
        leader.finish(fetch_plugin_metadata_uncached(record))
    }
}

pub fn query_plugin_metadata(record: &InstalledPluginRecord) -> PluginMetadataSnapshot {
    let mut pending = Vec::new();
    let snapshot = query_plugin_metadata_with_mode(record, false, &mut pending);
    refresh_in_background(pending);
    snapshot
}

#[cfg(test)]
pub(crate) fn query_plugin_metadata_fresh(
    record: &InstalledPluginRecord,
) -> PluginMetadataSnapshot {
    query_plugin_metadata_with_mode(record, true, &mut Vec::new())
}

pub fn query_plugins_metadata_batch(
    records: &[InstalledPluginRecord],
) -> Vec<PluginMetadataSnapshot> {
    match records.len() {
        0 => Vec::new(),
        1 => vec![query_plugin_metadata(&records[0])],
        count => {
            let worker_count = count.min(MAX_PARALLEL_METADATA_WORKERS);
            let mut results = vec![PluginMetadataSnapshot::default(); count];

            std::thread::scope(|scope| {
                let mut workers = Vec::new();
                for start in 0..worker_count {
                    workers.push(scope.spawn(move || {
                        let mut pending = Vec::new();
                        let mut snapshots = Vec::new();
                        for index in (start..count).step_by(worker_count) {
                            let snapshot = query_plugin_metadata_with_mode(
                                &records[index],
                                false,
                                &mut pending,
                            );
                            snapshots.push((index, snapshot));
                        }
                        refresh_in_background(pending);
                        snapshots
                    }));
                }
                for worker in workers {
                    for (index, snapshot) in worker.join().expect("plugin metadata worker panicked")
                    {
                        results[index] = snapshot;
                    }
                }
            });
            results
        }
    }
}

#[cfg(test)]
pub(crate) fn expire_cached_metadata_for_test(plugin_id: &str) {
    if let Ok(mut guard) = metadata_cache().lock()
        && let Some((_, snap)) = guard.entries.get_mut(plugin_id)
    {
        snap.fetched_at = Instant::now().checked_sub(METADATA_CACHE_TTL + Duration::from_secs(5));
    }
}

pub(super) fn normalize_plugin_session(
    raw: &Value,
    plugin_id: &str,
    prefix: &str,
    resumable_allowed: bool,
) -> Option<Value> {
    let raw_id = raw
        .get("id")
        .or_else(|| raw.get("session_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let id = if raw_id.starts_with(prefix) {
        raw_id.to_string()
    } else {
        format!("{prefix}{raw_id}")
    };
    let cwd = raw
        .get("cwd")
        .or_else(|| raw.get("workspace_path"))
        .and_then(Value::as_str)
        .unwrap_or(".");
    let mut item = raw.clone();
    if let Some(obj) = item.as_object_mut() {
        obj.insert("id".into(), json!(id));
        obj.insert("session_id".into(), json!(id));
        obj.insert("cwd".into(), json!(cwd));
        obj.insert("workspace_path".into(), json!(cwd));
        obj.insert("provider".into(), json!(plugin_id));
        obj.insert("agent_name".into(), json!(plugin_id));
        let effective_resumable = resumable_allowed
            && obj
                .get("resumable")
                .and_then(Value::as_bool)
                .unwrap_or(true);
        obj.insert("resumable".into(), json!(effective_resumable));
        if !obj.contains_key("status") {
            obj.insert("status".into(), json!({ "type": "idle" }));
        }
        if let Some(subs) = obj.get_mut("subagents").and_then(Value::as_array_mut) {
            for sub in subs.iter_mut() {
                if let Some(sub_obj) = sub.as_object_mut()
                    && let Some(sid) = sub_obj
                        .get("provider_session_id")
                        .or_else(|| sub_obj.get("id"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                {
                    let prefixed = if prefix.is_empty() || sid.starts_with(prefix) {
                        sid
                    } else {
                        format!("{prefix}{sid}")
                    };
                    sub_obj.insert("provider_session_id".into(), json!(prefixed));
                }
            }
        }
    }
    Some(item)
}

pub fn query_plugin_history(
    record: &InstalledPluginRecord,
    session_id: &str,
    workspace: Option<&Path>,
) -> Vec<Value> {
    if !super::security::is_plugin_history_allowed(record, workspace) {
        return Vec::new();
    }
    let Ok(mut server) = spawn_plugin_server(record, PLUGIN_RPC_TIMEOUT) else {
        return Vec::new();
    };
    let params = json!({
        "sessionId": session_id,
        "cwd": workspace.map(|p| p.to_string_lossy().to_string()),
    });
    let Ok(resp) = server.request_raw("agenthub/history", params) else {
        return Vec::new();
    };
    let Some(items) = resp.get("items").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            if item.get("role").is_some() && item.get("kind").is_some() {
                return Some(item.clone());
            }
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            match item_type {
                "userMessage" => {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    (!text.trim().is_empty()).then(|| {
                        crate::conversation::conversation_item(
                            "user",
                            "message",
                            "",
                            text,
                            "completed",
                        )
                    })
                }
                "agentMessage" => {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    (!text.trim().is_empty()).then(|| {
                        crate::conversation::conversation_item(
                            "assistant",
                            "message",
                            "",
                            text,
                            "completed",
                        )
                    })
                }
                "thinking" => {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    (!text.trim().is_empty()).then(|| {
                        crate::conversation::conversation_item(
                            "assistant",
                            "thinking",
                            "思考过程",
                            text,
                            "completed",
                        )
                    })
                }
                "commandExecution" => {
                    let cmd = item
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or("tool");
                    let output = item.get("output").and_then(Value::as_str).unwrap_or("");
                    let status = item
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    let content = if output.trim().is_empty() {
                        cmd.to_string()
                    } else {
                        format!("{cmd}\n{output}")
                    };
                    let mut out = crate::conversation::conversation_item(
                        "assistant",
                        "tool",
                        cmd,
                        &content,
                        status,
                    );
                    if item.get("background").and_then(Value::as_bool) == Some(true) {
                        out["background"] = json!(true);
                    }
                    Some(out)
                }
                "fileChange" | "toolCall" | "functionCall" | "mcpToolCall" => {
                    let label = item
                        .get("name")
                        .or_else(|| item.get("tool"))
                        .or_else(|| item.get("path"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(if item_type == "fileChange" {
                            "文件修改"
                        } else {
                            "工具调用"
                        });
                    let input = item
                        .get("diff")
                        .or_else(|| item.get("input"))
                        .or_else(|| item.get("path"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let output = item.get("output").and_then(Value::as_str).unwrap_or("");
                    let status = item
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    let content = match (input.trim().is_empty(), output.trim().is_empty()) {
                        (false, false) => format!(
                            "{input}
{output}"
                        ),
                        (false, true) => input.to_string(),
                        (true, false) => output.to_string(),
                        (true, true) => label.to_string(),
                    };
                    let mut out = crate::conversation::conversation_item(
                        "assistant",
                        "tool",
                        label,
                        &content,
                        status,
                    );
                    if item.get("background").and_then(Value::as_bool) == Some(true) {
                        out["background"] = json!(true);
                    }
                    Some(out)
                }
                _ => None,
            }
        })
        .collect()
}
