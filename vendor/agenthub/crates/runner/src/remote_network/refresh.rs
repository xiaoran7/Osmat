use super::*;

pub(crate) const TELEMETRY_REPUBLISH_INTERVAL: Duration = Duration::from_secs(120);

/// Hard contract ceiling on `ready.workspaces` / `ready.workspace_labels`.
const MAX_READY_WORKSPACES: usize = 512;

pub(crate) fn sanitize_remote_discovery(mut discovery: Option<Value>) -> Option<Value> {
    if let Some(candidates) = discovery
        .as_mut()
        .and_then(|value| value.get_mut("candidates"))
        .and_then(Value::as_array_mut)
    {
        for candidate in candidates {
            if let Some(path) = candidate.get("workspace_path").and_then(Value::as_str) {
                candidate["workspace_path"] = json!(crate::privacy::workspace_id_for_path(path));
            }
        }
    }
    discovery
}

/// Builds the `ready` frame the Gateway stores as the authoritative session set.
///
/// The other half of this contract is `packages/contracts/src/remote.ts`
/// (`parseRemoteReady`), which enforces the same allowlist on the Gateway
/// side. Any change here has to land there too.
pub(crate) fn remote_ready_payload<T: NativeTransport>(
    durable: &DurableHost<T>,
    codex_binary: Option<&std::path::Path>,
    models: Option<&Value>,
    discovery: Option<&Value>,
    device_name: &crate::device_name::DeviceNameSource,
) -> Value {
    let (plugins_view, _) = crate::plugins::list_local_plugins_view_cached();
    remote_ready_payload_with_plugins(
        durable,
        codex_binary,
        models,
        discovery,
        device_name,
        &plugins_view,
    )
}

pub(crate) fn remote_ready_payload_with_plugins<T: NativeTransport>(
    durable: &DurableHost<T>,
    codex_binary: Option<&std::path::Path>,
    models: Option<&Value>,
    discovery: Option<&Value>,
    device_name: &crate::device_name::DeviceNameSource,
    plugins_view: &[crate::plugins::PluginView],
) -> Value {
    let mut workspace_labels = std::collections::BTreeMap::<String, String>::new();
    let mut workspaces = Vec::new();
    let mut seen_ws = std::collections::HashSet::<String>::new();
    for path in durable.host.workspaces() {
        if workspaces.len() >= MAX_READY_WORKSPACES {
            break;
        }
        let raw = path.to_string_lossy();
        let ws_id = crate::privacy::workspace_id_for_path(&raw);
        if seen_ws.insert(ws_id.clone()) {
            let display = truncate_utf16(
                &crate::privacy::workspace_display_path(&raw),
                MAX_WORKSPACE_LABEL_UTF16,
            );
            if !display.is_empty() {
                workspace_labels.insert(ws_id.clone(), display);
            }
            workspaces.push(ws_id);
        }
    }
    let mut discovered_keys: Vec<(&String, &PathBuf)> = durable
        .host
        .discovered_workspaces()
        .iter()
        .filter(|(key, _)| key.starts_with("ws-"))
        .collect();
    discovered_keys.sort_by_key(|(a, _)| *a);
    for (key, path) in discovered_keys {
        if workspaces.len() >= MAX_READY_WORKSPACES {
            break;
        }
        if seen_ws.insert(key.clone()) {
            let display = truncate_utf16(
                &crate::privacy::workspace_display_path(&path.to_string_lossy()),
                MAX_WORKSPACE_LABEL_UTF16,
            );
            if !display.is_empty() {
                workspace_labels.entry(key.to_owned()).or_insert(display);
            }
            workspaces.push(key.to_owned());
        }
    }
    let sessions = durable
        .host
        .sessions()
        .into_iter()
        .map(|session| {
            json!({
                "hub_session_id": session.hub_session_id,
                "provider_session_id": session.provider_session_id,
                "workspace_path": crate::privacy::workspace_id_for_path(
                    &session.workspace_path.to_string_lossy(),
                ),
                "host_generation": durable.host.generation(),
                "control_connected": session.control_connected,
                "execution_state": session.execution_state,
                "current_turn_id": session.current_turn_id,
            })
        })
        .collect::<Vec<_>>();
    let compatible_plugins: Vec<crate::plugins::PluginView> = plugins_view
        .iter()
        .filter(|v| crate::plugins::is_valid_plugin_category(&v.category))
        .cloned()
        .collect();
    let plugins_json: Vec<Value> = compatible_plugins
        .iter()
        .filter_map(|v| serde_json::to_value(v).ok())
        .collect();
    let available_agents = probe_available_agents(codex_binary, &compatible_plugins);
    let mut payload = json!({
        "type": "ready",
        "provider": "codex_app_server",
        "host_generation": durable.host.generation(),
        "device_name": device_name.resolve(),
        "runner_version": env!("CARGO_PKG_VERSION"),
        "workspaces": workspaces,
        "workspace_labels": workspace_labels,
        "sessions": sessions,
        "models": models,
        "discovery": discovery,
        "plugins": plugins_json,
        "available_agents": available_agents,
        "pending_approvals": durable.host.pending_approvals(),
        "attach_running": false,
    });
    crate::privacy::sanitize_workspace_paths_in_json(&mut payload);
    clamp_ready_payload_limits(&mut payload);
    payload
}

/// Canonicalizes `discovery` to structural session fields only (id, provider,
/// workspace_path, title, model, resumable, execution_state, subagent ids/kinds),
/// omitting rapidly-changing token counts and activity timestamps so idle
/// background IDE sessions do not enqueue 680 KB `ready` snapshots every 5 s.
pub(crate) fn structural_discovery_fingerprint(discovery: Option<&Value>) -> Option<[u8; 32]> {
    let val = discovery?;
    let entries = val
        .get("candidates")
        .or_else(|| val.get("sessions"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut normalized: Vec<_> = entries
        .iter()
        .map(|entry| {
            let mut subagents: Vec<_> = entry["subagents"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|sub| {
                    Some((
                        sub["id"].as_str()?.trim(),
                        sub["kind"].as_str().unwrap_or_default().trim(),
                        sub["execution_state"].as_str().unwrap_or_default().trim(),
                    ))
                })
                .collect();
            subagents.sort_unstable();
            (
                entry
                    .get("provider_session_id")
                    .or_else(|| entry.get("session_id"))
                    .unwrap_or(&entry["id"]),
                &entry["provider"],
                entry.get("workspace_path").unwrap_or(&entry["cwd"]),
                entry.get("title").unwrap_or(&entry["name"]),
                &entry["model"],
                &entry["resumable"],
                entry
                    .get("execution_state")
                    .or_else(|| entry.pointer("/status/type"))
                    .unwrap_or(&entry["status"]),
                subagents,
            )
        })
        .collect();
    normalized.sort_by_key(|entry| entry.0.as_str().unwrap_or_default());
    Some(crate::collectors::json_sha256(&normalized))
}

const CODEC_RAW: u8 = 0;
const CODEC_ZSTD: u8 = 1;

/// Compact zstd-compressed snapshot cache for large `ready` payloads
/// (`models` / `discovery`) with precomputed content and structural hashes.
///
/// Keeps resident memory at ~20-40 KiB instead of holding multi-MB
/// `serde_json::Value` DOM trees permanently in the runner event loop.
/// Stores a 1-byte codec header so zstd failure falls back cleanly to raw JSON
/// rather than corrupting the cached payload into `None`.
pub(crate) struct CompressedJsonCache {
    encoded: Vec<u8>,
    pub(crate) content_hash: [u8; 32],
    pub(crate) structural_hash: Option<[u8; 32]>,
}

impl CompressedJsonCache {
    pub(crate) fn from_value(value: &Value, compute_structural: bool) -> Self {
        let content_hash = crate::collectors::json_sha256(value);
        let structural_hash = if compute_structural {
            structural_discovery_fingerprint(Some(value))
        } else {
            None
        };
        let encoded = match serde_json::to_vec(value) {
            Ok(bytes) => match zstd::encode_all(bytes.as_slice(), 1) {
                Ok(zst) => {
                    let mut out = Vec::with_capacity(zst.len() + 1);
                    out.push(CODEC_ZSTD);
                    out.extend_from_slice(&zst);
                    out
                }
                Err(_) => {
                    let mut out = Vec::with_capacity(bytes.len() + 1);
                    out.push(CODEC_RAW);
                    out.extend_from_slice(&bytes);
                    out
                }
            },
            Err(_) => Vec::new(),
        };
        Self {
            encoded,
            content_hash,
            structural_hash,
        }
    }

    pub(crate) fn inflate(&self) -> Option<Value> {
        let (&tag, body) = self.encoded.split_first()?;
        match tag {
            CODEC_ZSTD => {
                let raw = zstd::decode_all(body).ok()?;
                serde_json::from_slice(&raw).ok()
            }
            CODEC_RAW => serde_json::from_slice(body).ok(),
            _ => None,
        }
    }
}

pub(crate) struct ReadyPublishDecision {
    pub publish: bool,
    pub next_models_hash: Option<[u8; 32]>,
    pub next_discovery_hash: Option<[u8; 32]>,
    pub next_structural_hash: Option<[u8; 32]>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn evaluate_ready_publish_hashes(
    next_models_hash: Option<[u8; 32]>,
    next_discovery_hash: Option<[u8; 32]>,
    next_structural_hash: Option<[u8; 32]>,
    next_agents_hash: Option<[u8; 32]>,
    published_models: &Option<[u8; 32]>,
    published_discovery: &Option<[u8; 32]>,
    published_structural: &Option<[u8; 32]>,
    published_agents: &Option<[u8; 32]>,
    last_ready_publish: Instant,
) -> ReadyPublishDecision {
    let models_changed = &next_models_hash != published_models;
    let structural_changed = &next_structural_hash != published_structural;
    let agents_changed = &next_agents_hash != published_agents;
    let telemetry_changed = &next_discovery_hash != published_discovery;
    let telemetry_due =
        telemetry_changed && last_ready_publish.elapsed() >= TELEMETRY_REPUBLISH_INTERVAL;

    ReadyPublishDecision {
        publish: models_changed || structural_changed || agents_changed || telemetry_due,
        next_models_hash,
        next_discovery_hash,
        next_structural_hash,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_fingerprint_canonicalizes_aliases_and_subagent_order() {
        let first = json!({"candidates": [
            {"provider_session_id":"b", "workspace_path":"ws", "title":"title", "execution_state":"idle"},
            {"provider_session_id":"a", "subagents":[{"id":"x","kind":"agent"},{"id":"y"}]}
        ]});
        let mut alternate = json!({"sessions": [
            {"id":"a", "subagents":[{"id":" y "},{"id":"x","kind":"agent"}]},
            {"session_id":"b", "cwd":"ws", "name":"title", "status":{"type":"idle"}}
        ]});
        let fingerprint = structural_discovery_fingerprint(Some(&first));
        assert_eq!(
            fingerprint,
            structural_discovery_fingerprint(Some(&alternate))
        );
        alternate["sessions"][0]["subagents"][1]["execution_state"] = json!("running");
        assert_ne!(
            fingerprint,
            structural_discovery_fingerprint(Some(&alternate))
        );
    }

    #[test]
    fn volatile_token_and_timestamp_bumps_do_not_change_structural_fingerprint() {
        let a = json!({
            "candidates": [
                {
                    "provider_session_id": "antigravity_1",
                    "provider": "antigravity",
                    "workspace_path": "ws-1",
                    "title": "Fix bug",
                    "model": "gemini-3-pro-high",
                    "resumable": true,
                    "execution_state": "idle",
                    "total_tokens": 100,
                    "last_activity_at_ms": 1_700_000_001_i64
                }
            ]
        });
        let b = json!({
            "candidates": [
                {
                    "provider_session_id": "antigravity_1",
                    "provider": "antigravity",
                    "workspace_path": "ws-1",
                    "title": "Fix bug",
                    "model": "gemini-3-pro-high",
                    "resumable": true,
                    "execution_state": "idle",
                    "total_tokens": 999_999,
                    "last_activity_at_ms": 1_700_000_999_i64
                }
            ]
        });
        let c = json!({
            "candidates": [
                {
                    "provider_session_id": "antigravity_1",
                    "provider": "antigravity",
                    "workspace_path": "ws-1",
                    "title": "Renamed title",
                    "model": "gemini-3-pro-high",
                    "resumable": true,
                    "execution_state": "idle",
                    "total_tokens": 999_999,
                    "last_activity_at_ms": 1_700_000_999_i64
                }
            ]
        });

        assert_eq!(
            structural_discovery_fingerprint(Some(&a)),
            structural_discovery_fingerprint(Some(&b))
        );
        assert_ne!(
            structural_discovery_fingerprint(Some(&a)),
            structural_discovery_fingerprint(Some(&c))
        );
    }

    #[test]
    fn compressed_json_cache_round_trips_and_evaluates_hashes() {
        let sample = json!({
            "candidates": [
                {
                    "provider_session_id": "claude_abc",
                    "provider": "claude_code",
                    "workspace_path": "ws-1",
                    "title": "Test",
                    "total_tokens": 123
                }
            ]
        });
        let cached = CompressedJsonCache::from_value(&sample, true);
        assert_eq!(cached.inflate(), Some(sample.clone()));
        assert_eq!(cached.content_hash, crate::collectors::json_sha256(&sample));
        assert_eq!(
            cached.structural_hash,
            structural_discovery_fingerprint(Some(&sample))
        );

        let same = evaluate_ready_publish_hashes(
            Some(cached.content_hash),
            Some(cached.content_hash),
            cached.structural_hash,
            None,
            &Some(cached.content_hash),
            &Some(cached.content_hash),
            &cached.structural_hash,
            &None,
            Instant::now(),
        );
        assert!(!same.publish);
    }

    #[test]
    fn remote_ready_payload_with_plugins_includes_runner_version() {
        #[derive(Default)]
        struct NoopTransport;
        impl NativeTransport for NoopTransport {
            fn request(
                &mut self,
                _method: &str,
                _params: Value,
            ) -> Result<Value, crate::remote_host::NativeError> {
                Ok(json!({}))
            }
            fn respond(
                &mut self,
                _id: Value,
                _result: Value,
            ) -> Result<(), crate::remote_host::NativeError> {
                Ok(())
            }
            fn drain(&mut self) -> Result<Vec<Value>, crate::remote_host::NativeError> {
                Ok(Vec::new())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let host = NativeSessionHost::new(NoopTransport, vec![dir.path().into()]).unwrap();
        let journal = RemoteJournal::open(dir.path().join("remote.db")).unwrap();
        let durable = DurableHost::new(host, journal).unwrap();
        let device_name =
            crate::device_name::DeviceNameSource::new(Some("TestMachine".to_owned()), None);
        let payload =
            remote_ready_payload_with_plugins(&durable, None, None, None, &device_name, &[]);
        assert_eq!(
            payload.get("runner_version").and_then(Value::as_str),
            Some(env!("CARGO_PKG_VERSION"))
        );
    }
}
