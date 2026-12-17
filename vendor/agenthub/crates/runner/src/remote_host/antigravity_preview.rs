use super::*;
use crate::collectors::antigravity::{
    PreviewStepWire, discover_antigravity_homes, discover_live_antigravity_daemon,
    fetch_preview_steps_from, has_active_child_cascade, is_terminal_cascade_status,
    query_all_cascade_trajectories_arc, query_trajectory_status_detail,
    resolve_brain_session_transcript,
};
use crate::conversation::antigravity::{clean_antigravity_user_text, last_antigravity_disk_step};
use std::{
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
};

const ACTIVE_INTERVAL: Duration = Duration::from_millis(1_000);
const ACTIVE_STEP_ADVANCE_INTERVAL: Duration = Duration::from_millis(350);
const BG_WAIT_INTERVAL: Duration = Duration::from_secs(2);
const MAX_CONCURRENT_PREVIEWS: usize = 2;
const SUMMARY_POLL_INTERVAL: Duration = Duration::from_secs(3);
const SUMMARY_IDLE_POLL_INTERVAL: Duration = Duration::from_secs(15);
const UNAVAILABLE_INTERVAL: Duration = Duration::from_secs(10);
const INITIAL_STEP_WINDOW: u64 = 12;
const INCREMENTAL_STEP_WINDOW: u64 = 8;
const STREAMING_TAIL_STEPS: u64 = 2;
const TEXT_LIMIT: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct TextDigest {
    len: usize,
    hash: [u8; 32],
}

impl TextDigest {
    fn of(text: &str) -> Self {
        Self {
            len: text.len(),
            hash: Sha256::digest(text).into(),
        }
    }
}

#[derive(Debug)]
struct PreviewItem {
    id: String,
    kind: &'static str,
    text: String,
}

#[derive(Debug)]
struct Sample {
    active: bool,
    generating: bool,
    bg_waiting: bool,
    step_count: u64,
    items: Vec<PreviewItem>,
}

#[derive(Debug)]
struct InFlight {
    hub_id: String,
    native_id: String,
    stale: bool,
    result: Receiver<Option<Sample>>,
}

#[derive(Debug)]
struct Preview {
    next_check: Instant,
    active: bool,
    generating: bool,
    bg_waiting: bool,
    last_step_count: u64,
    last_fetched_step: Option<u64>,
    sent: HashMap<String, TextDigest>,
}

#[derive(Debug, Default)]
pub(super) struct AntigravityPreview {
    previews: HashMap<String, Preview>,
    inflight: HashMap<String, InFlight>,
    next_summary_poll: Option<Instant>,
}

impl AntigravityPreview {
    pub(super) fn forget(&mut self, hub_id: &str) {
        self.previews.remove(hub_id);
        self.next_summary_poll = None;
        if let Some(job) = self.inflight.get_mut(hub_id) {
            job.stale = true;
        }
    }

    pub(super) fn poll(
        &mut self,
        generation: &str,
        sessions: &HashMap<String, SessionBinding>,
        now: Instant,
    ) -> Vec<HostEvent> {
        let mut events = Vec::new();
        self.previews
            .retain(|hub_id, _| sessions.get(hub_id).is_some_and(can_preview));

        let inflight_keys: Vec<String> = self.inflight.keys().cloned().collect();
        for key in inflight_keys {
            let completed = match self.inflight.get_mut(&key) {
                Some(job) => match job.result.try_recv() {
                    Ok(sample) => Some(sample),
                    Err(TryRecvError::Empty) => None,
                    Err(TryRecvError::Disconnected) => Some(None),
                },
                None => None,
            };
            let Some(sample) = completed else {
                continue;
            };
            let Some(job) = self.inflight.remove(&key) else {
                continue;
            };
            if !job.stale
                && let Some(binding) = sessions.get(&job.hub_id)
                && can_preview(binding)
                && binding.provider_session_id == job.native_id
                && let Some(preview) = self.previews.get_mut(&job.hub_id)
            {
                let interval = match sample {
                    Some(sample) => {
                        let next_fetched = preview
                            .last_fetched_step
                            .unwrap_or(0)
                            .max(sample.step_count);
                        let step_advanced = preview.last_fetched_step != Some(next_fetched);
                        preview.active = sample.active;
                        preview.generating = sample.generating;
                        preview.bg_waiting = sample.bg_waiting;
                        preview.last_step_count = next_fetched;
                        preview.last_fetched_step = Some(next_fetched);
                        if let Some(event) = status_update(binding, sample.active, generation) {
                            events.push(event);
                        }
                        let mut sent = HashMap::new();
                        for item in sample.items {
                            sent.insert(item.id.clone(), TextDigest::of(&item.text));
                            if let Some((kind, params)) =
                                item_update(&item, preview.sent.get(&item.id))
                            {
                                events.push(HostEvent {
                                    event_id: uuid::Uuid::new_v4().to_string(),
                                    host_generation: generation.to_owned(),
                                    binding: None,
                                    hub_session_id: Some(job.hub_id.clone()),
                                    provider_session_id: Some(job.native_id.clone()),
                                    kind: kind.to_owned(),
                                    raw: json!({"method": kind, "params": params}),
                                    approval_id: None,
                                    approval: None,
                                    question_id: None,
                                    question: None,
                                });
                            }
                        }
                        if !sent.is_empty() {
                            preview.sent = sent;
                        } else if !sample.active {
                            preview.sent.clear();
                            preview.sent.shrink_to_fit();
                        }
                        if sample.generating {
                            if step_advanced {
                                ACTIVE_STEP_ADVANCE_INTERVAL
                            } else {
                                ACTIVE_INTERVAL
                            }
                        } else if sample.active {
                            BG_WAIT_INTERVAL
                        } else {
                            SUMMARY_IDLE_POLL_INTERVAL
                        }
                    }
                    None => UNAVAILABLE_INTERVAL,
                };
                preview.next_check = now + interval;
            }
        }

        let has_previewable = sessions.values().any(can_preview);
        if !has_previewable {
            return events;
        }
        let any_generating = self.previews.values().any(|p| p.generating);
        let any_bg_waiting = self.previews.values().any(|p| p.bg_waiting);
        let has_unseen = sessions
            .iter()
            .any(|(id, b)| can_preview(b) && !self.previews.contains_key(id));
        if !any_generating && !has_unseen && self.next_summary_poll.is_some_and(|next| now < next) {
            return events;
        }
        // Single cached summary RPC covers every attached Antigravity session in O(1)
        // instead of downloading multi-megabyte `GetCascadeTrajectory` blobs per session.
        let Some(live_trajectories) = query_all_cascade_trajectories_arc() else {
            self.next_summary_poll = Some(now + UNAVAILABLE_INTERVAL);
            return events;
        };
        let poll_cadence = if any_generating {
            SUMMARY_POLL_INTERVAL
        } else if any_bg_waiting {
            BG_WAIT_INTERVAL
        } else {
            SUMMARY_IDLE_POLL_INTERVAL
        };
        self.next_summary_poll = Some(now + poll_cadence);

        let mut due: Vec<(
            &String,
            &SessionBinding,
            Instant,
            bool,
            bool,
            bool,
            u64,
            Option<u64>,
        )> = Vec::new();
        for (hub_id, binding) in sessions.iter().filter(|(_, binding)| can_preview(binding)) {
            let Some(raw_id) = binding.provider_session_id.strip_prefix("antigravity_") else {
                continue;
            };
            let preview = self
                .previews
                .entry(hub_id.clone())
                .or_insert_with(|| Preview {
                    next_check: now,
                    active: binding.execution_state == ExecutionState::Running,
                    generating: false,
                    bg_waiting: false,
                    last_step_count: 0,
                    last_fetched_step: None,
                    sent: HashMap::new(),
                });
            let Some(summary) = live_trajectories.get(raw_id) else {
                // Child subagent cascades may be omitted from `GetAllCascadeTrajectories`;
                // probe them directly via `query_trajectory_status_detail` on a calm schedule.
                let needs_direct_probe = preview.last_fetched_step.is_none()
                    || preview.active
                    || binding.execution_state == ExecutionState::Running;
                if needs_direct_probe
                    && !self.inflight.contains_key(hub_id)
                    && preview.next_check <= now
                {
                    due.push((
                        hub_id,
                        binding,
                        preview.next_check,
                        preview.active || binding.execution_state == ExecutionState::Running,
                        preview.generating,
                        preview.active,
                        preview.last_step_count,
                        preview.last_fetched_step,
                    ));
                } else if !needs_direct_probe {
                    preview.generating = false;
                    preview.bg_waiting = false;
                    preview.next_check = now + SUMMARY_IDLE_POLL_INTERVAL;
                }
                continue;
            };
            let status_upper = summary.status.to_ascii_uppercase();
            let active = summary.is_running;
            let generating = status_upper.contains("RUNNING");
            if !active && !is_terminal_cascade_status(&status_upper) {
                continue;
            }
            if !active && !preview.active {
                if let Some(event) = status_update(binding, false, generation) {
                    events.push(event);
                }
                preview.generating = false;
                preview.bg_waiting = false;
                preview.last_step_count = summary.step_count;
                preview.next_check = now + SUMMARY_IDLE_POLL_INTERVAL;
                continue;
            }
            // Sessions in WAITING_FOR_USER state are not actively streaming tokens;
            // only fetch steps when `step_count` advances or active/generating state changes.
            let step_changed = preview
                .last_fetched_step
                .is_none_or(|prev| summary.step_count > prev);
            let should_fetch = if generating {
                preview.next_check <= now || step_changed
            } else if preview.active && !active {
                // Verify whether a non-daemon background tool is still running before marking idle.
                preview.next_check <= now || step_changed
            } else {
                step_changed || preview.active != active || preview.generating != generating
            };
            if !self.inflight.contains_key(hub_id) && should_fetch {
                due.push((
                    hub_id,
                    binding,
                    preview.next_check,
                    active,
                    generating,
                    preview.active,
                    summary.step_count,
                    preview.last_fetched_step,
                ));
            }
        }
        due.sort_by_key(|(_, _, next_check, _, _, _, _, _)| *next_check);

        for (hub_id, binding, _, active, generating, was_active, step_count, last_fetched) in due {
            if self.inflight.len() >= MAX_CONCURRENT_PREVIEWS {
                break;
            }
            let native_id = binding.provider_session_id.clone();
            let (sender, result) = mpsc::sync_channel(1);
            let worker_id = native_id.clone();
            if thread::Builder::new()
                .name("antigravity-preview".into())
                .stack_size(1024 * 1024)
                .spawn(move || {
                    let _ = sender.send(fetch_preview_sample(
                        &worker_id,
                        active,
                        generating,
                        was_active,
                        step_count,
                        last_fetched,
                    ));
                    crate::remote_host::wake::notify();
                })
                .is_ok()
            {
                self.inflight.insert(
                    hub_id.clone(),
                    InFlight {
                        hub_id: hub_id.clone(),
                        native_id,
                        stale: false,
                        result,
                    },
                );
            } else if let Some(preview) = self.previews.get_mut(hub_id) {
                preview.next_check = now + UNAVAILABLE_INTERVAL;
            }
        }
        events
    }
}

fn can_preview(binding: &SessionBinding) -> bool {
    binding.provider_session_id.starts_with("antigravity_")
        && !binding.control_connected
        && binding.current_turn_id.is_none()
        && binding.execution_state != ExecutionState::ReleasingControl
}

fn status_update(binding: &SessionBinding, active: bool, generation: &str) -> Option<HostEvent> {
    let state = if active {
        ExecutionState::Running
    } else {
        ExecutionState::Idle
    };
    if binding.execution_state == state {
        return None;
    }
    let mut refreshed = binding.clone();
    refreshed.execution_state = state;
    Some(HostEvent {
        event_id: uuid::Uuid::new_v4().to_string(),
        host_generation: generation.to_owned(),
        binding: Some(refreshed),
        hub_session_id: Some(binding.hub_session_id.clone()),
        provider_session_id: Some(binding.provider_session_id.clone()),
        kind: "thread/status/changed".into(),
        raw: json!({"method": "thread/status/changed", "params": {
            "status": {"type": if active { "running" } else { "idle" }}
        }}),
        approval_id: None,
        approval: None,
        question_id: None,
        question: None,
    })
}

fn fetch_preview_sample(
    native_id: &str,
    active: bool,
    generating: bool,
    was_active: bool,
    step_count: u64,
    last_fetched_step: Option<u64>,
) -> Option<Sample> {
    let raw_id = native_id.strip_prefix("antigravity_")?;
    let endpoint = discover_live_antigravity_daemon()?;
    let (effective_active, effective_generating, bg_waiting, effective_step_count) =
        if !active && was_active {
            let detail = query_trajectory_status_detail(&endpoint, raw_id, true).ok()??;
            let status = detail.status.to_ascii_uppercase();
            let direct_generating = status.contains("RUNNING");
            let direct_active = direct_generating || status.contains("WAITING");
            let has_child_active =
                !direct_active && !detail.has_running_step && has_active_child_cascade(raw_id);
            let bg = !direct_active && (detail.has_running_step || has_child_active);
            (
                direct_active || bg,
                direct_generating,
                bg,
                detail.step_count.max(step_count),
            )
        } else {
            (active, generating, false, step_count)
        };
    let disk_offset = discover_antigravity_homes()
        .iter()
        .filter_map(|home| resolve_brain_session_transcript(home, raw_id))
        .filter_map(|path| last_antigravity_disk_step(&path))
        .max()
        .map_or(0, |step| step.saturating_add(1));
    let items = if !effective_generating && effective_step_count <= disk_offset {
        Vec::new()
    } else {
        // Fetch only the minimal trailing window instead of re-downloading 48
        // historical steps (12+ MB) on every live poll tick.
        let window_start = match last_fetched_step {
            Some(prev) if prev == effective_step_count => {
                effective_step_count.saturating_sub(STREAMING_TAIL_STEPS)
            }
            Some(prev) => prev
                .saturating_sub(1)
                .max(effective_step_count.saturating_sub(INCREMENTAL_STEP_WINDOW)),
            None => effective_step_count.saturating_sub(INITIAL_STEP_WINDOW),
        };
        let start = window_start.max(disk_offset);
        let steps = fetch_preview_steps_from(&endpoint, raw_id, start).ok()?;
        let max_keep = INITIAL_STEP_WINDOW as usize;
        steps
            .iter()
            .enumerate()
            .rev()
            .take(max_keep)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .flat_map(|(index, step)| preview_items(start + index as u64, step))
            .collect()
    };
    Some(Sample {
        active: effective_active,
        generating: effective_generating,
        bg_waiting,
        step_count: effective_step_count,
        items,
    })
}

fn first_non_empty<'a>(candidates: impl IntoIterator<Item = Option<&'a str>>) -> Option<&'a str> {
    candidates
        .into_iter()
        .flatten()
        .find(|text| !text.trim().is_empty())
}

fn preview_items(index: u64, step: &PreviewStepWire) -> Vec<PreviewItem> {
    let mut items = Vec::new();
    let mut add = |kind: &'static str, mut text: String| {
        crate::collectors::truncate_utf8_bytes(&mut text, TEXT_LIMIT);
        if !text.trim().is_empty() {
            items.push(PreviewItem {
                id: format!("agy_preview_{index}_{kind}"),
                kind,
                text,
            });
        }
    };
    let step_type = step.step_type.as_str();
    if step_type.ends_with("USER_INPUT") {
        let text = first_non_empty([
            step.user_input
                .as_ref()
                .and_then(|u| u.user_response.as_deref()),
            step.user_input.as_ref().and_then(|u| u.text.as_deref()),
            step.content.as_deref(),
        ]);
        if let Some(text) = text {
            add("userMessage", clean_antigravity_user_text(text));
        }
    } else if step_type.ends_with("PLANNER_RESPONSE") {
        let thinking = first_non_empty([
            step.planner_response
                .as_ref()
                .and_then(|p| p.thinking.as_deref()),
            step.thinking.as_deref(),
        ]);
        let reply = if let Some(planner) = step.planner_response.as_ref() {
            first_non_empty([
                planner.response.as_deref(),
                planner.modified_response.as_deref(),
                planner.content.as_deref(),
                step.content.as_deref(),
            ])
        } else {
            first_non_empty([
                step.response.as_deref(),
                step.modified_response.as_deref(),
                step.content.as_deref(),
            ])
        };
        if let Some(text) = thinking {
            add("reasoning", text.to_owned());
        }
        if let Some(text) = reply {
            add("agentMessage", text.to_owned());
        }
    }
    items
}

fn item_update(item: &PreviewItem, previous: Option<&TextDigest>) -> Option<(&'static str, Value)> {
    let digest = TextDigest::of(&item.text);
    if previous == Some(&digest) {
        return None;
    }
    if let Some(previous) = previous
        && let Some(prefix) = item.text.get(..previous.len)
        && TextDigest::of(prefix) == *previous
    {
        let method = match item.kind {
            "agentMessage" => Some("item/agentMessage/delta"),
            "reasoning" => Some("item/reasoning/delta"),
            _ => None,
        };
        if let Some(method) = method {
            return Some((
                method,
                json!({"itemId": item.id, "delta": &item.text[previous.len..]}),
            ));
        }
    }
    Some((
        "item/completed",
        json!({"item":{"id":item.id,"type":item.kind,"text":item.text}}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_idle_update_preserves_read_only_binding() {
        let binding = SessionBinding {
            hub_session_id: "hub".into(),
            provider_session_id: "antigravity_original".into(),
            workspace_path: PathBuf::from("."),
            host_generation: "generation".into(),
            control_connected: false,
            execution_state: ExecutionState::Running,
            current_turn_id: None,
        };
        assert!(status_update(&binding, true, "generation").is_none());
        let update = status_update(&binding, false, "generation").unwrap();
        let refreshed = update.binding.unwrap();
        assert_eq!(refreshed.execution_state, ExecutionState::Idle);
        assert!(!refreshed.control_connected);
        assert_eq!(refreshed.provider_session_id, binding.provider_session_id);
        assert!(status_update(&refreshed, false, "generation").is_none());
    }

    #[test]
    fn desktop_preview_deduplicates_and_replaces_non_append_updates() {
        let step: PreviewStepWire = serde_json::from_value(json!({
            "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            "plannerResponse": {"response": "甲"},
        }))
        .unwrap();
        let mut item = preview_items(42, &step).pop().unwrap();
        let original = TextDigest::of(&item.text);
        assert_eq!(item_update(&item, None).unwrap().0, "item/completed");
        assert!(item_update(&item, Some(&original)).is_none());
        item.text.push('乙');
        let (kind, params) = item_update(&item, Some(&original)).unwrap();
        assert_eq!(kind, "item/agentMessage/delta");
        assert_eq!(params["delta"], "乙");
        item.text = "丙丁".into();
        let (kind, params) = item_update(&item, Some(&original)).unwrap();
        assert_eq!(kind, "item/completed");
        assert_eq!(params["item"]["id"], item.id);
        assert_eq!(params["item"]["text"], "丙丁");
    }
}
