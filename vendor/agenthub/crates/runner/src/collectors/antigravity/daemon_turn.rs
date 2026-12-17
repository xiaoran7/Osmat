use std::{
    collections::VecDeque,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

#[cfg(test)]
pub(crate) use super::daemon_turn_stream::PendingDaemonTool;
pub(crate) use super::daemon_turn_stream::flush_pending_tool_calls;
pub(crate) use super::daemon_wire::PreviewStepWire;
use super::daemon_wire::{PreviewStepsResponseWire, TrajectoryStatusWire};
use super::{
    AntigravityDaemonEndpoint, call_daemon_rpc, call_daemon_rpc_streaming, cancel_daemon_cascade,
    daemon_turn_stream::{StepStreamState, emit_step_events, flush_emitted_waiting},
    discover_antigravity_homes, discover_live_antigravity_daemon,
    invalidate_antigravity_daemon_caches, read_antigravity_transcript_metrics,
    resolve_antigravity_context_window, resolve_brain_session_transcript,
    send_daemon_cascade_message, start_daemon_cascade,
};
use crate::collectors::CollectorError;

const POLL_INTERVAL_HOT: Duration = Duration::from_millis(15);
const POLL_INTERVAL_WARM: Duration = Duration::from_millis(80);
const POLL_INTERVAL_STEADY: Duration = Duration::from_millis(120);
const POLL_INTERVAL_WAITING: Duration = Duration::from_millis(250);
const RPC_RETRY_BACKOFF: Duration = Duration::from_millis(300);
const STARTUP_IDLE_GRACE: Duration = Duration::from_secs(4);
pub(crate) const MAX_DAEMON_TOOL_PAYLOAD_BYTES: usize = 65_536;
const MAX_PREFLIGHT_RPC_RETRIES: usize = 3;
const MAX_CONSECUTIVE_RPC_ERRORS: usize = 15;
const MAX_IDLE_STALL_POLLS: usize = 8;

/// Confirmed preflight and prompt delivery state returned synchronously before
/// spawning the unbounded background turn observer.
#[derive(Debug, Clone)]
pub struct PreparedDaemonTurn {
    pub endpoint: AntigravityDaemonEndpoint,
    pub real_raw_id: String,
    pub next_step: u64,
}

pub struct DaemonTurnSpec<'a> {
    pub session_id: &'a str,
    pub raw_id: &'a str,
    pub turn_id: &'a str,
    pub cwd: Option<&'a Path>,
    pub text: &'a str,
    pub image_blocks: &'a [Value],
    pub model: Option<&'a str>,
    pub session_exists: Option<bool>,
    pub cancel: &'a AtomicBool,
    pub events_queue: &'a Arc<Mutex<VecDeque<Value>>>,
}

fn bounded_tool_text(text: &str) -> String {
    let mut out = text.to_owned();
    crate::collectors::truncate_utf8_bytes(&mut out, MAX_DAEMON_TOOL_PAYLOAD_BYTES);
    out
}

pub(crate) fn set_tool_item_input(item_json: &mut Value, item_type: &str, text: &str) {
    let bounded = bounded_tool_text(text);
    match item_type {
        "commandExecution" => item_json["command"] = json!(bounded),
        "fileChange" => {
            item_json["diff"] = json!(bounded);
            item_json["input"] = json!(bounded);
        }
        _ => item_json["input"] = json!(bounded),
    }
}

pub(crate) fn push_event(events_queue: &Arc<Mutex<VecDeque<Value>>>, evt: Value) {
    if let Ok(mut q) = events_queue.lock() {
        q.push_back(evt);
    }
    crate::remote_host::wake::notify();
}

pub(crate) fn is_rpc_not_found(err: &CollectorError) -> bool {
    match err {
        CollectorError::Protocol { code, message, .. } => {
            if code == "http_404" {
                return true;
            }
            let lower = message.to_ascii_lowercase();
            code == "http_400"
                && (lower.contains("not_found")
                    || lower.contains("not found")
                    || lower.contains("does not exist"))
        }
        _ => false,
    }
}

fn is_terminal_step_status_upper(upper: &str) -> bool {
    upper.contains("DONE")
        || upper.contains("COMPLETED")
        || upper.contains("CLEARED")
        || upper.contains("COMPACTED")
        || upper.contains("ERROR")
        || upper.contains("FAILED")
        || upper.contains("CANCELED")
        || upper.contains("CANCELLED")
        || upper.contains("SKIPPED")
        || upper.contains("ABORTED")
}

pub(crate) fn is_terminal_step_status(status: &str) -> bool {
    let upper = status.to_ascii_uppercase();
    is_terminal_step_status_upper(&upper)
}

/// Positive allowlist for step statuses that represent an actively running or
/// pending step. Using an allowlist prevents historical compacted/cleared or
/// unknown non-active statuses (e.g. `CORTEX_STEP_STATUS_CLEARED`) from pinning
/// an idle session in `running` forever.
pub(crate) fn is_active_step_status(status: &str) -> bool {
    if status.trim().is_empty() {
        return false;
    }
    let upper = status.to_ascii_uppercase();
    !is_terminal_step_status_upper(&upper)
        && (upper.contains("RUNNING")
            || upper.contains("GENERATING")
            || upper.contains("PENDING")
            || upper.contains("WAITING")
            || upper.contains("QUEUED")
            || upper.contains("IN_PROGRESS"))
}

pub(crate) fn extract_daemon_error_step_message(step: &Value) -> Option<String> {
    let step_type = step.get("type").and_then(Value::as_str).unwrap_or_default();
    if !step_type.ends_with("ERROR_MESSAGE") {
        return None;
    }
    step.pointer("/errorMessage/error/shortError")
        .or_else(|| step.pointer("/errorMessage/error/userErrorMessage"))
        .or_else(|| step.pointer("/errorMessage/error/modelErrorMessage"))
        .or_else(|| step.pointer("/errorMessage/message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| Some("Antigravity 执行中断".to_owned()))
}

pub(crate) fn is_terminal_cascade_status(status_upper: &str) -> bool {
    !status_upper.contains("WAITING")
        && !status_upper.contains("RUNNING")
        && matches!(
            status_upper.rsplit('_').next(),
            Some("IDLE" | "DONE" | "COMPLETED" | "ERROR" | "FAILED" | "CANCELED" | "CANCELLED")
        )
}

#[derive(Debug, Clone)]
pub(crate) struct TrajectoryStatusDetail {
    pub step_count: u64,
    pub status: String,
    pub has_running_step: bool,
}

#[cfg(test)]
pub(crate) fn trajectory_has_running_non_daemon_step(val: &Value) -> bool {
    serde_json::from_value::<TrajectoryStatusWire>(val.clone())
        .ok()
        .and_then(|wire| wire.trajectory)
        .and_then(|t| t.steps)
        .is_some_and(|(_, has_running)| has_running)
}

pub(crate) fn has_active_child_cascade(raw_id: &str) -> bool {
    #[cfg(test)]
    {
        let _ = raw_id;
        false
    }
    #[cfg(not(test))]
    {
        super::query_all_cascade_trajectories_arc()
            .is_some_and(|map| map.get(raw_id).is_some_and(|s| s.is_running))
    }
}

pub(crate) fn query_live_session_busy(
    endpoint: &AntigravityDaemonEndpoint,
    raw_id: &str,
) -> Result<Option<bool>, CollectorError> {
    Ok(
        query_trajectory_status_detail(endpoint, raw_id, true)?.map(|detail| {
            !is_terminal_cascade_status(&detail.status.to_ascii_uppercase())
                || detail.has_running_step
                || has_active_child_cascade(raw_id)
        }),
    )
}

pub(crate) fn query_step_count_and_status(
    ep: &AntigravityDaemonEndpoint,
    cascade_id: &str,
) -> Result<Option<(u64, String)>, CollectorError> {
    query_trajectory_status(ep, cascade_id, false)
}

pub(crate) fn query_trajectory_status(
    ep: &AntigravityDaemonEndpoint,
    cascade_id: &str,
    disable_rehydration: bool,
) -> Result<Option<(u64, String)>, CollectorError> {
    Ok(
        query_trajectory_status_detail(ep, cascade_id, disable_rehydration)?
            .map(|d| (d.step_count, d.status)),
    )
}

pub(crate) fn query_trajectory_status_detail(
    ep: &AntigravityDaemonEndpoint,
    cascade_id: &str,
    disable_rehydration: bool,
) -> Result<Option<TrajectoryStatusDetail>, CollectorError> {
    let wire: TrajectoryStatusWire = match call_daemon_rpc_streaming(
        ep,
        "GetCascadeTrajectory",
        &json!({
            "cascadeId": cascade_id,
            "disableRehydration": disable_rehydration
        }),
        Duration::from_secs(4),
    ) {
        Ok(v) => v,
        Err(err) if is_rpc_not_found(&err) => return Ok(None),
        Err(err) => return Err(err),
    };
    let steps_summary = wire.trajectory.and_then(|t| t.steps);
    let total_opt = wire
        .num_total_steps_camel
        .or(wire.num_total_steps_snake)
        .or_else(|| steps_summary.map(|(count, _)| count));
    let status_opt = wire.status.filter(|s| !s.is_empty());
    if total_opt.is_none() && status_opt.is_none() {
        return Ok(None);
    }
    Ok(Some(TrajectoryStatusDetail {
        step_count: total_opt.unwrap_or(0),
        status: status_opt.unwrap_or_default(),
        has_running_step: steps_summary.is_some_and(|(_, running)| running),
    }))
}

pub(crate) fn fetch_preview_steps_from(
    ep: &AntigravityDaemonEndpoint,
    cascade_id: &str,
    step_offset: u64,
) -> Result<Vec<PreviewStepWire>, CollectorError> {
    let wire: PreviewStepsResponseWire = call_daemon_rpc_streaming(
        ep,
        "GetCascadeTrajectorySteps",
        &json!({
            "cascadeId": cascade_id,
            "stepOffset": step_offset,
        }),
        Duration::from_secs(4),
    )?;
    Ok(wire.steps)
}

pub(crate) fn fetch_steps_from(
    ep: &AntigravityDaemonEndpoint,
    cascade_id: &str,
    step_offset: u64,
) -> Result<Vec<Value>, CollectorError> {
    let val = call_daemon_rpc(
        ep,
        "GetCascadeTrajectorySteps",
        &json!({
            "cascadeId": cascade_id,
            "stepOffset": step_offset,
        }),
        Duration::from_secs(4),
    )?;
    Ok(val
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

pub(crate) fn is_daemon_tool_result_step(step_type: &str) -> bool {
    if step_type.ends_with("GENERIC") {
        return true;
    }
    if !step_type.starts_with("CORTEX_STEP_TYPE_") {
        return false;
    }
    !matches!(
        step_type,
        "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
            | "CORTEX_STEP_TYPE_USER_INPUT"
            | "CORTEX_STEP_TYPE_ERROR_MESSAGE"
            | "CORTEX_STEP_TYPE_CHECKPOINT"
            | "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE"
            | "CORTEX_STEP_TYPE_CONVERSATION_HISTORY"
            | "CORTEX_STEP_TYPE_TASK_BOUNDARY"
    )
}

/// Synchronously validates the target Antigravity desktop cascade and delivers
/// the user message before `turn/start` returns `accepted` to clients.
pub fn prepare_and_send_antigravity_daemon_turn(
    endpoint: &AntigravityDaemonEndpoint,
    spec: &DaemonTurnSpec<'_>,
) -> Result<PreparedDaemonTurn, CollectorError> {
    let mut active_ep = endpoint.clone();
    let (real_raw_id, next_step) = if spec.session_exists == Some(false) {
        (start_daemon_cascade(&active_ep, spec.cwd, spec.model)?, 0)
    } else {
        let mut queried = None;
        let mut last_err = None;
        for attempt in 0..MAX_PREFLIGHT_RPC_RETRIES {
            if spec.cancel.load(Ordering::Relaxed) {
                return Err(CollectorError::Cancelled {
                    program: "antigravity-daemon".to_owned(),
                });
            }
            match query_step_count_and_status(&active_ep, spec.raw_id) {
                Ok(result) => {
                    queried = result;
                    last_err = None;
                    break;
                }
                Err(err) => {
                    last_err = Some(err);
                    if attempt + 1 < MAX_PREFLIGHT_RPC_RETRIES {
                        invalidate_antigravity_daemon_caches();
                        if let Some(refreshed) = discover_live_antigravity_daemon() {
                            active_ep = refreshed;
                        }
                        thread::sleep(Duration::from_millis(200));
                    }
                }
            }
        }
        if let Some(err) = last_err {
            return Err(err);
        }
        let (count, status) = queried.ok_or_else(|| CollectorError::Protocol {
            program: "antigravity-daemon".to_owned(),
            code: "antigravity_session_not_found".to_owned(),
            message: "桌面 Antigravity 找不到原会话，请重新打开原会话后重试".to_owned(),
        })?;
        if !is_terminal_cascade_status(&status.to_ascii_uppercase()) {
            return Err(CollectorError::Protocol {
                program: "antigravity-daemon".to_owned(),
                code: "external_session_not_resumable".to_owned(),
                message: "桌面 Antigravity 正在处理原会话".to_owned(),
            });
        }
        (spec.raw_id.to_owned(), count)
    };

    send_daemon_cascade_message(
        &active_ep,
        &real_raw_id,
        spec.text,
        spec.image_blocks,
        spec.model,
    )?;

    Ok(PreparedDaemonTurn {
        endpoint: active_ep,
        real_raw_id,
        next_step,
    })
}

/// Observes a previously delivered Antigravity cascade until completion or explicit
/// user cancellation. Never enforces a wall-clock turn deadline and never cancels
/// the desktop cascade on observer disconnect or transient RPC errors.
pub fn observe_antigravity_daemon_turn(
    prepared: PreparedDaemonTurn,
    spec: DaemonTurnSpec<'_>,
) -> Result<String, CollectorError> {
    let mut active_ep = prepared.endpoint;
    let real_raw_id = prepared.real_raw_id;
    let mut next_step = prepared.next_step;

    let started_at = Instant::now();
    let mut saw_running_or_new_step = false;
    let mut consecutive_rpc_errors: usize = 0;
    let mut idle_stall_polls: usize = 0;
    let mut quiet_polls: u32 = 0;
    let mut stream_state = StepStreamState::default();
    let mut step_error_message: Option<String> = None;
    let mut highest_step_seen = next_step;

    loop {
        if spec.cancel.load(Ordering::Relaxed) {
            flush_emitted_waiting(spec.session_id, &mut stream_state, spec.events_queue);
            let _ = cancel_daemon_cascade(&real_raw_id);
            return Err(CollectorError::Cancelled {
                program: "antigravity-daemon".to_owned(),
            });
        }

        let steps = match fetch_steps_from(&active_ep, &real_raw_id, next_step) {
            Ok(steps) => {
                consecutive_rpc_errors = 0;
                steps
            }
            Err(err) => {
                consecutive_rpc_errors += 1;
                if consecutive_rpc_errors >= 2 {
                    invalidate_antigravity_daemon_caches();
                    if let Some(refreshed) = discover_live_antigravity_daemon() {
                        active_ep = refreshed;
                    }
                }
                if consecutive_rpc_errors >= MAX_CONSECUTIVE_RPC_ERRORS {
                    flush_emitted_waiting(spec.session_id, &mut stream_state, spec.events_queue);
                    return Err(err);
                }
                thread::sleep(RPC_RETRY_BACKOFF);
                continue;
            }
        };

        let events_before = spec.events_queue.lock().map(|q| q.len()).unwrap_or(0);
        let completed_before = stream_state.completed_count();
        let base_step = next_step;
        let mut progressed_in_pass = false;
        let mut contiguous_terminal = true;
        for (offset, step) in steps.iter().enumerate() {
            let idx = base_step + offset as u64;
            if idx + 1 > highest_step_seen {
                highest_step_seen = idx + 1;
                saw_running_or_new_step = true;
                progressed_in_pass = true;
            }
            let st = step
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default();
            emit_step_events(
                spec.session_id,
                &real_raw_id,
                spec.turn_id,
                idx,
                step,
                &mut stream_state,
                spec.events_queue,
            );
            if is_terminal_step_status(st) {
                if let Some(err_msg) = extract_daemon_error_step_message(step) {
                    step_error_message = Some(err_msg);
                }
                if contiguous_terminal && idx == next_step {
                    next_step += 1;
                    saw_running_or_new_step = true;
                    progressed_in_pass = true;
                }
            } else {
                // Keep scanning subsequent steps instead of head-of-line blocking:
                // an async background task step stays RUNNING while later PLANNER_RESPONSE
                // steps complete and emit the assistant's final reply.
                contiguous_terminal = false;
                saw_running_or_new_step = true;
            }
        }
        if stream_state.completed_count() > completed_before {
            progressed_in_pass = true;
        }
        let emitted_any = progressed_in_pass
            || spec.events_queue.lock().map(|q| q.len()).unwrap_or(0) > events_before;

        let mut is_waiting = false;
        let mut should_break = false;
        match query_trajectory_status_detail(&active_ep, &real_raw_id, false) {
            Ok(Some(detail)) => {
                let total_steps = detail.step_count;
                consecutive_rpc_errors = 0;
                let status_upper = detail.status.to_ascii_uppercase();
                let direct_waiting = status_upper.contains("WAITING");
                let has_active_bg = stream_state.has_active_non_daemon_background_tools()
                    || detail.has_running_step
                    || (!status_upper.contains("RUNNING")
                        && !direct_waiting
                        && has_active_child_cascade(&real_raw_id));
                is_waiting = direct_waiting || has_active_bg;
                if status_upper.contains("RUNNING") || is_waiting {
                    saw_running_or_new_step = true;
                    idle_stall_polls = 0;
                } else if emitted_any {
                    idle_stall_polls = 0;
                } else if total_steps <= highest_step_seen
                    && is_terminal_cascade_status(&status_upper)
                    && (saw_running_or_new_step || started_at.elapsed() >= STARTUP_IDLE_GRACE)
                {
                    should_break = true;
                } else if is_terminal_cascade_status(&status_upper)
                    && (saw_running_or_new_step || started_at.elapsed() >= STARTUP_IDLE_GRACE)
                {
                    idle_stall_polls += 1;
                    if idle_stall_polls >= MAX_IDLE_STALL_POLLS {
                        should_break = true;
                    }
                } else {
                    idle_stall_polls = 0;
                }
            }
            Ok(None) => {
                consecutive_rpc_errors = 0;
                if !progressed_in_pass
                    && (saw_running_or_new_step || started_at.elapsed() >= STARTUP_IDLE_GRACE)
                {
                    idle_stall_polls += 1;
                    if idle_stall_polls >= MAX_IDLE_STALL_POLLS {
                        break;
                    }
                }
            }
            Err(err) => {
                consecutive_rpc_errors += 1;
                if consecutive_rpc_errors >= 2 {
                    invalidate_antigravity_daemon_caches();
                    if let Some(refreshed) = discover_live_antigravity_daemon() {
                        active_ep = refreshed;
                    }
                }
                if consecutive_rpc_errors >= MAX_CONSECUTIVE_RPC_ERRORS {
                    flush_emitted_waiting(spec.session_id, &mut stream_state, spec.events_queue);
                    return Err(err);
                }
            }
        }

        if should_break {
            // Drain any tail steps written between our step fetch and the IDLE status check.
            if let Ok(final_steps) = fetch_steps_from(&active_ep, &real_raw_id, next_step) {
                for (offset, step) in final_steps.iter().enumerate() {
                    let idx = next_step + offset as u64;
                    emit_step_events(
                        spec.session_id,
                        &real_raw_id,
                        spec.turn_id,
                        idx,
                        step,
                        &mut stream_state,
                        spec.events_queue,
                    );
                    if is_terminal_step_status(
                        step.get("status")
                            .and_then(Value::as_str)
                            .unwrap_or_default(),
                    ) && let Some(err_msg) = extract_daemon_error_step_message(step)
                    {
                        step_error_message = Some(err_msg);
                    }
                }
            }
            break;
        }

        let sleep_for = if emitted_any {
            quiet_polls = 0;
            POLL_INTERVAL_HOT
        } else if is_waiting {
            quiet_polls = 0;
            POLL_INTERVAL_WAITING
        } else {
            quiet_polls = quiet_polls.saturating_add(1);
            if quiet_polls <= 3 {
                POLL_INTERVAL_WARM
            } else {
                POLL_INTERVAL_STEADY
            }
        };
        thread::sleep(sleep_for);
    }

    // Flush updated token/context usage from on-disk transcript if present
    for ag_home in discover_antigravity_homes() {
        if let Some(tp) = resolve_brain_session_transcript(&ag_home, &real_raw_id)
            && let Ok(metrics) = read_antigravity_transcript_metrics(&tp)
            && metrics.context_used_tokens > 0
        {
            let window = metrics
                .model
                .as_deref()
                .or(spec.model)
                .map(resolve_antigravity_context_window)
                .unwrap_or(1_000_000);
            push_event(
                spec.events_queue,
                json!({
                    "method": "thread/tokenUsage/updated",
                    "params": {
                        "threadId": spec.session_id,
                        "turnId": spec.turn_id,
                        "tokenUsage": {
                            "used": metrics.context_used_tokens,
                            "last": { "inputTokens": metrics.context_used_tokens },
                            "window": window,
                            "modelContextWindow": window
                        }
                    }
                }),
            );
            break;
        }
    }

    flush_emitted_waiting(spec.session_id, &mut stream_state, spec.events_queue);
    flush_pending_tool_calls(
        spec.session_id,
        spec.turn_id,
        &mut stream_state.pending_tool_ids,
        step_error_message.is_some(),
        spec.events_queue,
    );

    if let Some(err_msg) = step_error_message {
        return Err(CollectorError::Protocol {
            program: "Antigravity daemon".to_owned(),
            code: "daemon_step_error".to_owned(),
            message: err_msg,
        });
    }

    Ok(real_raw_id)
}

/// Runs a full Antigravity turn through the local Antigravity 2.0 `language_server` ConnectRPC
/// daemon, streaming live thoughts, tool calls, diffs, approvals, and replies into `events_queue`.
pub fn run_antigravity_daemon_turn(
    endpoint: &AntigravityDaemonEndpoint,
    spec: DaemonTurnSpec<'_>,
) -> Result<String, CollectorError> {
    let prepared = prepare_and_send_antigravity_daemon_turn(endpoint, &spec)?;
    observe_antigravity_daemon_turn(prepared, spec)
}
