use super::*;

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_network_event<T: NativeTransport>(
    event: NetworkEvent,
    current_remote_generation: u64,
    durable: &mut DurableHost<T>,
    control: &RemoteControl,
    active: &mut Option<u64>,
    offered: &mut i64,
    send_tx: &SyncSender<NetworkSend>,
    command_seq: &AtomicI64,
    cached_models: Option<&Value>,
    cached_discovery: Option<&Value>,
    device_name: &crate::device_name::DeviceNameSource,
) -> Result<()> {
    let mut queue_control = |frame: NetworkSend| {
        let _ = send_tx.try_send(frame);
    };
    let models_compressed = cached_models.map(|v| CompressedJsonCache::from_value(v, false));
    let discovery_compressed = cached_discovery.map(|v| CompressedJsonCache::from_value(v, true));
    handle_network_event_inner(
        event,
        current_remote_generation,
        durable,
        control,
        active,
        offered,
        &mut queue_control,
        command_seq,
        None,
        models_compressed.as_ref(),
        discovery_compressed.as_ref(),
        device_name,
        None,
        None,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_network_event_inner<T: NativeTransport>(
    event: NetworkEvent,
    current_remote_generation: u64,
    durable: &mut DurableHost<T>,
    control: &RemoteControl,
    active: &mut Option<u64>,
    offered: &mut i64,
    queue_control: &mut impl FnMut(NetworkSend),
    command_seq: &AtomicI64,
    codex_binary: Option<&std::path::Path>,
    cached_models: Option<&CompressedJsonCache>,
    cached_discovery: Option<&CompressedJsonCache>,
    device_name: &crate::device_name::DeviceNameSource,
    plugin_pool: Option<&PluginWorkerPool>,
    fs_pool: Option<&FsWorkerPool>,
    insights_pool: Option<&InsightsWorkerPool>,
    host_rpc_pool: Option<&HostRpcWorkerPool>,
) -> Result<()> {
    match event {
        NetworkEvent::Connected(epoch, server_seq, server_command_seq)
            if epoch >> 32 == current_remote_generation =>
        {
            if server_seq < 0 || server_command_seq.is_some_and(|seq| seq < 0) {
                reject_remote_epoch(control, active, epoch, "negative handshake seq");
                return Ok(());
            }
            let (sent, acked) = durable.journal.watermarks()?;
            let applied = durable.journal.received_command_seq()?;
            if let Some(server_command_seq) = server_command_seq
                && applied > server_command_seq
            {
                eprintln!(
                    "[Runner] Gateway command journal rewound: applied {applied} > server {server_command_seq}. Resetting inbound sequence."
                );
                durable
                    .journal
                    .reset_inbound_command_seq(server_command_seq)?;
                command_seq.store(server_command_seq, Ordering::Release);
            }
            let snapshot = |host: &DurableHost<T>| {
                let models_val = cached_models.and_then(CompressedJsonCache::inflate);
                let discovery_val = cached_discovery.and_then(CompressedJsonCache::inflate);
                remote_ready_payload(
                    host,
                    codex_binary,
                    models_val.as_ref(),
                    discovery_val.as_ref(),
                    device_name,
                )
            };
            if server_seq < acked {
                eprintln!(
                    "[Runner] Server sequence rewound: server_seq {server_seq} < acked {acked}. Rebasing unacknowledged outbox."
                );
                let ready_payload = snapshot(durable);
                durable
                    .journal
                    .rebase_outbox_after_gateway_rewind(server_seq, &ready_payload)?;
            } else {
                if server_seq > sent {
                    match durable.journal.reconcile_sent_through(server_seq) {
                        Ok(()) => {}
                        Err(crate::remote_journal::JournalError::InvalidAck) => {
                            reject_remote_epoch(
                                control,
                                active,
                                epoch,
                                "journal reconcile invalid",
                            );
                            return Ok(());
                        }
                        Err(error) => return Err(error.into()),
                    }
                }
                match durable.journal.acknowledge(server_seq) {
                    Ok(()) => {}
                    Err(crate::remote_journal::JournalError::InvalidAck) => {
                        reject_remote_epoch(control, active, epoch, "journal ack invalid");
                        return Ok(());
                    }
                    Err(error) => return Err(error.into()),
                }
                if server_seq > 0 {
                    let ready_payload = snapshot(durable);
                    durable.journal.enqueue_remote(&ready_payload)?;
                }
                match durable.journal.compact_unacked_ready_outbox(server_seq) {
                    Ok(removed) if removed > 0 => {
                        eprintln!(
                            "[Runner] Compacted {removed} redundant un-acked ready snapshot(s) in outbox"
                        );
                    }
                    Ok(_) => {}
                    Err(error) => {
                        eprintln!("[Runner] Failed to compact un-acked ready outbox: {error}");
                    }
                }
            }
            *offered = server_seq;
            *active = Some(epoch);
            control.clear_policy_rejection_through(server_seq);
            control.connected.store(true, Ordering::Release);
            // Usage ledger warms lazily on the first insights query so idle
            // runners do not read gigabytes of transcripts on every reconnect.
            let (plugins, reg_url) = crate::plugins::list_local_plugins_view_cached();
            let plugin_frame = build_plugin_state_frame(None, &reg_url, &plugins, true, None);
            queue_control(NetworkSend::Control(epoch, plugin_frame));
            eprintln!("{{\"code\":\"remote_connected\"}}");
        }
        NetworkEvent::Sent(epoch, seq) if *active == Some(epoch) => {
            match durable.journal.mark_sent_through(seq) {
                Ok(()) => {}
                Err(crate::remote_journal::JournalError::InvalidAck) => {
                    reject_remote_epoch(control, active, epoch, "journal sent seq invalid");
                }
                Err(error) => return Err(error.into()),
            }
        }
        NetworkEvent::ResetInboundCommandSeq(epoch) if epoch >> 32 == current_remote_generation => {
            durable.journal.reset_inbound_command_seq(0)?;
            command_seq.store(0, Ordering::Release);
        }
        NetworkEvent::PolicyRejected(epoch, seq, reason)
            if epoch >> 32 == current_remote_generation =>
        {
            let strikes = control.note_policy_rejection(seq);
            if strikes >= 2
                && durable
                    .journal
                    .quarantine_poison_outbox_frame(seq, &reason)?
            {
                *offered = (*offered).min(seq.saturating_sub(1));
                eprintln!(
                    "{{\"code\":\"remote_outbox_quarantined\",\"seq\":{seq},\"strikes\":{strikes},\"reason\":\"{reason}\"}}"
                );
            }
        }
        NetworkEvent::Offline(epoch) if *active == Some(epoch) => {
            *active = None;
            control.connected.store(false, Ordering::Release);
            eprintln!("{{\"code\":\"remote_reconnecting\"}}");
        }
        NetworkEvent::Frame(epoch, frame) if *active == Some(epoch) => {
            match frame["type"].as_str() {
                Some("ack") => {
                    let Some(seq) = frame["seq"].as_i64() else {
                        reject_remote_epoch(control, active, epoch, "ack missing seq");
                        return Ok(());
                    };
                    match durable.journal.acknowledge(seq) {
                        Ok(()) => {
                            control.clear_policy_rejection_through(seq);
                        }
                        Err(crate::remote_journal::JournalError::InvalidAck) => {
                            reject_remote_epoch(control, active, epoch, "ack seq invalid");
                        }
                        Err(error) => return Err(error.into()),
                    }
                }
                Some("command") => {
                    let Some(seq) = frame["seq"].as_i64() else {
                        reject_remote_epoch(control, active, epoch, "command missing seq");
                        return Ok(());
                    };
                    let Ok(command) =
                        serde_json::from_value::<RemoteCommand>(frame["command"].clone())
                    else {
                        reject_remote_epoch(control, active, epoch, "command json invalid");
                        return Ok(());
                    };
                    if frame["receipt_replay"] == true {
                        match durable.journal.replay_inbound_receipt(seq, &command) {
                            Ok(()) => {}
                            Err(crate::remote_journal::JournalError::InvalidAck) => {
                                reject_remote_epoch(
                                    control,
                                    active,
                                    epoch,
                                    "receipt replay invalid",
                                );
                            }
                            Err(error) => return Err(error.into()),
                        }
                        return Ok(());
                    }
                    match durable.handle_inbound_command_and_poll(seq, command, true) {
                        Ok(_) => {
                            command_seq
                                .store(durable.journal.received_command_seq()?, Ordering::Release);
                        }
                        Err(crate::remote_journal::JournalError::InvalidAck) => {
                            reject_remote_epoch(control, active, epoch, "command ack invalid");
                            return Ok(());
                        }
                        Err(error) => return Err(error.into()),
                    }
                    // If the bounded queue is full the heartbeat/reconnect handshake
                    // still reports this durable watermark; never block native polling.
                    queue_control(NetworkSend::Ack(
                        epoch,
                        durable.journal.received_command_seq()?,
                    ));
                }
                Some("plugins_sync") => {}
                Some("plugin_command") => {
                    handle_plugin_command_frame(epoch, &frame, queue_control, plugin_pool);
                }
                Some("fs_command") => {
                    handle_fs_command_frame(
                        epoch,
                        &frame,
                        durable,
                        queue_control,
                        fs_pool,
                        codex_binary,
                        cached_models,
                        cached_discovery,
                        device_name,
                    )?;
                }
                Some("insights_command") => {
                    handle_insights_command_frame(
                        epoch,
                        &frame,
                        queue_control,
                        insights_pool,
                        codex_binary,
                    );
                }
                Some("host_rpc") => {
                    handle_host_rpc_command_frame(
                        epoch,
                        &frame,
                        durable,
                        queue_control,
                        host_rpc_pool,
                    );
                }
                Some("heartbeat_ack") => {}
                Some("error") => {
                    eprintln!("[Runner] Received remote error: {:?}", frame);
                    reject_remote_epoch(control, active, epoch, "received remote error");
                }
                _ => {
                    eprintln!("[Runner] Received unexpected frame: {:?}", frame);
                    reject_remote_epoch(control, active, epoch, "unexpected frame");
                }
            }
        }
        _ => {}
    }
    Ok(())
}

pub(crate) fn remote_epoch_is_active(
    control: &RemoteControl,
    remote_generation: &AtomicU64,
    expected_generation: u64,
    epoch: u64,
) -> bool {
    !control.stopped.load(Ordering::Acquire)
        && remote_generation.load(Ordering::SeqCst) == expected_generation
        && control.rejected_epoch.load(Ordering::SeqCst) != epoch
}

pub(crate) fn reject_remote_epoch(
    control: &RemoteControl,
    active: &mut Option<u64>,
    epoch: u64,
    reason: &str,
) {
    if *active == Some(epoch) {
        *active = None;
    }
    control.connected.store(false, Ordering::Release);
    control.rejected_epoch.store(epoch, Ordering::SeqCst);
    eprintln!(
        "{{\"code\":\"remote_protocol_rejected\", \"reason\":\"{}\"}}",
        reason
    );
}
