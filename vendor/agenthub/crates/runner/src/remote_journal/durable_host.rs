use super::*;
use crate::remote_host::HostEvent;

// Keep every native event in the local journal. Combine only consecutive wire
// deltas from the same poll, before the outbox allocates sequence numbers.
fn remote_batch(events: &[HostEvent], enabled: bool) -> Result<Vec<Option<Value>>> {
    let mut frames = Vec::with_capacity(events.len());
    let mut last = None;
    for event in events {
        if !enabled {
            frames.push(None);
            continue;
        }
        let frame = projected_remote_event(event)?;
        if let Some(index) = last
            && let Some(previous) = &mut frames[index]
            && append_delta(previous, &frame)
        {
            frames.push(None);
            continue;
        }
        last = Some(frames.len());
        frames.push(Some(frame));
    }
    Ok(frames)
}

fn append_delta(previous: &mut Value, next: &Value) -> bool {
    let a = &mut previous["event"];
    let b = &next["event"];
    let Some(delta) = b.pointer("/raw/params/delta").and_then(Value::as_str) else {
        return false;
    };
    if b["kind"] != "item/commandExecution/outputDelta"
        || a["kind"] != b["kind"]
        || !b["raw"]["params"]["itemId"].is_string()
        || !b["raw"]["params"]["turnId"].is_string()
        || a["hub_session_id"].is_null()
        || a["hub_session_id"] != b["hub_session_id"]
        || a["provider_session_id"] != b["provider_session_id"]
        || a["host_generation"] != b["host_generation"]
        || a["binding"] != b["binding"]
        || a.pointer("/raw/params/itemId") != b.pointer("/raw/params/itemId")
        || a.pointer("/raw/params/turnId") != b.pointer("/raw/params/turnId")
    {
        return false;
    }
    let Some(Value::String(text)) = a.pointer_mut("/raw/params/delta") else {
        return false;
    };
    if text.len() + delta.len() > 64 * 1024 {
        return false;
    }
    text.push_str(delta);
    true
}

pub struct DurableHost<T: NativeTransport> {
    pub host: NativeSessionHost<T>,
    pub journal: RemoteJournal,
}

impl<T: NativeTransport> DurableHost<T> {
    pub fn new(mut host: NativeSessionHost<T>, mut journal: RemoteJournal) -> Result<Self> {
        host.restore_detached(journal.bindings()?);
        let mirror_hashes = journal.load_mirror_snapshot_hashes()?;
        if !mirror_hashes.is_empty() {
            host.seed_restored_mirror_hashes(mirror_hashes);
        }
        let detached = host.sessions();
        if !detached.is_empty() {
            let tx = journal.connection.transaction()?;
            for binding in &detached {
                persist_binding(&tx, binding)?;
            }
            tx.commit()?;
        }
        Ok(Self { host, journal })
    }

    pub fn snapshot(&self) -> Result<JournalSnapshot> {
        let mut snapshot = self.journal.snapshot()?;
        snapshot.sessions = self.host.sessions();
        snapshot.pending_approvals = self.host.pending_approvals();
        snapshot.pending_questions = self.host.pending_questions();
        Ok(snapshot)
    }

    pub fn events_after(&self, after_cursor: i64, limit: usize) -> Result<EventsAfter> {
        let mut result = self.journal.events_after(after_cursor, limit)?;
        if let EventsAfter::SnapshotRequired { snapshot } = &mut result {
            snapshot.sessions = self.host.sessions();
            snapshot.pending_approvals = self.host.pending_approvals();
            snapshot.pending_questions = self.host.pending_questions();
        }
        Ok(result)
    }

    pub fn handle_inbound_command(
        &mut self,
        seq: i64,
        command: RemoteCommand,
    ) -> Result<CommandReceipt> {
        match self.journal.begin_inbound_command(seq, &command)? {
            BeginInboundCommand::AlreadyCompleted(receipt) => Ok(receipt),
            BeginInboundCommand::CompleteExisting(receipt) => {
                self.journal
                    .finish_recovered_inbound_command(seq, &receipt)?;
                Ok(receipt)
            }
            BeginInboundCommand::New => {
                let hub_id = command.hub_session_id.clone();
                let receipt = self.host.handle_command(command);
                let affected: Vec<SessionBinding> =
                    self.host.session_binding(&hub_id).into_iter().collect();
                self.journal
                    .finish_inbound_command(seq, &receipt, &affected)?;
                Ok(receipt)
            }
        }
    }

    /// Executes an inbound command and immediately drains newly emitted host
    /// events (`turn/started`, `item/completed` `userMessage`, `history/snapshot`)
    /// into the **same** SQLite transaction so sending a prompt pays only one
    /// commit instead of two and persists only the affected session binding.
    pub fn handle_inbound_command_and_poll(
        &mut self,
        seq: i64,
        command: RemoteCommand,
        remote_enabled: bool,
    ) -> Result<CommandReceipt> {
        match self.journal.begin_inbound_command(seq, &command)? {
            BeginInboundCommand::AlreadyCompleted(receipt) => Ok(receipt),
            BeginInboundCommand::CompleteExisting(receipt) => {
                self.journal
                    .finish_recovered_inbound_command(seq, &receipt)?;
                Ok(receipt)
            }
            BeginInboundCommand::New => {
                let hub_id = command.hub_session_id.clone();
                let receipt = self.host.handle_command(command);
                let affected: Vec<SessionBinding> =
                    self.host.session_binding(&hub_id).into_iter().collect();
                let polled = self.host.poll().unwrap_or_default();
                if polled.is_empty() {
                    self.journal
                        .finish_inbound_command(seq, &receipt, &affected)?;
                } else {
                    let mut local_payloads = Vec::with_capacity(polled.len());
                    let remote_payloads = remote_batch(&polled, remote_enabled)?;
                    let mut binding_refs = Vec::with_capacity(polled.len());
                    for event in &polled {
                        let bindings: Vec<SessionBinding> = event.binding.iter().cloned().collect();
                        local_payloads.push(json!({"type":"event","event":event}));
                        binding_refs.push(bindings);
                    }
                    let batch: Vec<BatchedAppend<'_>> = local_payloads
                        .iter()
                        .zip(remote_payloads.iter())
                        .zip(binding_refs.iter())
                        .map(|((local, remote), bindings)| BatchedAppend {
                            local,
                            remote: remote.as_ref(),
                            bindings,
                        })
                        .collect();
                    self.journal
                        .finish_inbound_command_with_events(seq, &receipt, &affected, &batch)?;
                }
                Ok(receipt)
            }
        }
    }

    pub fn handle_local_command(&mut self, command: RemoteCommand) -> Result<CommandReceipt> {
        match self.journal.begin_command(&command)? {
            BeginCommand::Existing(receipt) => {
                self.journal
                    .append_local(&json!({"type":"receipt","receipt":receipt}), &[])?;
                Ok(receipt)
            }
            BeginCommand::New => {
                let hub_id = command.hub_session_id.clone();
                let receipt = self.host.handle_command(command);
                let affected: Vec<SessionBinding> =
                    self.host.session_binding(&hub_id).into_iter().collect();
                self.journal.finish_local_command(&receipt, &affected)?;
                Ok(receipt)
            }
        }
    }

    pub fn poll(&mut self, remote_enabled: bool) -> Result<Vec<crate::remote_host::HostEvent>> {
        match self.host.poll() {
            Ok(events) => {
                if events.is_empty() {
                    return Ok(events);
                }
                // One transaction for the whole tick: per-event commits would
                // fsync once per drained event under `synchronous=FULL`.
                let mut local_payloads = Vec::with_capacity(events.len());
                let remote_payloads = remote_batch(&events, remote_enabled)?;
                let mut binding_refs = Vec::with_capacity(events.len());
                for event in &events {
                    let bindings: Vec<SessionBinding> = event.binding.iter().cloned().collect();
                    local_payloads.push(json!({"type":"event","event":event}));
                    binding_refs.push(bindings);
                }
                let batch: Vec<BatchedAppend<'_>> = local_payloads
                    .iter()
                    .zip(remote_payloads.iter())
                    .zip(binding_refs.iter())
                    .map(|((local, remote), bindings)| BatchedAppend {
                        local,
                        remote: remote.as_ref(),
                        bindings,
                    })
                    .collect();
                self.journal.append_batch(&batch)?;
                Ok(events)
            }
            Err(error) => {
                let payload = json!({"type":"host_lost","code":error.code});
                if remote_enabled {
                    self.journal.append(&payload, &self.host.sessions())?;
                } else {
                    self.journal.append_local(&payload, &self.host.sessions())?;
                }
                Err(JournalError::HostLost(error.code))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(id: &str, turn: &str, delta: &str) -> HostEvent {
        HostEvent {
            event_id: id.into(),
            host_generation: "gen".into(),
            hub_session_id: Some("session".into()),
            provider_session_id: Some("native".into()),
            kind: "item/commandExecution/outputDelta".into(),
            raw: json!({"params":{"itemId":"tool","turnId":turn,"delta":delta}}),
            binding: None,
            approval_id: None,
            approval: None,
            question_id: None,
            question: None,
        }
    }

    #[test]
    fn batches_only_adjacent_output_before_remote_sequencing() {
        let mut end = chunk("end", "one", "");
        end.kind = "turn/completed".into();
        end.raw = json!({"params":{"turn":{"id":"one"}}});
        let mut events = vec![chunk("a", "one", "先"), chunk("b", "one", "后"), end];
        events.push(chunk("c", "two", "next"));
        events.push(chunk("d", "three", "different"));
        let mut other = chunk("e", "three", "other");
        other.hub_session_id = Some("other".into());
        events.push(other);
        let frames = remote_batch(&events, true).unwrap();
        assert_eq!(frames.len(), events.len());
        assert_eq!(
            frames[0].as_ref().unwrap()["event"]["raw"]["params"]["delta"],
            "先后"
        );
        assert!(frames[1].is_none());
        assert!(frames[2..].iter().all(Option::is_some));
        assert_eq!(events[0].raw["params"]["delta"], "先");
        assert!(
            remote_batch(&events, false)
                .unwrap()
                .iter()
                .all(Option::is_none)
        );
        let mut unscoped = chunk("missing", "one", "no id");
        unscoped.raw["params"]["itemId"] = Value::Null;
        let split = remote_batch(&[unscoped.clone(), unscoped], true).unwrap();
        assert!(split.iter().all(Option::is_some));
        let long = chunk("f", "one", &"x".repeat(65536));
        let split = remote_batch(&[long, chunk("g", "one", "y")], true).unwrap();
        assert!(split.iter().all(Option::is_some));
    }
}
