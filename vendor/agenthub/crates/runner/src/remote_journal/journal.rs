use super::*;

pub struct RemoteJournal {
    pub(crate) connection: Connection,
    pub(crate) max_local_events: i64,
    pub(crate) max_local_event_bytes: i64,
    pub(crate) reclaim_ops: u32,
    pub(crate) cached_sent: Option<i64>,
    pub(crate) cached_acked: Option<i64>,
    pub(crate) cached_max_outbox: Option<i64>,
    pub(crate) cached_inbound_received: Option<i64>,
    pub(crate) outbox_cache: OutboxCache,
}

impl RemoteJournal {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_with_retention_limits(
            path,
            DEFAULT_MAX_LOCAL_EVENTS as usize,
            DEFAULT_MAX_LOCAL_EVENT_BYTES as usize,
        )
    }

    pub fn open_with_event_retention(
        path: impl AsRef<Path>,
        max_local_events: usize,
    ) -> Result<Self> {
        Self::open_with_retention_limits(
            path,
            max_local_events,
            DEFAULT_MAX_LOCAL_EVENT_BYTES as usize,
        )
    }

    pub fn open_with_retention_limits(
        path: impl AsRef<Path>,
        max_local_events: usize,
        max_local_event_bytes: usize,
    ) -> Result<Self> {
        let mut connection = Connection::open(path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        // One daemon per journal. Holding SQLite's exclusive lock prevents two
        // independent Hosts from dispatching the same persisted command.
        connection.execute_batch(
            "PRAGMA locking_mode=EXCLUSIVE;
             PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA temp_store=FILE;
             PRAGMA cache_size=-256;
             PRAGMA mmap_size=0;",
        )?;
        // Enable incremental auto-vacuum so trimmed events and acknowledged outbox
        // rows return freed SQLite pages without full-file `VACUUM` stalls.
        let auto_vacuum: i64 = connection.query_row("PRAGMA auto_vacuum;", [], |row| row.get(0))?;
        if auto_vacuum != 2 {
            connection.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")?;
        }
        connection.execute_batch(
            "BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS remote_commands (
                cmd_id TEXT PRIMARY KEY, command_json TEXT NOT NULL, receipt_json TEXT);
            CREATE TABLE IF NOT EXISTS remote_sessions (
                hub_id TEXT PRIMARY KEY, native_id TEXT NOT NULL UNIQUE, binding_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS remote_outbox (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS local_events (
                cursor INTEGER PRIMARY KEY AUTOINCREMENT, payload_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS local_event_stats (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), total_bytes INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS local_snapshot_cursors (
                hub_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS remote_watermarks (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), sent INTEGER NOT NULL, acked INTEGER NOT NULL);
            INSERT OR IGNORE INTO remote_watermarks VALUES (1,0,0);
            CREATE TABLE IF NOT EXISTS remote_inbound (singleton INTEGER PRIMARY KEY CHECK(singleton=1), received INTEGER NOT NULL);
            INSERT OR IGNORE INTO remote_inbound VALUES (1,0);
            CREATE TABLE IF NOT EXISTS remote_inbound_commands (
                seq INTEGER PRIMARY KEY, cmd_id TEXT NOT NULL, command_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS remote_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), device_id TEXT NOT NULL, server TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS session_mirror_state (
                hub_id TEXT PRIMARY KEY, items_hash BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS remote_authorized_workspaces (
                path TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
            COMMIT;",
        )?;
        let max_local_events = i64::try_from(max_local_events)
            .unwrap_or(MAX_CONFIGURED_LOCAL_EVENTS)
            .clamp(1, MAX_CONFIGURED_LOCAL_EVENTS);
        let max_local_event_bytes = i64::try_from(max_local_event_bytes)
            .unwrap_or(MAX_CONFIGURED_LOCAL_EVENT_BYTES)
            .clamp(1_024, MAX_CONFIGURED_LOCAL_EVENT_BYTES);
        retention::initialize_and_compact_local_events(
            &mut connection,
            max_local_events,
            max_local_event_bytes,
        )?;
        Ok(Self {
            connection,
            max_local_events,
            max_local_event_bytes,
            reclaim_ops: 0,
            cached_sent: None,
            cached_acked: None,
            cached_max_outbox: None,
            cached_inbound_received: None,
            outbox_cache: OutboxCache::default(),
        })
    }

    pub fn bind_identity(&mut self, device_id: &str, server: &str) -> Result<()> {
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "INSERT OR IGNORE INTO remote_identity VALUES (1,?1,?2)",
            params![device_id, server],
        )?;
        let stored: (String, String) = transaction.query_row(
            "SELECT device_id,server FROM remote_identity WHERE singleton=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if stored.0 != device_id {
            // If re-opening in local/offline mode, keep the existing database without error.
            if (stored.1 == "local://agenthub" || stored.1.trim().is_empty())
                && (server == "local://agenthub" || server.trim().is_empty())
            {
                transaction.execute(
                    "UPDATE remote_identity SET device_id=?1 WHERE singleton=1",
                    params![device_id],
                )?;
                transaction.commit()?;
                return Ok(());
            }
            return Err(JournalError::IdentityMismatch);
        }
        // If re-opening in local/offline mode, keep the existing database without error.
        if server == "local://agenthub" || server.trim().is_empty() {
            transaction.commit()?;
            return Ok(());
        }
        if stored.1 == "local://agenthub" || stored.1.trim().is_empty() {
            transaction.execute(
                "UPDATE remote_identity SET server=?1 WHERE singleton=1",
                params![server],
            )?;
        } else if stored.1 != server {
            return Err(JournalError::IdentityMismatch);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn rebind_server_if_local(&mut self, new_server: &str) -> Result<()> {
        let transaction = self.connection.transaction()?;
        let stored: Option<(String, String)> = transaction
            .query_row(
                "SELECT device_id,server FROM remote_identity WHERE singleton=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((_device_id, server)) = stored {
            if server == new_server {
                transaction.commit()?;
                return Ok(());
            }
            if server != "local://agenthub" && !server.trim().is_empty() {
                return Err(JournalError::IdentityMismatch);
            }
            transaction.execute(
                "UPDATE remote_identity SET server=?1 WHERE singleton=1",
                params![new_server],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn unbind_server(&mut self) -> Result<()> {
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "UPDATE remote_identity SET server='local://agenthub' WHERE singleton=1",
            [],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn rebind_device_and_server(
        &mut self,
        new_device_id: &str,
        new_server: &str,
    ) -> Result<()> {
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "UPDATE remote_identity SET device_id=?1, server=?2 WHERE singleton=1",
            params![new_device_id, new_server],
        )?;
        transaction.execute("DELETE FROM remote_outbox", [])?;
        transaction.execute("DELETE FROM sqlite_sequence WHERE name='remote_outbox'", [])?;
        transaction.execute(
            "UPDATE remote_watermarks SET sent=0, acked=0 WHERE singleton=1",
            [],
        )?;
        transaction.execute("UPDATE remote_inbound SET received=0 WHERE singleton=1", [])?;
        transaction.execute("DELETE FROM remote_inbound_commands", [])?;
        transaction.commit()?;
        self.invalidate_watermark_cache();
        reclaim_freelist_if_needed(
            &self.connection,
            AUTO_VACUUM_FREELIST_THRESHOLD,
            AUTO_VACUUM_PAGE_BATCH,
        );
        Ok(())
    }

    pub(crate) fn invalidate_watermark_cache(&mut self) {
        self.cached_sent = None;
        self.cached_acked = None;
        self.cached_max_outbox = None;
        self.cached_inbound_received = None;
        self.clear_outbox_cache();
    }

    pub(crate) fn clear_outbox_cache(&mut self) {
        self.outbox_cache.clear();
    }

    pub(crate) fn push_outbox_cache(&mut self, seq: i64, payload: Value, byte_len: usize) {
        self.cached_max_outbox = Some(seq);
        self.outbox_cache.push(seq, payload, byte_len);
    }

    pub(crate) fn prune_outbox_cache_through(&mut self, acked_seq: i64) {
        self.outbox_cache.prune_through(acked_seq);
    }

    pub fn bindings(&self) -> Result<Vec<SessionBinding>> {
        self.stored_bindings(true)
    }

    pub fn snapshot(&self) -> Result<JournalSnapshot> {
        Ok(JournalSnapshot {
            sessions: self.stored_bindings(true)?,
            pending_approvals: Vec::new(),
            pending_questions: Vec::new(),
            cursor: self.latest_event_cursor()?,
        })
    }

    pub fn events_after(&self, after_cursor: i64, limit: usize) -> Result<EventsAfter> {
        let (earliest, latest): (Option<i64>, Option<i64>) = self
            .connection
            .prepare_cached("SELECT MIN(cursor),MAX(cursor) FROM local_events")?
            .query_row([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        let latest = latest.unwrap_or(0);
        let earliest = earliest.unwrap_or(latest + 1);
        if after_cursor < 0
            || after_cursor > latest
            || (earliest <= latest && after_cursor < earliest - 1)
        {
            return Ok(EventsAfter::SnapshotRequired {
                snapshot: self.snapshot()?,
            });
        }

        let mut statement = self.connection.prepare_cached(
            "SELECT cursor,payload_json FROM local_events WHERE cursor>?1 ORDER BY cursor LIMIT ?2",
        )?;
        let rows = statement
            .query_map(params![after_cursor, limit.clamp(1, 256) as i64], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })?;
        let mut events = Vec::new();
        for row in rows {
            let (cursor, payload) = row?;
            events.push(JournalEvent {
                cursor,
                payload: serde_json::from_str(&payload)?,
            });
        }
        let cursor = events.last().map_or(after_cursor, |event| event.cursor);
        Ok(EventsAfter::Events { events, cursor })
    }

    pub(crate) fn latest_event_cursor(&self) -> Result<i64> {
        Ok(self
            .connection
            .prepare_cached("SELECT COALESCE(MAX(cursor),0) FROM local_events")?
            .query_row([], |row| row.get(0))?)
    }

    pub(crate) fn stored_bindings(&self, detached: bool) -> Result<Vec<SessionBinding>> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT binding_json FROM remote_sessions ORDER BY hub_id")?;
        statement
            .query_map([], |row| row.get::<_, String>(0))?
            .map(|row| {
                let mut binding: SessionBinding = serde_json::from_str(&row?)?;
                if detached {
                    // A registry row does not prove the previous native process is alive.
                    binding.control_connected = false;
                    binding.execution_state = ExecutionState::Unknown;
                }
                Ok(binding)
            })
            .collect()
    }

    pub fn pending(&self, after: i64, limit: usize) -> Result<Vec<(i64, Value)>> {
        let capped = limit.min(256);
        if capped == 0 {
            return Ok(Vec::new());
        }
        if let Some(max_seq) = self.cached_max_outbox
            && after >= max_seq
        {
            return Ok(Vec::new());
        }
        if let Some(cached) = self.outbox_cache.read_after(after, capped) {
            return Ok(cached);
        }
        let mut statement = self.connection.prepare_cached(
            "SELECT seq,payload_json FROM remote_outbox WHERE seq>?1 ORDER BY seq LIMIT ?2",
        )?;
        statement
            .query_map(params![after, capped as i64], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })?
            .map(|row| {
                let (seq, payload) = row?;
                Ok((seq, serde_json::from_str(&payload)?))
            })
            .collect()
    }

    pub fn watermarks(&self) -> Result<(i64, i64)> {
        if let (Some(sent), Some(acked)) = (self.cached_sent, self.cached_acked) {
            return Ok((sent, acked));
        }
        Ok(self
            .connection
            .prepare_cached("SELECT sent,acked FROM remote_watermarks WHERE singleton=1")?
            .query_row([], |row| Ok((row.get(0)?, row.get(1)?)))?)
    }

    pub fn received_command_seq(&self) -> Result<i64> {
        if let Some(cached) = self.cached_inbound_received {
            return Ok(cached);
        }
        Ok(self
            .connection
            .prepare_cached("SELECT received FROM remote_inbound WHERE singleton=1")?
            .query_row([], |row| row.get(0))?)
    }

    pub fn mark_sent(&mut self, seq: i64) -> Result<()> {
        let (sent, _) = self.watermarks()?;
        if seq <= sent {
            return Ok(());
        }
        if seq != sent + 1 {
            return Err(JournalError::InvalidAck);
        }
        self.mark_sent_through(seq)
    }

    /// Advances the durable `sent` watermark across a contiguous batch `(sent..=seq]`
    /// in a single SQLite write instead of fsyncing once per outbox row.
    pub fn mark_sent_through(&mut self, seq: i64) -> Result<()> {
        if seq < 0 {
            return Err(JournalError::InvalidAck);
        }
        if let Some(cached_sent) = self.cached_sent {
            if seq <= cached_sent {
                return Ok(());
            }
            if self.cached_max_outbox.is_some_and(|max_seq| seq <= max_seq) {
                self.connection
                    .prepare_cached("UPDATE remote_watermarks SET sent=?1 WHERE singleton=1")?
                    .execute([seq])?;
                self.cached_sent = Some(seq);
                return Ok(());
            }
        }
        let transaction = self.connection.transaction()?;
        let (sent, acked, max_outbox_seq, present): (i64, i64, i64, i64) = {
            let mut stmt = transaction.prepare_cached(
                "SELECT w.sent, w.acked,
                        (SELECT COALESCE(MAX(seq), 0) FROM remote_outbox),
                        (SELECT COUNT(*) FROM remote_outbox WHERE seq>w.sent AND seq<=?1)
                 FROM remote_watermarks w WHERE w.singleton=1",
            )?;
            stmt.query_row([seq], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
        };
        self.cached_sent = Some(sent);
        self.cached_acked = Some(acked);
        self.cached_max_outbox = Some(max_outbox_seq);
        if seq <= sent {
            return Ok(());
        }
        if seq > max_outbox_seq || present != (seq - sent) {
            return Err(JournalError::InvalidAck);
        }
        {
            let mut upd = transaction
                .prepare_cached("UPDATE remote_watermarks SET sent=?1 WHERE singleton=1")?;
            upd.execute([seq])?;
        }
        transaction.commit()?;
        self.cached_sent = Some(seq);
        Ok(())
    }

    /// Reconciles `sent` up to `server_seq` on reconnect after validating in O(1)
    /// that `server_seq <= MAX(seq)` in `remote_outbox`.
    pub fn reconcile_sent_through(&mut self, server_seq: i64) -> Result<()> {
        self.mark_sent_through(server_seq)
    }

    pub fn acknowledge(&mut self, seq: i64) -> Result<()> {
        let (sent, acked) = self.watermarks()?;
        if seq < 0 || seq > sent {
            return Err(JournalError::InvalidAck);
        }
        if seq <= acked {
            return Ok(());
        }
        let transaction = self.connection.transaction()?;
        {
            let mut upd = transaction
                .prepare_cached("UPDATE remote_watermarks SET acked=?1 WHERE singleton=1")?;
            upd.execute([seq])?;
            let mut del = transaction.prepare_cached("DELETE FROM remote_outbox WHERE seq<=?1")?;
            del.execute([seq])?;
        }
        transaction.commit()?;
        self.cached_sent = Some(sent);
        self.cached_acked = Some(seq);
        self.prune_outbox_cache_through(seq);
        self.maybe_reclaim_freelist();
        Ok(())
    }

    pub(crate) fn maybe_reclaim_freelist(&mut self) {
        self.reclaim_ops = self.reclaim_ops.wrapping_add(1);
        if self.reclaim_ops.is_multiple_of(256) {
            reclaim_freelist_if_needed(
                &self.connection,
                AUTO_VACUUM_FREELIST_THRESHOLD,
                AUTO_VACUUM_PAGE_BATCH,
            );
        }
    }

    /// Quarantines a single unacknowledged outbox frame at `seq` that was repeatedly
    /// rejected by the Gateway with WebSocket Close(1008) policy violation, preserving
    /// contiguous sequence numbering so subsequent events are never permanently blocked.
    ///
    /// An orphaned receipt can be replaced if its outcome remains in the local
    /// command journal for an idempotent retry.
    /// Event frames first have their `raw` payload stripped; if an already raw-less
    /// event or non-event frame still fails, it is replaced with a minimal schema-valid
    /// diagnostic marker event.
    pub fn quarantine_poison_outbox_frame(&mut self, seq: i64, reason: &str) -> Result<bool> {
        let (_, acked) = self.watermarks()?;
        if seq <= acked {
            return Ok(false);
        }
        let payload_json: Option<String> = self
            .connection
            .query_row(
                "SELECT payload_json FROM remote_outbox WHERE seq=?1",
                [seq],
                |row| row.get(0),
            )
            .optional()?;
        let Some(raw_json) = payload_json else {
            return Ok(false);
        };
        let mut payload: Value = serde_json::from_str(&raw_json).unwrap_or(Value::Null);
        if payload.get("type").and_then(Value::as_str) == Some("receipt") {
            if reason != "unknown_command_receipt" {
                return Ok(false);
            }
            let Some(command_id) = payload["receipt"]["client_cmd_id"].as_str() else {
                return Ok(false);
            };
            let stored: bool = self.connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM remote_commands WHERE cmd_id=?1 AND receipt_json IS NOT NULL)",
                [command_id],
                |row| row.get(0),
            )?;
            if !stored {
                return Ok(false);
            }
        }
        let replacement = if payload.get("type").and_then(Value::as_str) == Some("event")
            && payload
                .get_mut("event")
                .and_then(Value::as_object_mut)
                .is_some_and(|ev| ev.remove("raw").is_some())
        {
            payload
        } else {
            json!({
                "type": "event",
                "event": {
                    "event_id": format!("quarantined-seq-{seq}"),
                    "host_generation": "quarantine",
                    "kind": "outbox/quarantined"
                }
            })
        };
        let encoded = serde_json::to_string(&replacement)?;
        let tx = self.connection.transaction()?;
        tx.execute(
            "UPDATE remote_outbox SET payload_json=?1 WHERE seq=?2",
            params![encoded, seq],
        )?;
        tx.commit()?;
        self.clear_outbox_cache();
        Ok(true)
    }

    pub fn rebase_outbox_after_gateway_rewind(
        &mut self,
        server_seq: i64,
        ready: &Value,
    ) -> Result<()> {
        let (_, acked) = self.watermarks()?;
        if !(0..acked).contains(&server_seq) {
            return Err(JournalError::InvalidAck);
        }
        let ready_json = serde_json::to_string(ready)?;
        let transaction = self.connection.transaction()?;
        transaction.execute("UPDATE remote_outbox SET seq=-seq", [])?;
        transaction.execute(
            "UPDATE remote_outbox SET seq=?1+(-seq-?2)",
            params![server_seq, acked],
        )?;
        transaction.execute("DELETE FROM sqlite_sequence WHERE name='remote_outbox'", [])?;
        transaction.execute(
            "INSERT INTO sqlite_sequence (name, seq)
             SELECT 'remote_outbox', COALESCE(MAX(seq), ?1) FROM remote_outbox",
            [server_seq],
        )?;
        transaction.execute(
            "UPDATE remote_watermarks SET sent=?1, acked=?1 WHERE singleton=1",
            [server_seq],
        )?;
        transaction.execute(
            "INSERT INTO remote_outbox(payload_json) VALUES (?1)",
            [ready_json],
        )?;
        transaction.commit()?;
        self.invalidate_watermark_cache();
        Ok(())
    }

    /// Moves the applied-command watermark to `seq` and forgets everything above it.
    ///
    /// Used when the Gateway's command journal is authoritative about a shorter
    /// history than this Host remembers — a rebuilt Gateway database, a moved
    /// server, or a re-pair. Commands above the new watermark were written for a
    /// journal that no longer exists, so keeping their rows would only make the
    /// next command at those sequences look like a conflict.
    pub fn reset_inbound_command_seq(&mut self, seq: i64) -> Result<()> {
        if seq < 0 {
            return Err(JournalError::InvalidAck);
        }
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "UPDATE remote_inbound SET received=?1 WHERE singleton=1",
            [seq],
        )?;
        transaction.execute("DELETE FROM remote_inbound_commands WHERE seq>?1", [seq])?;
        transaction.commit()?;
        self.cached_inbound_received = Some(seq);
        reclaim_freelist_if_needed(
            &self.connection,
            AUTO_VACUUM_FREELIST_THRESHOLD,
            AUTO_VACUUM_PAGE_BATCH,
        );
        Ok(())
    }

    /// Loads the last persisted `history/snapshot` content hash for each
    /// active session binding so `LiveTranscriptMirror` detects transcript
    /// progress that occurred while Runner was restarting or offline.
    ///
    /// Sessions missing from `session_mirror_state` (e.g. upgrading an older
    /// journal DB) are backfilled once from `local_events`.
    pub fn load_mirror_snapshot_hashes(
        &mut self,
    ) -> Result<std::collections::HashMap<String, [u8; 32]>> {
        use std::collections::{HashMap, HashSet};

        let active_ids: HashSet<String> = {
            let mut stmt = self
                .connection
                .prepare("SELECT hub_id FROM remote_sessions")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<std::result::Result<HashSet<_>, _>>()?
        };
        self.connection.execute(
            "DELETE FROM session_mirror_state WHERE hub_id NOT IN (SELECT hub_id FROM remote_sessions)",
            [],
        )?;
        let mut hashes = HashMap::<String, [u8; 32]>::new();
        {
            let mut stmt = self
                .connection
                .prepare("SELECT hub_id, items_hash FROM session_mirror_state")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })?;
            for row in rows {
                let (hub_id, bytes) = row?;
                if active_ids.contains(&hub_id)
                    && let Ok(arr) = <[u8; 32]>::try_from(bytes.as_slice())
                {
                    hashes.insert(hub_id, arr);
                }
            }
        }
        let mut missing: HashSet<String> = active_ids
            .into_iter()
            .filter(|id| !hashes.contains_key(id))
            .collect();
        if !missing.is_empty() {
            let mut backfilled = Vec::<(String, [u8; 32])>::new();
            {
                let mut stmt = self.connection.prepare(
                    r#"SELECT payload_json FROM local_events WHERE payload_json LIKE '%"history/snapshot"%' ORDER BY cursor DESC"#,
                )?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let payload_json: String = row.get(0)?;
                    let Ok(payload) = serde_json::from_str::<Value>(&payload_json) else {
                        continue;
                    };
                    if let Some((hub_id, hash)) = extract_snapshot_mirror_hash(&payload)
                        && missing.remove(hub_id)
                    {
                        hashes.insert(hub_id.to_owned(), hash);
                        backfilled.push((hub_id.to_owned(), hash));
                        if missing.is_empty() {
                            break;
                        }
                    }
                }
            }
            if !backfilled.is_empty() {
                let tx = self.connection.transaction()?;
                for (hub_id, hash) in &backfilled {
                    tx.execute(
                        "INSERT INTO session_mirror_state(hub_id,items_hash) VALUES (?1,?2) ON CONFLICT(hub_id) DO UPDATE SET items_hash=excluded.items_hash",
                        params![hub_id, hash.as_slice()],
                    )?;
                }
                tx.commit()?;
            }
        }
        Ok(hashes)
    }

    /// Reclaims up to `max_pages` freed pages and releases SQLite page-cache memory.
    pub fn reclaim_space(&mut self, max_pages: usize) -> Result<()> {
        reclaim_incremental_pages(&self.connection, max_pages)
    }

    /// Releases SQLite page-cache allocations and trims empty outbox ring buffers.
    pub fn shrink_memory(&mut self) {
        let _ = self.connection.execute_batch("PRAGMA shrink_memory;");
        self.outbox_cache.shrink_if_empty();
    }

    /// Persists a dynamically authorized workspace path (capped at 256 newest entries)
    /// so directories chosen from the remote folder browser survive Runner restarts.
    pub fn save_authorized_workspace(&mut self, path: &Path) -> Result<()> {
        let canon = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if crate::remote_network::is_forbidden_workspace_dir(&canon)
            || crate::remote_network::is_forbidden_workspace_dir(path)
        {
            return Ok(());
        }
        let now_ms = chrono::Utc::now().timestamp_millis();
        let path_str = path.to_string_lossy().to_string();
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO remote_authorized_workspaces(path, added_at) VALUES (?1, ?2)
             ON CONFLICT(path) DO UPDATE SET added_at=excluded.added_at",
            params![path_str, now_ms],
        )?;
        tx.execute(
            "DELETE FROM remote_authorized_workspaces
             WHERE path NOT IN (
                SELECT path FROM remote_authorized_workspaces ORDER BY added_at DESC LIMIT 256
             )",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Loads persisted authorized workspace directories, pruning entries that no longer exist
    /// or fall inside forbidden/sensitive system directories.
    pub fn load_authorized_workspaces(&mut self) -> Result<Vec<std::path::PathBuf>> {
        let rows: Vec<String> = {
            let mut stmt = self.connection.prepare(
                "SELECT path FROM remote_authorized_workspaces ORDER BY added_at DESC LIMIT 256",
            )?;
            let iter = stmt.query_map([], |row| row.get::<_, String>(0))?;
            iter.collect::<std::result::Result<Vec<_>, _>>()?
        };
        let mut valid = Vec::new();
        let mut stale = Vec::new();
        for raw in rows {
            let pb = std::path::PathBuf::from(&raw);
            if let Ok(canon) = dunce::canonicalize(&pb)
                && canon.is_dir()
                && !crate::remote_network::is_forbidden_workspace_dir(&canon)
            {
                if !valid.contains(&canon) {
                    valid.push(canon);
                }
            } else {
                stale.push(raw);
            }
        }
        if !stale.is_empty() {
            let tx = self.connection.transaction()?;
            for raw in stale {
                let _ = tx.execute(
                    "DELETE FROM remote_authorized_workspaces WHERE path=?1",
                    params![raw],
                );
            }
            tx.commit()?;
        }
        Ok(valid)
    }
}
