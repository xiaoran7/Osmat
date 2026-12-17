use super::*;
use std::collections::VecDeque;

const MAX_OUTBOX_CACHE_ENTRIES: usize = 32;
const MAX_OUTBOX_CACHE_BYTES: usize = 128 * 1024;

/// Bounded write-through RAM ring mirroring the tail of `remote_outbox`.
///
/// Serves `RemoteJournal::pending()` without hitting SQLite or re-parsing JSON
/// for frames that were just persisted in the current tick.
#[derive(Default)]
pub(crate) struct OutboxCache {
    entries: VecDeque<(i64, Value, usize)>,
    total_bytes: usize,
    contiguous_from: Option<i64>,
}

impl OutboxCache {
    pub(crate) fn clear(&mut self) {
        self.entries = VecDeque::new();
        self.total_bytes = 0;
        self.contiguous_from = None;
    }

    pub(crate) fn shrink_if_empty(&mut self) {
        if self.entries.is_empty() && self.entries.capacity() > 0 {
            self.entries = VecDeque::new();
        }
    }

    pub(crate) fn push(&mut self, seq: i64, payload: Value, byte_len: usize) {
        if byte_len > MAX_OUTBOX_CACHE_BYTES {
            self.clear();
            return;
        }
        if self
            .entries
            .back()
            .is_some_and(|(prev_seq, _, _)| *prev_seq + 1 != seq)
        {
            self.clear();
        }
        if self.entries.is_empty() {
            self.contiguous_from = Some(seq);
        }
        self.entries.push_back((seq, payload, byte_len));
        self.total_bytes = self.total_bytes.saturating_add(byte_len);
        while self.entries.len() > MAX_OUTBOX_CACHE_ENTRIES
            || self.total_bytes > MAX_OUTBOX_CACHE_BYTES
        {
            let Some((_, _, removed_bytes)) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
        }
        self.contiguous_from = self.entries.front().map(|(s, _, _)| *s);
    }

    pub(crate) fn prune_through(&mut self, acked_seq: i64) {
        while self
            .entries
            .front()
            .is_some_and(|(s, _, _)| *s <= acked_seq)
        {
            if let Some((_, _, removed_bytes)) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
            }
        }
        self.contiguous_from = self.entries.front().map(|(s, _, _)| *s);
    }

    pub(crate) fn read_after(&self, after: i64, limit: usize) -> Option<Vec<(i64, Value)>> {
        let base = self.contiguous_from?;
        if self.entries.is_empty() || after < base - 1 {
            return None;
        }
        let mut out = Vec::with_capacity(limit.min(self.entries.len()));
        for (seq, payload, _) in &self.entries {
            if *seq > after {
                out.push((*seq, payload.clone()));
                if out.len() >= limit {
                    break;
                }
            }
        }
        Some(out)
    }
}

pub(crate) fn delete_binding(connection: &Connection, hub_id: &str) -> Result<()> {
    connection.execute("DELETE FROM remote_sessions WHERE hub_id=?1", [hub_id])?;
    connection.execute("DELETE FROM session_mirror_state WHERE hub_id=?1", [hub_id])?;
    connection.execute(
        "DELETE FROM local_snapshot_cursors WHERE hub_id=?1",
        [hub_id],
    )?;
    Ok(())
}

pub(crate) fn persist_binding(connection: &Connection, binding: &SessionBinding) -> Result<()> {
    connection
        .prepare_cached("DELETE FROM remote_sessions WHERE native_id=?1 AND hub_id!=?2")?
        .execute(params![binding.provider_session_id, binding.hub_session_id])?;
    connection
        .prepare_cached(
            "INSERT INTO remote_sessions(hub_id,native_id,binding_json) VALUES (?1,?2,?3)
        ON CONFLICT(hub_id) DO UPDATE SET native_id=excluded.native_id,binding_json=excluded.binding_json",
        )?
        .execute(params![
            binding.hub_session_id,
            binding.provider_session_id,
            serde_json::to_string(binding)?
        ])?;
    Ok(())
}

pub(crate) fn extract_snapshot_mirror_hash(local_payload: &Value) -> Option<(&str, [u8; 32])> {
    if local_payload.get("type").and_then(Value::as_str) != Some("event") {
        return None;
    }
    let event = local_payload.get("event")?;
    if event.get("kind").and_then(Value::as_str) != Some("history/snapshot") {
        return None;
    }
    let hub_id = event.get("hub_session_id").and_then(Value::as_str)?;
    let items_val = event.pointer("/raw/params/items")?;
    if items_val.as_array().is_none_or(|items| items.is_empty()) {
        return None;
    }
    Some((hub_id, crate::collectors::json_sha256(items_val)))
}

pub(crate) fn persist_snapshot_mirror_hash(
    connection: &Connection,
    local_payload: &Value,
) -> Result<()> {
    if let Some((hub_id, hash)) = extract_snapshot_mirror_hash(local_payload) {
        connection
            .prepare_cached(
                "INSERT INTO session_mirror_state(hub_id,items_hash) VALUES (?1,?2) ON CONFLICT(hub_id) DO UPDATE SET items_hash=excluded.items_hash",
            )?
            .execute(params![hub_id, hash.as_slice()])?;
    }
    Ok(())
}

pub(crate) fn append_local_event(
    connection: &Connection,
    payload: &Value,
    max_local_events: i64,
    max_local_event_bytes: i64,
) -> Result<i64> {
    let cursor = retention::insert_local_event_row(connection, payload)?;
    retention::trim_local_events_retained(
        connection,
        cursor,
        max_local_events,
        max_local_event_bytes,
    )?;
    Ok(cursor)
}
