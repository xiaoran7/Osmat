use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read},
    sync::{
        Arc, OnceLock, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::daemon_wire::{AllTrajectoriesWire, GeneratorMetadataWire};

use super::{
    AntigravityDaemonEndpoint, DAEMON_CONNECT_TIMEOUT, DAEMON_QUERY_TIMEOUT, MAX_DAEMON_CANDIDATES,
    config::decode_file_uri_to_path, discover_antigravity_homes, read_daemon_endpoints,
    resolve_antigravity_model_reference,
};
use crate::collectors::{BoundedLruCache, CollectorError};

pub(crate) const DAEMON_RPC_TIMEOUT: Duration = Duration::from_secs(8);
const LANGUAGE_SERVER_SERVICE: &str = "exa.language_server_pb.LanguageServerService";
const CONVERSATION_SERVICE: &str = "product.v1.ConversationService";
const MAX_DAEMON_RPC_BODY_BYTES: u64 = 64 * 1024 * 1024;
const LIVE_TRAJECTORIES_TTL: Duration = Duration::from_secs(3);
const ENDPOINT_CACHE_TTL: Duration = Duration::from_secs(60);
const ENDPOINT_NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(2);
const FRESH_PROBE_RETRY_DELAY: Duration = Duration::from_millis(250);
const DAEMON_AVAILABILITY_REFRESH_INTERVAL: Duration = ENDPOINT_CACHE_TTL;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveTrajectorySummary {
    pub status: String,
    pub step_count: u64,
    pub workspace_cwd: Option<String>,
    pub is_running: bool,
}

type EndpointCache = Option<(Instant, Option<AntigravityDaemonEndpoint>)>;
type TrajectoriesCache = Option<(Instant, Option<Arc<HashMap<String, LiveTrajectorySummary>>>)>;
type TrajectoryModelCache = BoundedLruCache<String, (u64, Option<String>)>;

fn daemon_endpoint_cache() -> &'static RwLock<EndpointCache> {
    static CACHE: OnceLock<RwLock<EndpointCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

fn live_trajectories_cache() -> &'static RwLock<TrajectoriesCache> {
    static CACHE: OnceLock<RwLock<TrajectoriesCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(None))
}

fn trajectory_model_cache() -> &'static RwLock<TrajectoryModelCache> {
    static CACHE: OnceLock<RwLock<TrajectoryModelCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(BoundedLruCache::new(512)))
}

pub(crate) fn clear_antigravity_daemon_idle_caches() {
    if let Ok(mut g) = live_trajectories_cache().write() {
        *g = None;
    }
}

pub fn invalidate_antigravity_daemon_caches() {
    if let Ok(mut g) = daemon_endpoint_cache().write() {
        *g = None;
    }
    if let Ok(mut g) = live_trajectories_cache().write() {
        *g = None;
    }
    if let Ok(mut g) = trajectory_model_cache().write() {
        g.clear();
    }
}

fn invalidate_cached_endpoint_if_matches(endpoint: &AntigravityDaemonEndpoint) {
    if let Ok(mut g) = daemon_endpoint_cache().write()
        && let Some((_, Some(cached))) = g.as_ref()
        && cached.http_port == endpoint.http_port
        && cached.csrf_token == endpoint.csrf_token
    {
        *g = None;
    }
}

fn daemon_http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .proxy(None)
            .http_status_as_error(false)
            .max_idle_connections(2)
            .max_idle_connections_per_host(2)
            .timeout_connect(Some(DAEMON_CONNECT_TIMEOUT))
            .build()
            .new_agent()
    })
}

fn send_connect_rpc_request(
    endpoint: &AntigravityDaemonEndpoint,
    service: &str,
    csrf_header: &str,
    method: &str,
    payload: &Value,
    timeout: Duration,
    program: &str,
) -> Result<ureq::http::Response<ureq::Body>, CollectorError> {
    let url = format!("{}/{service}/{method}", endpoint.base_url());
    daemon_http_agent()
        .post(&url)
        .config()
        .timeout_connect(Some(timeout.min(DAEMON_CONNECT_TIMEOUT)))
        .timeout_global(Some(timeout))
        .build()
        .header(csrf_header, &endpoint.csrf_token)
        .header("Connect-Protocol-Version", "1")
        .header("Content-Type", "application/json")
        .send_json(payload)
        .map_err(|err| {
            invalidate_cached_endpoint_if_matches(endpoint);
            CollectorError::Io {
                program: program.to_owned(),
                source: std::io::Error::other(err.to_string()),
            }
        })
}

fn send_daemon_rpc_request(
    endpoint: &AntigravityDaemonEndpoint,
    method: &str,
    payload: &Value,
    timeout: Duration,
    program: &str,
) -> Result<ureq::http::Response<ureq::Body>, CollectorError> {
    send_connect_rpc_request(
        endpoint,
        LANGUAGE_SERVER_SERVICE,
        "X-Codeium-Csrf-Token",
        method,
        payload,
        timeout,
        program,
    )
}

/// Streams a ConnectRPC JSON POST directly into a typed `DeserializeOwned` struct
/// without buffering multi-megabyte responses into a `String` or `serde_json::Value` DOM.
pub(crate) fn call_daemon_rpc_streaming<T: Default + DeserializeOwned>(
    endpoint: &AntigravityDaemonEndpoint,
    method: &str,
    payload: &Value,
    timeout: Duration,
) -> Result<T, CollectorError> {
    let program = format!("Antigravity daemon ({method})");
    let mut resp = send_daemon_rpc_request(endpoint, method, payload, timeout, &program)?;
    let status = resp.status().as_u16();
    if status != 200 {
        if matches!(status, 401 | 403) {
            invalidate_cached_endpoint_if_matches(endpoint);
        }
        let mut err_buf = Vec::new();
        let _ = resp
            .body_mut()
            .as_reader()
            .take(4096)
            .read_to_end(&mut err_buf);
        let err_text = String::from_utf8_lossy(&err_buf);
        return Err(CollectorError::Protocol {
            program,
            code: format!("http_{status}"),
            message: err_text.chars().take(240).collect(),
        });
    }
    let mut reader = BufReader::with_capacity(
        16 * 1024,
        resp.body_mut().as_reader().take(MAX_DAEMON_RPC_BODY_BYTES),
    );
    loop {
        let buf = match reader.fill_buf() {
            Ok(b) => b,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(source) => {
                invalidate_cached_endpoint_if_matches(endpoint);
                return Err(CollectorError::Io {
                    program: program.clone(),
                    source,
                });
            }
        };
        if buf.is_empty() {
            return Ok(T::default());
        }
        let ws = buf.iter().take_while(|b| b.is_ascii_whitespace()).count();
        if ws < buf.len() {
            reader.consume(ws);
            break;
        }
        reader.consume(ws);
    }
    let parsed: T = serde_json::from_reader(&mut reader).map_err(|source| {
        if source.is_io() {
            invalidate_cached_endpoint_if_matches(endpoint);
            CollectorError::Io {
                program,
                source: std::io::Error::from(source),
            }
        } else {
            CollectorError::InvalidJson { program, source }
        }
    })?;
    let mut tail = [0u8; 64];
    while let Ok(n) = reader.read(&mut tail) {
        if n == 0 {
            break;
        }
    }
    Ok(parsed)
}

fn call_connect_rpc(
    endpoint: &AntigravityDaemonEndpoint,
    service: &str,
    csrf_header: &str,
    method: &str,
    payload: &Value,
    timeout: Duration,
) -> Result<Value, CollectorError> {
    let program = format!("Antigravity daemon ({method})");
    let mut resp = send_connect_rpc_request(
        endpoint,
        service,
        csrf_header,
        method,
        payload,
        timeout,
        &program,
    )?;
    let status = resp.status().as_u16();
    let body_text = resp
        .body_mut()
        .with_config()
        .limit(MAX_DAEMON_RPC_BODY_BYTES)
        .read_to_string()
        .map_err(|err| {
            invalidate_cached_endpoint_if_matches(endpoint);
            CollectorError::Io {
                program: program.clone(),
                source: std::io::Error::other(err.to_string()),
            }
        })?;
    if status != 200 {
        if matches!(status, 401 | 403) {
            invalidate_cached_endpoint_if_matches(endpoint);
        }
        return Err(CollectorError::Protocol {
            program,
            code: format!("http_{status}"),
            message: body_text.chars().take(240).collect(),
        });
    }
    if body_text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str::<Value>(&body_text)
        .map_err(|source| CollectorError::InvalidJson { program, source })
}

/// Performs a ConnectRPC JSON POST against `exa.language_server_pb.LanguageServerService/<method>`.
pub fn call_daemon_rpc(
    endpoint: &AntigravityDaemonEndpoint,
    method: &str,
    payload: &Value,
    timeout: Duration,
) -> Result<Value, CollectorError> {
    call_connect_rpc(
        endpoint,
        LANGUAGE_SERVER_SERVICE,
        "X-Codeium-Csrf-Token",
        method,
        payload,
        timeout,
    )
}

/// Performs a ConnectRPC JSON POST against `product.v1.ConversationService/<method>`.
pub(crate) fn call_conversation_service_rpc(
    endpoint: &AntigravityDaemonEndpoint,
    method: &str,
    payload: &Value,
    timeout: Duration,
) -> Result<Value, CollectorError> {
    call_connect_rpc(
        endpoint,
        CONVERSATION_SERVICE,
        "x-antigravity-csrf-token",
        method,
        payload,
        timeout,
    )
}

/// Returns the last known desktop capability and schedules a bounded refresh when stale.
pub fn poll_live_antigravity_daemon() -> bool {
    static REFRESHING: AtomicBool = AtomicBool::new(false);
    let (available, stale) = daemon_endpoint_cache()
        .read()
        .ok()
        .and_then(|guard| {
            guard.as_ref().map(|(timestamp, endpoint)| {
                (
                    endpoint.is_some(),
                    timestamp.elapsed() >= DAEMON_AVAILABILITY_REFRESH_INTERVAL,
                )
            })
        })
        .unwrap_or((false, true));
    if cfg!(test) || !stale || REFRESHING.swap(true, Ordering::AcqRel) {
        return available;
    }
    let worker = std::thread::Builder::new()
        .name("antigravity-capability".into())
        .spawn(|| {
            let _ = probe_live_antigravity_daemon();
            REFRESHING.store(false, Ordering::Release);
        });
    if worker.is_err() {
        REFRESHING.store(false, Ordering::Release);
    }
    available
}

fn probe_live_antigravity_daemon() -> Option<AntigravityDaemonEndpoint> {
    let mut found = None;
    'outer: for ag_home in discover_antigravity_homes() {
        for ep in read_daemon_endpoints(&ag_home)
            .into_iter()
            .take(MAX_DAEMON_CANDIDATES)
        {
            if call_daemon_rpc_streaming::<serde::de::IgnoredAny>(
                &ep,
                "GetCascadeModelConfigData",
                &json!({}),
                DAEMON_QUERY_TIMEOUT,
            )
            .is_ok()
            {
                found = Some(ep);
                break 'outer;
            }
        }
    }

    if let Ok(mut guard) = daemon_endpoint_cache().write() {
        *guard = Some((Instant::now(), found.clone()));
    }
    found
}

/// Discovers a responsive local Antigravity 2.0 `language_server` endpoint.
pub fn discover_live_antigravity_daemon() -> Option<AntigravityDaemonEndpoint> {
    if let Ok(guard) = daemon_endpoint_cache().read()
        && let Some((ts, ref cached)) = *guard
    {
        let ttl = if cached.is_some() {
            ENDPOINT_CACHE_TTL
        } else {
            ENDPOINT_NEGATIVE_CACHE_TTL
        };
        if ts.elapsed() < ttl {
            return cached.clone();
        }
    }
    probe_live_antigravity_daemon()
}

/// Discovers a live Antigravity daemon for interactive user commands, bypassing stale
/// negative caches and retrying once after a short pause to absorb transient RPC stalls.
pub fn discover_live_antigravity_daemon_fresh() -> Option<AntigravityDaemonEndpoint> {
    if let Ok(guard) = daemon_endpoint_cache().read()
        && let Some((ts, Some(ref cached))) = *guard
        && ts.elapsed() < ENDPOINT_CACHE_TTL
    {
        return Some(cached.clone());
    }
    if let Some(ep) = probe_live_antigravity_daemon() {
        return Some(ep);
    }
    std::thread::sleep(FRESH_PROBE_RETRY_DELAY);
    probe_live_antigravity_daemon()
}

pub fn parse_live_trajectories_response(val: &Value) -> HashMap<String, LiveTrajectorySummary> {
    let mut out = HashMap::new();
    let Some(map) = val.get("trajectorySummaries").and_then(Value::as_object) else {
        return out;
    };
    let mut active_ancestors: Vec<String> = Vec::new();
    for (cid, item) in map {
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let step_count = item.get("stepCount").and_then(Value::as_u64).unwrap_or(0);
        let workspace_cwd = item
            .get("workspaces")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter().find_map(|w| {
                    w.get("workspaceFolderAbsoluteUri")
                        .and_then(Value::as_str)
                        .and_then(decode_file_uri_to_path)
                })
            });
        let status_upper = status.to_ascii_uppercase();
        let is_running = status_upper.contains("RUNNING") || status_upper.contains("WAITING");
        if is_running {
            for ptr in [
                "/trajectoryMetadata/parentConversationId",
                "/trajectoryMetadata/rootConversationId",
            ] {
                if let Some(anc) = item
                    .pointer(ptr)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != cid.as_str())
                {
                    active_ancestors.push(anc.to_owned());
                }
            }
        }
        out.insert(
            cid.clone(),
            LiveTrajectorySummary {
                status,
                step_count,
                workspace_cwd,
                is_running,
            },
        );
    }
    for anc in active_ancestors {
        if let Some(parent) = out.get_mut(&anc) {
            parent.is_running = true;
        }
    }
    out
}

/// Queries live trajectory statuses from a running Antigravity daemon (`None` when daemon is offline),
/// returning a shared `Arc` to avoid cloning the summary map on every poll tick.
pub fn query_all_cascade_trajectories_arc() -> Option<Arc<HashMap<String, LiveTrajectorySummary>>> {
    if let Ok(guard) = live_trajectories_cache().read()
        && let Some((ts, ref cached)) = *guard
        && ts.elapsed() < LIVE_TRAJECTORIES_TTL
    {
        return cached.clone();
    }

    let result = discover_live_antigravity_daemon().and_then(|ep| {
        let wire: AllTrajectoriesWire = match call_daemon_rpc_streaming(
            &ep,
            "GetAllCascadeTrajectories",
            &json!({}),
            DAEMON_QUERY_TIMEOUT,
        ) {
            Ok(wire) => wire,
            Err(CollectorError::Io { .. }) => {
                let fresh = probe_live_antigravity_daemon()?;
                call_daemon_rpc_streaming(
                    &fresh,
                    "GetAllCascadeTrajectories",
                    &json!({}),
                    DAEMON_QUERY_TIMEOUT,
                )
                .ok()?
            }
            Err(_) => return None,
        };
        let mut out = HashMap::with_capacity(wire.trajectory_summaries.len());
        let mut active_ancestors: Vec<String> = Vec::new();
        for (cid, item) in wire.trajectory_summaries {
            let workspace_cwd = item.workspaces.into_iter().find_map(|w| {
                w.workspace_folder_absolute_uri
                    .as_deref()
                    .and_then(decode_file_uri_to_path)
            });
            let status_upper = item.status.to_ascii_uppercase();
            let is_running = status_upper.contains("RUNNING") || status_upper.contains("WAITING");
            if is_running && let Some(meta) = item.trajectory_metadata {
                for anc in [meta.parent_conversation_id, meta.root_conversation_id]
                    .into_iter()
                    .flatten()
                {
                    let trimmed = anc.trim();
                    if !trimmed.is_empty() && trimmed != cid.as_str() {
                        active_ancestors.push(trimmed.to_owned());
                    }
                }
            }
            out.insert(
                cid,
                LiveTrajectorySummary {
                    status: item.status,
                    step_count: item.step_count,
                    workspace_cwd,
                    is_running,
                },
            );
        }
        for anc in active_ancestors {
            if let Some(parent) = out.get_mut(&anc) {
                parent.is_running = true;
            }
        }
        Some(Arc::new(out))
    });

    if let Ok(mut guard) = live_trajectories_cache().write() {
        *guard = Some((Instant::now(), result.clone()));
    }
    result
}

/// Queries live trajectory statuses from a running Antigravity daemon (`None` when daemon is offline).
pub fn query_all_cascade_trajectories() -> Option<HashMap<String, LiveTrajectorySummary>> {
    query_all_cascade_trajectories_arc().map(|arc| (*arc).clone())
}

pub fn extract_generator_metadata_model(val: &Value) -> Option<String> {
    let arr = val.get("generatorMetadata").and_then(Value::as_array)?;
    for entry in arr.iter().rev() {
        let candidates = [
            entry
                .pointer("/chatModel/modelName")
                .and_then(Value::as_str),
            entry.pointer("/chatModel/model").and_then(Value::as_str),
            entry
                .pointer("/chatModel/planModel")
                .and_then(Value::as_str),
        ];
        for raw in candidates.into_iter().flatten() {
            if let Some(resolved) = resolve_antigravity_model_reference(raw) {
                return Some(resolved);
            }
        }
    }
    None
}

/// Queries `GetCascadeTrajectoryGeneratorMetadata` for exact per-conversation model attribution,
/// memoized by `(cascade_id, step_count_hint)` so unchanged sessions incur zero RPC overhead.
pub fn query_trajectory_model(cascade_id: &str, step_count_hint: u64) -> Option<String> {
    let raw_id = cascade_id
        .strip_prefix("antigravity_")
        .unwrap_or(cascade_id)
        .trim();
    if raw_id.is_empty() {
        return None;
    }
    if let Ok(guard) = trajectory_model_cache().read()
        && let Some((cached_steps, cached_model)) = guard.get(raw_id)
        && ((step_count_hint > 0 && *cached_steps == step_count_hint)
            || (step_count_hint == 0 && cached_model.is_some()))
    {
        return cached_model.clone();
    }

    let ep = discover_live_antigravity_daemon()?;
    let wire: GeneratorMetadataWire = call_daemon_rpc_streaming(
        &ep,
        "GetCascadeTrajectoryGeneratorMetadata",
        &json!({ "cascadeId": raw_id }),
        DAEMON_QUERY_TIMEOUT,
    )
    .ok()?;
    let live_catalog = super::discover_live_antigravity_models();
    let mut model = None;
    let mut saw_unresolved_placeholder = false;
    'outer: for entry in wire.generator_metadata.iter().rev() {
        let Some(cm) = entry.chat_model.as_ref() else {
            continue;
        };
        for raw in [
            cm.model_name.as_deref(),
            cm.model.as_deref(),
            cm.plan_model.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(resolved) = super::resolve_model_in_catalog(raw, live_catalog.as_ref()) {
                model = Some(resolved);
                break 'outer;
            }
            if super::config::is_model_placeholder(raw.trim()) {
                saw_unresolved_placeholder = true;
            }
        }
    }
    // Only skip negative caching when a placeholder could not be resolved because
    // the live model catalog was unavailable; once loaded, retired/unknown placeholders
    // must cache `None` so unchanged histories do not storm daemon RPCs every scan.
    let skip_negative = live_catalog.is_none() && saw_unresolved_placeholder;
    let cacheable = model.is_some() || (step_count_hint > 0 && !skip_negative);
    if cacheable && let Ok(mut guard) = trajectory_model_cache().write() {
        guard.insert(raw_id.to_owned(), (step_count_hint, model.clone()));
    }
    model
}
