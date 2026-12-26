use std::collections::HashMap;

use super::*;

pub(crate) fn extract_snapshot_hub_id(local_payload: &Value) -> Option<&str> {
    if local_payload.get("type").and_then(Value::as_str) != Some("event") {
        return None;
    }
    let event = local_payload.get("event")?;
    if event.get("kind").and_then(Value::as_str) != Some("history/snapshot") {
        return None;
    }
    let items = event.pointer("/raw/params/items")?.as_array()?;
    if items.is_empty() {
        return None;
    }
    event
        .get("hub_session_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

// Limit startup to 2 MiB at the default page size. Normal writes keep
// reclaiming the backlog after the daemon starts serving requests.
const STARTUP_VACUUM_PAGES: usize = 512;

/// Backfills `local_event_stats` and `local_snapshot_cursors` for legacy databases,
/// deduplicates superseded `history/snapshot` rows per session, enforces count + byte
/// retention caps, and reclaims freed pages on startup.
pub(crate) fn initialize_and_compact_local_events(
    connection: &mut Connection,
    max_local_events: i64,
    max_local_event_bytes: i64,
) -> Result<()> {
    let tx = connection.transaction()?;
    let initialized: Option<i64> = tx
        .query_row(
            "SELECT total_bytes FROM local_event_stats WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;

    if initialized.is_none() {
        let mut latest_snapshots: HashMap<String, i64> = HashMap::new();
        let mut superseded_cursors: Vec<i64> = Vec::new();
        {
            let mut stmt = tx.prepare(
                r#"SELECT cursor, payload_json FROM local_events WHERE payload_json LIKE '%"history/snapshot"%' ORDER BY cursor DESC"#,
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let cursor: i64 = row.get(0)?;
                let payload_json: String = row.get(1)?;
                let Ok(payload) = serde_json::from_str::<Value>(&payload_json) else {
                    continue;
                };
                if let Some(hub_id) = extract_snapshot_hub_id(&payload) {
                    if latest_snapshots.contains_key(hub_id) {
                        superseded_cursors.push(cursor);
                    } else {
                        latest_snapshots.insert(hub_id.to_owned(), cursor);
                    }
                }
            }
        }
        if !superseded_cursors.is_empty() {
            let mut del = tx.prepare("DELETE FROM local_events WHERE cursor=?1")?;
            for cursor in superseded_cursors {
                del.execute([cursor])?;
            }
        }
        tx.execute("DELETE FROM local_snapshot_cursors", [])?;
        if !latest_snapshots.is_empty() {
            let mut ins = tx.prepare(
                "INSERT INTO local_snapshot_cursors(hub_id, cursor) VALUES (?1, ?2)
                 ON CONFLICT(hub_id) DO UPDATE SET cursor=excluded.cursor",
            )?;
            for (hub_id, cursor) in &latest_snapshots {
                ins.execute(params![hub_id, cursor])?;
            }
        }
        let total_bytes: i64 = tx.query_row(
            "SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) FROM local_events",
            [],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO local_event_stats(singleton, total_bytes) VALUES (1, ?1)",
            [total_bytes],
        )?;
    }

    let latest_cursor: i64 = tx.query_row(
        "SELECT COALESCE(MAX(cursor), 0) FROM local_events",
        [],
        |row| row.get(0),
    )?;
    if latest_cursor > 0 {
        trim_local_events_retained(&tx, latest_cursor, max_local_events, max_local_event_bytes)?;
    }
    tx.commit()?;

    let freelist: i64 = connection
        .query_row("PRAGMA freelist_count;", [], |row| row.get(0))
        .unwrap_or(0);
    if freelist >= 1 {
        reclaim_incremental_pages(connection, STARTUP_VACUUM_PAGES)?;
    } else {
        let _ = connection.execute_batch("PRAGMA shrink_memory;");
    }
    Ok(())
}

/// Inserts a serialized local event, deduplicating any older `history/snapshot` row
/// for the same `hub_session_id`, and updates `local_event_stats.total_bytes` in O(1).
pub(crate) fn insert_local_event_row(connection: &Connection, payload: &Value) -> Result<i64> {
    let serialized = serde_json::to_string(payload)?;
    let added_bytes = serialized.len() as i64;
    connection.execute(
        "INSERT INTO local_events(payload_json) VALUES (?1)",
        [&serialized],
    )?;
    let cursor = connection.last_insert_rowid();
    persist_snapshot_mirror_hash(connection, payload)?;

    let mut delta_bytes = added_bytes;
    if let Some(hub_id) = extract_snapshot_hub_id(payload) {
        let previous_cursor: Option<i64> = connection
            .prepare_cached("SELECT cursor FROM local_snapshot_cursors WHERE hub_id=?1")?
            .query_row([hub_id], |row| row.get(0))
            .optional()?;
        if let Some(old_cursor) = previous_cursor
            && old_cursor < cursor
        {
            let old_bytes: Option<i64> = connection
                .prepare_cached(
                    "SELECT LENGTH(CAST(payload_json AS BLOB)) FROM local_events WHERE cursor=?1",
                )?
                .query_row([old_cursor], |row| row.get(0))
                .optional()?;
            if let Some(bytes) = old_bytes {
                connection
                    .prepare_cached("DELETE FROM local_events WHERE cursor=?1")?
                    .execute([old_cursor])?;
                delta_bytes -= bytes;
            }
        }
        connection
            .prepare_cached(
                "INSERT INTO local_snapshot_cursors(hub_id, cursor) VALUES (?1, ?2)
                 ON CONFLICT(hub_id) DO UPDATE SET cursor=excluded.cursor",
            )?
            .execute(params![hub_id, cursor])?;
    }

    connection
        .prepare_cached(
            "UPDATE local_event_stats SET total_bytes=MAX(0, total_bytes + ?1) WHERE singleton=1",
        )?
        .execute([delta_bytes])?;
    Ok(cursor)
}

/// Drops events beyond both the row-count window (`max_local_events`) and the byte
/// budget (`max_local_event_bytes`), always retaining at least `latest_cursor`.
pub(crate) fn trim_local_events_retained(
    connection: &Connection,
    latest_cursor: i64,
    max_local_events: i64,
    max_local_event_bytes: i64,
) -> Result<()> {
    let cutoff = latest_cursor.saturating_sub(max_local_events);
    if cutoff > 0 {
        let (dropped_rows, dropped_bytes): (i64, i64) = connection
            .prepare_cached(
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
                 FROM local_events WHERE cursor<=?1",
            )?
            .query_row([cutoff], |row| Ok((row.get(0)?, row.get(1)?)))?;
        if dropped_rows > 0 {
            connection
                .prepare_cached("DELETE FROM local_events WHERE cursor<=?1")?
                .execute([cutoff])?;
            connection
                .prepare_cached("DELETE FROM local_snapshot_cursors WHERE cursor<=?1")?
                .execute([cutoff])?;
            connection
                .prepare_cached(
                    "UPDATE local_event_stats SET total_bytes=MAX(0, total_bytes - ?1) WHERE singleton=1",
                )?
                .execute([dropped_bytes])?;
        }
    }

    let mut total_bytes: i64 = connection
        .prepare_cached("SELECT total_bytes FROM local_event_stats WHERE singleton=1")?
        .query_row([], |row| row.get(0))
        .unwrap_or(0);
    if total_bytes <= max_local_event_bytes {
        return Ok(());
    }

    while total_bytes > max_local_event_bytes {
        let batch: Vec<(i64, i64)> = {
            let mut stmt = connection.prepare_cached(
                "SELECT cursor, LENGTH(CAST(payload_json AS BLOB))
                 FROM local_events WHERE cursor<?1 ORDER BY cursor ASC LIMIT 64",
            )?;
            let rows = stmt.query_map([latest_cursor], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };
        if batch.is_empty() {
            break;
        }
        let mut drop_up_to = 0i64;
        let mut dropped_bytes = 0i64;
        for (cursor, bytes) in batch {
            drop_up_to = cursor;
            dropped_bytes += bytes;
            if total_bytes.saturating_sub(dropped_bytes) <= max_local_event_bytes {
                break;
            }
        }
        connection
            .prepare_cached("DELETE FROM local_events WHERE cursor<=?1")?
            .execute([drop_up_to])?;
        connection
            .prepare_cached("DELETE FROM local_snapshot_cursors WHERE cursor<=?1")?
            .execute([drop_up_to])?;
        total_bytes = total_bytes.saturating_sub(dropped_bytes);
    }

    connection
        .prepare_cached("UPDATE local_event_stats SET total_bytes=?1 WHERE singleton=1")?
        .execute([total_bytes])?;
    Ok(())
}

pub(crate) const AUTO_VACUUM_FREELIST_THRESHOLD: i64 = 64;
pub(crate) const AUTO_VACUUM_PAGE_BATCH: usize = 256;

/// Drains `PRAGMA incremental_vacuum(pages)` row-by-row so all freed pages are reclaimed,
/// then passively checkpoints WAL and shrinks SQLite's page cache.
pub(crate) fn reclaim_incremental_pages(connection: &Connection, pages: usize) -> Result<()> {
    {
        let mut stmt = connection.prepare(&format!("PRAGMA incremental_vacuum({pages});"))?;
        let mut rows = stmt.query([])?;
        while rows.next()?.is_some() {}
    }
    connection.execute_batch("PRAGMA wal_checkpoint(PASSIVE); PRAGMA shrink_memory;")?;
    Ok(())
}

/// Runs incremental vacuum and shrinks SQLite heap cache once `freelist_count` reaches `min_pages`.
/// Must be called outside an active SQLite transaction.
pub(crate) fn reclaim_freelist_if_needed(connection: &Connection, min_pages: i64, pages: usize) {
    let freelist: i64 = connection
        .query_row("PRAGMA freelist_count;", [], |row| row.get(0))
        .unwrap_or(0);
    if freelist >= min_pages {
        let _ = reclaim_incremental_pages(connection, pages);
    }
}

#[test]
fn startup_bounds_reclamation_and_preserves_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("journal.db");
    let journal = RemoteJournal::open(&db).unwrap();
    let free_pages = |journal: &RemoteJournal| -> i64 {
        journal
            .connection
            .pragma_query_value(None, "freelist_count", |r| r.get(0))
            .unwrap()
    };
    journal
        .connection
        .execute_batch(
            "CREATE TABLE scratch(data BLOB);
         INSERT INTO scratch VALUES (zeroblob(8388608));
         INSERT INTO remote_sessions VALUES ('hub', 'native', '{}');
         DROP TABLE scratch;",
        )
        .unwrap();
    let before = free_pages(&journal);
    assert!(before > STARTUP_VACUUM_PAGES as i64);
    drop(journal);

    let reopened = RemoteJournal::open(&db).unwrap();
    assert_eq!(before - free_pages(&reopened), STARTUP_VACUUM_PAGES as i64);
    let id: String = reopened
        .connection
        .query_row(
            "SELECT native_id FROM remote_sessions WHERE hub_id='hub'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(id, "native");
}
