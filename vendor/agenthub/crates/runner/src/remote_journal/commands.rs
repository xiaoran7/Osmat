use super::*;

fn same_command_ignoring_generation(stored_json: &str, incoming: &RemoteCommand) -> Result<bool> {
    let stored: RemoteCommand = serde_json::from_str(stored_json)?;
    Ok(stored.client_cmd_id == incoming.client_cmd_id
        && stored.hub_session_id == incoming.hub_session_id
        && stored.command == incoming.command)
}

impl RemoteJournal {
    pub fn begin_command(&mut self, command: &RemoteCommand) -> Result<BeginCommand> {
        let transaction = self.connection.transaction()?;
        let previous: Option<(String, Option<String>)> = transaction
            .query_row(
                "SELECT command_json,receipt_json FROM remote_commands WHERE cmd_id=?1",
                [&command.client_cmd_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((stored, receipt)) = previous {
            let stored: RemoteCommand = serde_json::from_str(&stored)?;
            let receipt = if stored != *command {
                CommandReceipt {
                    client_cmd_id: command.client_cmd_id.clone(),
                    hub_session_id: command.hub_session_id.clone(),
                    status: "rejected".into(),
                    code: Some("command_id_conflict".into()),
                    result: None,
                }
            } else if let Some(receipt) = receipt {
                serde_json::from_str(&receipt)?
            } else {
                CommandReceipt {
                    client_cmd_id: command.client_cmd_id.clone(),
                    hub_session_id: command.hub_session_id.clone(),
                    status: "indeterminate".into(),
                    code: Some("previous_execution_unconfirmed".into()),
                    result: None,
                }
            };
            return Ok(BeginCommand::Existing(receipt));
        }
        transaction.execute(
            "INSERT INTO remote_commands(cmd_id,command_json) VALUES (?1,?2)",
            params![command.client_cmd_id, serde_json::to_string(command)?],
        )?;
        transaction.commit()?;
        Ok(BeginCommand::New)
    }

    pub fn begin_inbound_command(
        &mut self,
        seq: i64,
        command: &RemoteCommand,
    ) -> Result<BeginInboundCommand> {
        let transaction = self.connection.transaction()?;
        let received: i64 = transaction.query_row(
            "SELECT received FROM remote_inbound WHERE singleton=1",
            [],
            |row| row.get(0),
        )?;
        if seq < 1 || seq > received + 1 {
            return Err(JournalError::InvalidAck);
        }
        let serialized = serde_json::to_string(command)?;
        let inbound: Option<(String, String)> = transaction
            .query_row(
                "SELECT cmd_id,command_json FROM remote_inbound_commands WHERE seq=?1",
                [seq],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((stored_id, stored)) = inbound {
            let same_inbound = stored_id == command.client_cmd_id
                && (stored == serialized || same_command_ignoring_generation(&stored, command)?);
            if !same_inbound {
                // The Gateway re-issued a sequence whose previous occupant this
                // journal had already *completed*. That happens when its command
                // journal was rebuilt (database reset, server move, or a
                // re-pair) and its sequence restarted while this journal still
                // remembered the old commands — the watermark was rewound but
                // the rows above it were not. The sequence, not the vanished
                // command, is what the two sides now agree on, so the newer
                // command replaces the row. Without this every reconnect
                // re-delivers the same frame, fails the same comparison, and
                // fences the transport for the life of the process.
                //
                // Two neighbouring cases must keep failing instead:
                // - a mismatch at or below the applied watermark, which is a
                //   real protocol fault about commands already acknowledged;
                // - a stored intent with no receipt, which may have already
                //   executed, so a different command at that sequence could
                //   silently double-execute.
                let completed = transaction
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM remote_commands WHERE cmd_id=?1 AND receipt_json IS NOT NULL)",
                        [&stored_id],
                        |row| row.get::<_, bool>(0),
                    )?;
                if seq <= received || !completed {
                    return Err(JournalError::InvalidAck);
                }
                transaction.execute(
                    "UPDATE remote_inbound_commands SET cmd_id=?2,command_json=?3 WHERE seq=?1",
                    params![seq, command.client_cmd_id, serialized],
                )?;
            }
        } else {
            if seq <= received {
                return Err(JournalError::InvalidAck);
            }
            transaction.execute(
                "INSERT INTO remote_inbound_commands(seq,cmd_id,command_json) VALUES (?1,?2,?3)",
                params![seq, command.client_cmd_id, serialized],
            )?;
        }

        let previous: Option<(String, Option<String>)> = transaction
            .prepare_cached(
                "SELECT command_json,receipt_json FROM remote_commands WHERE cmd_id=?1",
            )?
            .query_row([&command.client_cmd_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        let result = if let Some((stored, receipt)) = previous {
            let same_cmd =
                stored == serialized || same_command_ignoring_generation(&stored, command)?;
            if !same_cmd {
                let conflict = CommandReceipt {
                    client_cmd_id: command.client_cmd_id.clone(),
                    hub_session_id: command.hub_session_id.clone(),
                    status: "rejected".into(),
                    code: Some("command_id_conflict".into()),
                    result: None,
                };
                if seq <= received {
                    BeginInboundCommand::AlreadyCompleted(conflict)
                } else {
                    BeginInboundCommand::CompleteExisting(conflict)
                }
            } else if let Some(receipt) = receipt {
                let receipt = serde_json::from_str(&receipt)?;
                if seq <= received {
                    BeginInboundCommand::AlreadyCompleted(receipt)
                } else {
                    BeginInboundCommand::CompleteExisting(receipt)
                }
            } else {
                BeginInboundCommand::CompleteExisting(CommandReceipt {
                    client_cmd_id: command.client_cmd_id.clone(),
                    hub_session_id: command.hub_session_id.clone(),
                    status: "indeterminate".into(),
                    code: Some("previous_execution_unconfirmed".into()),
                    result: None,
                })
            }
        } else {
            if seq <= received {
                return Err(JournalError::InvalidAck);
            }
            transaction
                .prepare_cached("INSERT INTO remote_commands(cmd_id,command_json) VALUES (?1,?2)")?
                .execute(params![command.client_cmd_id, serialized])?;
            BeginInboundCommand::New
        };
        transaction.commit()?;
        self.cached_inbound_received = Some(received);
        Ok(result)
    }

    pub fn finish_inbound_command(
        &mut self,
        seq: i64,
        receipt: &CommandReceipt,
        sessions: &[SessionBinding],
    ) -> Result<i64> {
        self.store_inbound_receipt_with_events(seq, receipt, sessions, false, &[])
    }

    pub(crate) fn finish_inbound_command_with_events(
        &mut self,
        seq: i64,
        receipt: &CommandReceipt,
        sessions: &[SessionBinding],
        events_batch: &[BatchedAppend<'_>],
    ) -> Result<i64> {
        self.store_inbound_receipt_with_events(seq, receipt, sessions, false, events_batch)
    }

    pub(super) fn finish_recovered_inbound_command(
        &mut self,
        seq: i64,
        receipt: &CommandReceipt,
    ) -> Result<i64> {
        self.store_inbound_receipt_with_events(seq, receipt, &[], true, &[])
    }

    pub(crate) fn replay_inbound_receipt(
        &mut self,
        seq: i64,
        command: &RemoteCommand,
    ) -> Result<()> {
        if seq > self.received_command_seq()? {
            return Err(JournalError::InvalidAck);
        }
        let BeginInboundCommand::AlreadyCompleted(receipt) =
            self.begin_inbound_command(seq, command)?
        else {
            return Err(JournalError::InvalidAck);
        };
        let original = serde_json::to_string(&inbound_receipt_payload(&receipt, false))?;
        let replay = serde_json::to_string(&inbound_receipt_payload(&receipt, true))?;
        self.connection.execute(
            "INSERT INTO remote_outbox(payload_json)
             SELECT ?1 WHERE NOT EXISTS (
               SELECT 1 FROM remote_outbox WHERE payload_json IN (?1, ?2)
             )",
            params![replay, original],
        )?;
        self.cached_max_outbox = None;
        self.clear_outbox_cache();
        Ok(())
    }

    fn store_inbound_receipt_with_events(
        &mut self,
        seq: i64,
        receipt: &CommandReceipt,
        sessions: &[SessionBinding],
        replay: bool,
        events_batch: &[BatchedAppend<'_>],
    ) -> Result<i64> {
        let transaction = self.connection.transaction()?;
        let received: i64 = transaction
            .prepare_cached("SELECT received FROM remote_inbound WHERE singleton=1")?
            .query_row([], |row| row.get(0))?;
        if seq != received + 1 {
            return Err(JournalError::InvalidAck);
        }
        let inbound_cmd_id: Option<String> = transaction
            .prepare_cached("SELECT cmd_id FROM remote_inbound_commands WHERE seq=?1")?
            .query_row([seq], |row| row.get(0))
            .optional()?;
        if inbound_cmd_id.as_deref() != Some(&receipt.client_cmd_id) {
            return Err(JournalError::InvalidAck);
        }
        transaction
            .prepare_cached(
                "UPDATE remote_commands SET receipt_json=?2 WHERE cmd_id=?1 AND receipt_json IS NULL",
            )?
            .execute(params![
                receipt.client_cmd_id,
                serde_json::to_string(receipt)?
            ])?;
        for binding in sessions {
            persist_binding(&transaction, binding)?;
        }
        if !replay
            && receipt.status == "accepted"
            && receipt
                .result
                .as_ref()
                .and_then(|r| r.get("detached"))
                .and_then(Value::as_bool)
                == Some(true)
        {
            delete_binding(&transaction, &receipt.hub_session_id)?;
        }
        let remote_payload = inbound_receipt_payload(receipt, replay);
        let remote_json = serde_json::to_string(&remote_payload)?;
        let remote_len = remote_json.len();
        let mut cached_pushes: Vec<(i64, Value, usize)> =
            Vec::with_capacity(1 + events_batch.len());
        let outbox_seq = {
            let mut ins_outbox = transaction
                .prepare_cached("INSERT INTO remote_outbox(payload_json) VALUES (?1)")?;
            ins_outbox.execute([remote_json.as_str()])?;
            let receipt_seq = transaction.last_insert_rowid();
            cached_pushes.push((receipt_seq, remote_payload, remote_len));
            receipt_seq
        };
        let local_payload = json!({"type":"receipt","receipt":receipt});
        let mut last_cursor = retention::insert_local_event_row(&transaction, &local_payload)?;
        if !events_batch.is_empty() {
            let mut ins_outbox = transaction
                .prepare_cached("INSERT INTO remote_outbox(payload_json) VALUES (?1)")?;
            for item in events_batch {
                for binding in item.bindings {
                    persist_binding(&transaction, binding)?;
                }
                if let Some(remote) = item.remote {
                    let json_str = serde_json::to_string(remote)?;
                    let len = json_str.len();
                    ins_outbox.execute([json_str.as_str()])?;
                    let ev_seq = transaction.last_insert_rowid();
                    cached_pushes.push((ev_seq, remote.clone(), len));
                }
                last_cursor = retention::insert_local_event_row(&transaction, item.local)?;
            }
        }
        retention::trim_local_events_retained(
            &transaction,
            last_cursor,
            self.max_local_events,
            self.max_local_event_bytes,
        )?;
        transaction
            .prepare_cached("UPDATE remote_inbound SET received=?1 WHERE singleton=1")?
            .execute([seq])?;
        transaction.commit()?;
        self.cached_inbound_received = Some(seq);
        for (s, val, len) in cached_pushes {
            self.push_outbox_cache(s, val, len);
        }
        self.maybe_reclaim_freelist();
        Ok(outbox_seq)
    }

    pub fn finish_local_command(
        &mut self,
        receipt: &CommandReceipt,
        sessions: &[SessionBinding],
    ) -> Result<i64> {
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "UPDATE remote_commands SET receipt_json=?2 WHERE cmd_id=?1",
            params![receipt.client_cmd_id, serde_json::to_string(receipt)?],
        )?;
        for binding in sessions {
            persist_binding(&transaction, binding)?;
        }
        if receipt.status == "accepted"
            && receipt
                .result
                .as_ref()
                .and_then(|r| r.get("detached"))
                .and_then(Value::as_bool)
                == Some(true)
        {
            delete_binding(&transaction, &receipt.hub_session_id)?;
        }
        let payload = json!({"type":"receipt","receipt":receipt});
        let cursor = append_local_event(
            &transaction,
            &payload,
            self.max_local_events,
            self.max_local_event_bytes,
        )?;
        transaction.commit()?;
        Ok(cursor)
    }

    pub fn append_projected(
        &mut self,
        local_payload: &Value,
        remote_payload: &Value,
        sessions: &[SessionBinding],
    ) -> Result<i64> {
        let transaction = self.connection.transaction()?;
        for binding in sessions {
            persist_binding(&transaction, binding)?;
        }
        let encoded_remote = serde_json::to_string(remote_payload)?;
        let remote_len = encoded_remote.len();
        transaction
            .prepare_cached("INSERT INTO remote_outbox(payload_json) VALUES (?1)")?
            .execute([encoded_remote.as_str()])?;
        let seq = transaction.last_insert_rowid();
        append_local_event(
            &transaction,
            local_payload,
            self.max_local_events,
            self.max_local_event_bytes,
        )?;
        transaction.commit()?;
        self.push_outbox_cache(seq, remote_payload.clone(), remote_len);
        reclaim_freelist_if_needed(
            &self.connection,
            AUTO_VACUUM_FREELIST_THRESHOLD,
            AUTO_VACUUM_PAGE_BATCH,
        );
        Ok(seq)
    }

    pub fn append(&mut self, payload: &Value, sessions: &[SessionBinding]) -> Result<i64> {
        self.append_projected(payload, payload, sessions)
    }

    pub fn append_local(&mut self, payload: &Value, sessions: &[SessionBinding]) -> Result<i64> {
        let transaction = self.connection.transaction()?;
        for binding in sessions {
            persist_binding(&transaction, binding)?;
        }
        let cursor = append_local_event(
            &transaction,
            payload,
            self.max_local_events,
            self.max_local_event_bytes,
        )?;
        transaction.commit()?;
        reclaim_freelist_if_needed(
            &self.connection,
            AUTO_VACUUM_FREELIST_THRESHOLD,
            AUTO_VACUUM_PAGE_BATCH,
        );
        Ok(cursor)
    }

    /// Commits a whole poll tick in one transaction.
    ///
    /// Returns the local event cursor of the last appended event. Trimming runs
    /// once against that final cursor, so a batch never drops events it just
    /// wrote the way per-event appends would.
    pub fn append_batch(&mut self, batch: &[BatchedAppend<'_>]) -> Result<i64> {
        if batch.is_empty() {
            return self.latest_event_cursor();
        }
        let transaction = self.connection.transaction()?;
        let mut last = 0i64;
        let mut pushed_remote: Vec<(i64, Value, usize)> = Vec::new();
        {
            let mut ins_outbox = transaction
                .prepare_cached("INSERT INTO remote_outbox(payload_json) VALUES (?1)")?;
            for item in batch {
                for binding in item.bindings {
                    persist_binding(&transaction, binding)?;
                }
                if let Some(remote) = item.remote {
                    let encoded = serde_json::to_string(remote)?;
                    let byte_len = encoded.len();
                    ins_outbox.execute([encoded.as_str()])?;
                    let ev_seq = transaction.last_insert_rowid();
                    pushed_remote.push((ev_seq, remote.clone(), byte_len));
                }
                last = retention::insert_local_event_row(&transaction, item.local)?;
            }
        }
        retention::trim_local_events_retained(
            &transaction,
            last,
            self.max_local_events,
            self.max_local_event_bytes,
        )?;
        transaction.commit()?;
        for (ev_seq, payload, byte_len) in pushed_remote {
            self.push_outbox_cache(ev_seq, payload, byte_len);
        }
        self.maybe_reclaim_freelist();
        Ok(last)
    }

    pub fn enqueue_remote(&mut self, payload: &Value) -> Result<i64> {
        let serialized = serde_json::to_string(payload)?;
        if payload.get("type").and_then(Value::as_str) == Some("ready") {
            let transaction = self.connection.transaction()?;
            let sent: i64 = transaction.query_row(
                "SELECT sent FROM remote_watermarks WHERE singleton=1",
                [],
                |row| row.get(0),
            )?;
            let tail: Option<(i64, String)> = transaction
                .query_row(
                    "SELECT seq,payload_json FROM remote_outbox ORDER BY seq DESC LIMIT 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            if let Some((last_seq, last_json)) = tail
                && last_seq > sent
                && is_ready_outbox_json(&last_json)
            {
                transaction
                    .prepare_cached("UPDATE remote_outbox SET payload_json=?1 WHERE seq=?2")?
                    .execute(params![serialized.as_str(), last_seq])?;
                transaction.commit()?;
                self.clear_outbox_cache();
                return Ok(last_seq);
            }
            let byte_len = serialized.len();
            transaction
                .prepare_cached("INSERT INTO remote_outbox(payload_json) VALUES (?1)")?
                .execute([serialized.as_str()])?;
            let seq = transaction.last_insert_rowid();
            transaction.commit()?;
            self.push_outbox_cache(seq, payload.clone(), byte_len);
            return Ok(seq);
        }
        let byte_len = serialized.len();
        self.connection
            .prepare_cached("INSERT INTO remote_outbox(payload_json) VALUES (?1)")?
            .execute([serialized.as_str()])?;
        let seq = self.connection.last_insert_rowid();
        self.push_outbox_cache(seq, payload.clone(), byte_len);
        Ok(seq)
    }

    /// Collapses redundant trailing un-acked `ready` snapshots after the Gateway
    /// reports its authoritative `acked_seq` watermark on reconnect.
    ///
    /// Keeps the latest `ready` payload at the earliest contiguous sequence of the
    /// trailing `ready` run so `seq == server_seq + 1` stays strictly contiguous
    /// without leaving any sequence gaps.
    pub fn compact_unacked_ready_outbox(&mut self, acked_seq: i64) -> Result<usize> {
        if acked_seq < 0 {
            return Err(JournalError::InvalidAck);
        }
        let transaction = self.connection.transaction()?;
        let rows: Vec<(i64, String)> = {
            let mut stmt = transaction.prepare(
                "SELECT seq,payload_json FROM remote_outbox WHERE seq>?1 ORDER BY seq ASC",
            )?;
            let mapped = stmt.query_map([acked_seq], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };
        let mut suffix_start = rows.len();
        while suffix_start > 0 && is_ready_outbox_json(&rows[suffix_start - 1].1) {
            suffix_start -= 1;
        }
        let suffix_len = rows.len() - suffix_start;
        if suffix_len < 2 {
            return Ok(0);
        }
        let first_ready_seq = rows[suffix_start].0;
        let latest_payload = &rows[rows.len() - 1].1;
        transaction.execute(
            "UPDATE remote_outbox SET payload_json=?1 WHERE seq=?2",
            params![latest_payload, first_ready_seq],
        )?;
        transaction.execute("DELETE FROM remote_outbox WHERE seq>?1", [first_ready_seq])?;
        transaction.execute("DELETE FROM sqlite_sequence WHERE name='remote_outbox'", [])?;
        transaction.execute(
            "INSERT INTO sqlite_sequence(name,seq) VALUES ('remote_outbox',?1)",
            [first_ready_seq],
        )?;
        let sent: i64 = transaction.query_row(
            "SELECT sent FROM remote_watermarks WHERE singleton=1",
            [],
            |row| row.get(0),
        )?;
        let clamped_sent = sent.min(first_ready_seq - 1).max(acked_seq);
        if clamped_sent != sent {
            transaction.execute(
                "UPDATE remote_watermarks SET sent=?1 WHERE singleton=1",
                [clamped_sent],
            )?;
        }
        transaction.commit()?;
        self.invalidate_watermark_cache();
        reclaim_freelist_if_needed(
            &self.connection,
            AUTO_VACUUM_FREELIST_THRESHOLD,
            AUTO_VACUUM_PAGE_BATCH,
        );
        Ok(suffix_len - 1)
    }
}

fn inbound_receipt_payload(receipt: &CommandReceipt, replay: bool) -> Value {
    let mut payload = json!({"type":"receipt","receipt":projected_remote_receipt(receipt)});
    if replay {
        payload["receipt_replay"] = Value::Bool(true);
    }
    payload
}

fn is_ready_outbox_json(raw: &str) -> bool {
    // Fast rejection: avoid parsing multi-hundred-KB non-ready JSON frames.
    if !raw.contains("\"ready\"") {
        return false;
    }
    #[derive(serde::Deserialize)]
    struct FrameType<'a> {
        #[serde(borrow, rename = "type")]
        kind: Option<std::borrow::Cow<'a, str>>,
    }
    serde_json::from_str::<FrameType<'_>>(raw)
        .ok()
        .is_some_and(|f| f.kind.as_deref() == Some("ready"))
}
