use super::antigravity_preview::AntigravityPreview;
use super::claude_tool_normalize::maybe_emit_mirror_status_event;
use super::*;
use crate::conversation::TranscriptFileFingerprint;

const MIRROR_CALM_INTERVAL: Duration = Duration::from_secs(30);
const MIRROR_ACTIVE_INTERVAL: Duration = Duration::from_secs(2);
const MIRROR_ACTIVE_WINDOW: Duration = Duration::from_secs(15);
const MIRROR_ANTIGRAVITY_SNAPSHOT_COOLDOWN: Duration = Duration::from_secs(15);
const MIRROR_LARGE_SNAPSHOT_COOLDOWN: Duration = Duration::from_secs(10);
const MIRROR_SMALL_SNAPSHOT_COOLDOWN: Duration = Duration::from_secs(4);
const MIRROR_LARGE_SNAPSHOT_ITEMS: usize = 32;
const MIRROR_LOCAL_TURN_COOLDOWN: Duration = Duration::from_millis(1_200);
const MIRROR_MISSING_BASE_INTERVAL: Duration = Duration::from_secs(10);
const MIRROR_MISSING_MAX_INTERVAL: Duration = Duration::from_secs(300);
const MAX_MIRROR_CHECKS_PER_POLL: usize = 4;

#[derive(Debug, Clone)]
struct MirrorEntry {
    file_fingerprints: Vec<TranscriptFileFingerprint>,
    last_items_hash: Option<[u8; 32]>,
    baseline_seeded: bool,
    last_usage: Option<(u64, Option<u64>)>,
    missing_streak: u32,
    last_missing_fs_seq: u64,
    last_fs_seq: u64,
    next_check_at: Instant,
    active_until: Option<Instant>,
    snapshot_cooldown_until: Option<Instant>,
    last_running: Option<bool>,
}

/// Mirrors live on-disk transcript updates from native desktop sessions
/// (Codex Desktop/CLI, Claude Code, Antigravity, ACP plugins) to connected
/// remote viewers without seizing exclusive write control (`TakeControl`).
///
/// File `(len, mtime)` fingerprints are retained directly per session (and
/// persisted across warm restarts via `session_meta.db`) so idle sessions only
/// pay O(1) `stat()` calls even after `conversation_cache()` TTL expires, with
/// per-entry provider watcher watermarks and bounded per-poll disk parse work.
#[derive(Debug, Default)]
pub(crate) struct LiveTranscriptMirror {
    entries: HashMap<String, MirrorEntry>,
    antigravity: AntigravityPreview,
}

impl LiveTranscriptMirror {
    pub(crate) fn seed_from_items(
        &mut self,
        hub_session_id: &str,
        items: &[Value],
        usage: Option<(u64, Option<u64>)>,
        now: Instant,
    ) {
        self.antigravity.forget(hub_session_id);
        let items_hash = crate::collectors::json_sha256(&Value::Array(items.to_vec()));
        self.entries.insert(
            hub_session_id.to_owned(),
            MirrorEntry {
                file_fingerprints: Vec::new(),
                last_items_hash: Some(items_hash),
                baseline_seeded: true,
                last_usage: usage,
                missing_streak: 0,
                last_missing_fs_seq: 0,
                last_fs_seq: 0,
                next_check_at: now + MIRROR_CALM_INTERVAL,
                active_until: None,
                snapshot_cooldown_until: None,
                last_running: None,
            },
        );
    }

    /// Seeds restored sessions with the last `history/snapshot` hash persisted
    /// before Runner restarted so transcript progress that landed during downtime
    /// is emitted immediately on the first poll instead of silently absorbed.
    pub(crate) fn seed_persisted_hashes(
        &mut self,
        hashes: HashMap<String, [u8; 32]>,
        now: Instant,
    ) {
        let mut saved_fps = crate::collectors::meta_disk_cache::load_mirror_fingerprints();
        for (hub_id, items_hash) in hashes {
            // Only reuse persisted fingerprints when they match the exact `items_hash`
            // committed to `remote_journal.db`, preventing split-brain missed replies.
            let file_fingerprints = saved_fps
                .remove(&hub_id)
                .and_then(|(saved_hash, fps)| (saved_hash == items_hash).then_some(fps))
                .unwrap_or_default();
            self.entries.insert(
                hub_id,
                MirrorEntry {
                    file_fingerprints,
                    last_items_hash: Some(items_hash),
                    baseline_seeded: true,
                    last_usage: None,
                    missing_streak: 0,
                    last_missing_fs_seq: 0,
                    last_fs_seq: 0,
                    next_check_at: now,
                    active_until: None,
                    snapshot_cooldown_until: None,
                    last_running: None,
                },
            );
        }
        if saved_fps.len() >= 32 {
            let stale: Vec<String> = saved_fps.into_keys().collect();
            crate::collectors::meta_disk_cache::delete_meta_keys(
                crate::collectors::meta_disk_cache::KIND_MIRROR_FINGERPRINTS,
                &stale,
            );
        }
    }

    pub(crate) fn remove_session(&mut self, hub_session_id: &str) {
        self.entries.remove(hub_session_id);
        self.antigravity.forget(hub_session_id);
    }

    pub(crate) fn defer_after_local_turn(&mut self, hub_session_id: &str, now: Instant) {
        self.antigravity.forget(hub_session_id);
        let entry = self
            .entries
            .entry(hub_session_id.to_owned())
            .or_insert(MirrorEntry {
                file_fingerprints: Vec::new(),
                last_items_hash: None,
                baseline_seeded: false,
                last_usage: None,
                missing_streak: 0,
                last_missing_fs_seq: 0,
                last_fs_seq: 0,
                next_check_at: now + MIRROR_LOCAL_TURN_COOLDOWN,
                active_until: None,
                snapshot_cooldown_until: None,
                last_running: None,
            });
        // Re-check the on-disk transcript after cooldown so any tail reply or
        // background-task update missed by live streaming reconciles cleanly via
        // one idempotent history/snapshot.
        entry.file_fingerprints.clear();
        entry.missing_streak = 0;
        entry.snapshot_cooldown_until = None;
        entry.next_check_at = now + MIRROR_LOCAL_TURN_COOLDOWN;
    }

    pub(crate) fn poll_sessions(
        &mut self,
        home: &Path,
        generation: &str,
        sessions: &HashMap<String, SessionBinding>,
        now: Instant,
    ) -> Vec<HostEvent> {
        self.entries
            .retain(|hub_id, _| sessions.contains_key(hub_id));
        let cur_claude = crate::live_watcher::fs_change_seq_claude();
        let cur_codex = crate::live_watcher::fs_change_seq_codex();
        let cur_ag = crate::live_watcher::fs_change_seq_antigravity();

        let mut emitted = Vec::new();
        let mut dirty_fingerprints: Vec<(String, [u8; 32], Vec<TranscriptFileFingerprint>)> =
            Vec::new();
        let mut disk_parses = 0usize;
        let mut hit_parse_budget = false;

        for (hub_id, binding) in sessions {
            if disk_parses >= MAX_MIRROR_CHECKS_PER_POLL {
                hit_parse_budget = true;
                break;
            }
            // Never mirror while Runner itself owns an active turn or is releasing control.
            // Detached read-only previews (`!control_connected`) MUST keep mirroring even
            // while the desktop agent reports `Running`.
            if binding.current_turn_id.is_some()
                || binding.execution_state == ExecutionState::ReleasingControl
                || (binding.control_connected
                    && matches!(
                        binding.execution_state,
                        ExecutionState::Running
                            | ExecutionState::AwaitingPermission
                            | ExecutionState::AwaitingInput
                    ))
            {
                continue;
            }

            let provider = provider_for_session_id(&binding.provider_session_id);
            // Only file-backed native providers with O(1) stat fingerprints may run on
            // the synchronous main-loop mirror tick. Plugin/ACP providers have no
            // file fingerprints and would spawn subprocesses repeatedly.
            if matches!(provider, AgentType::Plugin(_)) {
                continue;
            }
            if matches!(provider, AgentType::Codex)
                && !super::session_control::is_codex_thread_id(&binding.provider_session_id)
            {
                continue;
            }

            let provider_fs_seq = match provider {
                AgentType::ClaudeCode | AgentType::ClaudeDesktop => cur_claude,
                AgentType::Codex => cur_codex,
                AgentType::Antigravity => cur_ag,
                _ => 0,
            };

            let entry = self
                .entries
                .entry(hub_id.clone())
                .or_insert_with(|| MirrorEntry {
                    file_fingerprints: Vec::new(),
                    last_items_hash: None,
                    baseline_seeded: false,
                    last_usage: None,
                    missing_streak: 0,
                    last_missing_fs_seq: 0,
                    last_fs_seq: 0,
                    next_check_at: now,
                    active_until: None,
                    snapshot_cooldown_until: None,
                    last_running: None,
                });

            // After emitting a full `history/snapshot`, enforce a cooldown before
            // re-parsing disk and emitting another full snapshot so active bursts
            // (especially Antigravity full-file transcripts) do not flood remote.db/SSE.
            if entry
                .snapshot_cooldown_until
                .is_some_and(|until| now < until)
            {
                continue;
            }
            if entry.snapshot_cooldown_until.is_some() {
                entry.snapshot_cooldown_until = None;
            }

            let provider_fs_triggered = provider_fs_seq > 0 && provider_fs_seq != entry.last_fs_seq;
            if entry.missing_streak > 0
                && !provider_fs_triggered
                && provider_fs_seq > 0
                && entry.last_missing_fs_seq == provider_fs_seq
                && now < entry.next_check_at
            {
                continue;
            }
            if !provider_fs_triggered && now < entry.next_check_at {
                continue;
            }
            entry.last_fs_seq = provider_fs_seq;

            let changed = crate::conversation::load_session_conversation_if_changed(
                home,
                provider.clone(),
                &binding.provider_session_id,
                Some(&binding.workspace_path),
                &entry.file_fingerprints,
            );

            let mut pushed_update = false;
            let mut pushed_item_count = 0usize;
            if let Some((fresh_fingerprints, items)) = changed {
                disk_parses += 1;
                let mut fp_changed = false;
                if fresh_fingerprints.is_empty() && items.is_empty() {
                    entry.missing_streak = entry.missing_streak.saturating_add(1);
                    entry.last_missing_fs_seq = provider_fs_seq;
                } else {
                    entry.missing_streak = 0;
                    fp_changed = entry.file_fingerprints != fresh_fingerprints
                        && !fresh_fingerprints.is_empty();
                    entry.file_fingerprints = fresh_fingerprints;
                }
                if !items.is_empty() {
                    let items_hash = crate::collectors::json_sha256(&Value::Array(items.clone()));
                    let content_changed = entry.last_items_hash != Some(items_hash);
                    let was_seeded = entry.baseline_seeded;
                    entry.last_items_hash = Some(items_hash);
                    entry.baseline_seeded = true;
                    if was_seeded && content_changed {
                        pushed_item_count = items.len();
                        if matches!(provider, AgentType::Antigravity) {
                            self.antigravity.forget(hub_id);
                        }
                        // Keep `binding: None` so mirrored transcript updates
                        // stream directly to open session views without triggering
                        // global `/v3/remote/sessions` list reloads.
                        emitted.push(HostEvent {
                            event_id: uuid::Uuid::new_v4().to_string(),
                            host_generation: generation.to_owned(),
                            binding: None,
                            hub_session_id: Some(hub_id.clone()),
                            provider_session_id: Some(binding.provider_session_id.clone()),
                            kind: "history/snapshot".to_owned(),
                            raw: json!({
                                "method": "history/snapshot",
                                "params": {
                                    "items": items,
                                    "mirrored": true
                                }
                            }),
                            approval_id: None,
                            approval: None,
                            question_id: None,
                            question: None,
                        });
                        pushed_update = true;
                    }
                    // Persist fingerprints only when `items_hash` matches what is already
                    // committed to `remote_journal.db` (i.e. unchanged baseline or seeded
                    // without an uncommitted snapshot); freshly emitted snapshots will
                    // persist once committed or reconcile safely on restart.
                    if fp_changed && was_seeded && !content_changed {
                        dirty_fingerprints.push((
                            hub_id.clone(),
                            items_hash,
                            entry.file_fingerprints.clone(),
                        ));
                    }
                } else if fp_changed
                    && entry.baseline_seeded
                    && let Some(hash) = entry.last_items_hash
                {
                    dirty_fingerprints.push((
                        hub_id.clone(),
                        hash,
                        entry.file_fingerprints.clone(),
                    ));
                }
            } else {
                // Unchanged sessions must not consume the disk-parse budget.
                entry.next_check_at = if entry.active_until.is_some_and(|until| now < until) {
                    now + MIRROR_ACTIVE_INTERVAL
                } else {
                    entry.active_until = None;
                    now + MIRROR_CALM_INTERVAL
                };
                continue;
            }

            let primary = if provider == AgentType::Codex {
                entry
                    .file_fingerprints
                    .iter()
                    .max_by_key(|(_, _, modified)| *modified)
            } else {
                entry.file_fingerprints.first()
            };
            if !binding.control_connected
                && let Some((primary_path, _, _)) = primary
                && let Some(evt) = maybe_emit_mirror_status_event(
                    generation,
                    hub_id,
                    binding,
                    &provider,
                    primary_path,
                    &mut entry.last_running,
                )
            {
                emitted.push(evt);
            }

            if pushed_update {
                let snapshot_cooldown = if matches!(provider, AgentType::Antigravity) {
                    MIRROR_ANTIGRAVITY_SNAPSHOT_COOLDOWN
                } else if pushed_item_count >= MIRROR_LARGE_SNAPSHOT_ITEMS {
                    MIRROR_LARGE_SNAPSHOT_COOLDOWN
                } else {
                    MIRROR_SMALL_SNAPSHOT_COOLDOWN
                };
                if let Some(usage) = crate::collectors::lookup_session_context_usage(
                    home,
                    provider,
                    &binding.provider_session_id,
                    Some(&binding.workspace_path),
                ) {
                    let pair = (usage.used, usage.window);
                    if entry.last_usage != Some(pair) {
                        entry.last_usage = Some(pair);
                        emitted.push(HostEvent {
                            event_id: uuid::Uuid::new_v4().to_string(),
                            host_generation: generation.to_owned(),
                            binding: None,
                            hub_session_id: Some(hub_id.clone()),
                            provider_session_id: Some(binding.provider_session_id.clone()),
                            kind: "thread/tokenUsage/updated".to_owned(),
                            raw: json!({
                                "method": "thread/tokenUsage/updated",
                                "params": {
                                    "threadId": binding.provider_session_id,
                                    "tokenUsage": {
                                        "used": usage.used,
                                        "last": {"inputTokens": usage.used},
                                        "window": usage.window,
                                        "modelContextWindow": usage.window
                                    }
                                }
                            }),
                            approval_id: None,
                            approval: None,
                            question_id: None,
                            question: None,
                        });
                    }
                }
                entry.snapshot_cooldown_until = Some(now + snapshot_cooldown);
                entry.active_until = Some(now + MIRROR_ACTIVE_WINDOW.max(snapshot_cooldown));
                entry.next_check_at = now + snapshot_cooldown;
            } else if entry.missing_streak > 0 {
                let backoff = if provider_fs_seq > 0 {
                    // Under an active OS watcher, a missing transcript stays missing until
                    // provider_fs_seq advances (bounded by a 300s safety ceiling).
                    MIRROR_MISSING_MAX_INTERVAL
                } else {
                    let shift = entry.missing_streak.saturating_sub(1).min(5);
                    MIRROR_MISSING_BASE_INTERVAL
                        .saturating_mul(1u32 << shift)
                        .min(MIRROR_MISSING_MAX_INTERVAL)
                };
                entry.active_until = None;
                entry.next_check_at = now + backoff;
            } else {
                let in_active_window = entry.active_until.is_some_and(|until| now < until);
                entry.next_check_at = if in_active_window {
                    now + MIRROR_ACTIVE_INTERVAL
                } else {
                    entry.active_until = None;
                    now + MIRROR_CALM_INTERVAL
                };
            }
        }

        if hit_parse_budget {
            crate::remote_host::wake::notify();
        }
        if !dirty_fingerprints.is_empty() {
            crate::collectors::meta_disk_cache::save_mirror_fingerprints(&dirty_fingerprints);
        }
        if !cfg!(test) {
            emitted.extend(self.antigravity.poll(generation, sessions, now));
        }
        emitted
    }
}

pub(crate) fn provider_for_session_id(id: &str) -> AgentType {
    if id.starts_with("claude_") {
        AgentType::ClaudeCode
    } else if id.starts_with("antigravity_") {
        AgentType::Antigravity
    } else if id.starts_with("acp_") {
        AgentType::Plugin("acp".to_string())
    } else if let Some(plugin) = crate::plugins::find_enabled_plugin_for_session(id) {
        AgentType::Plugin(plugin.id)
    } else {
        AgentType::Codex
    }
}

#[cfg(test)]
#[path = "live_mirror_tests.rs"]
mod tests;
