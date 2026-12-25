use super::*;

pub(crate) enum NetworkEvent {
    /// Transport epoch, the Gateway's received-event watermark, and the highest
    /// command its journal still holds (`None` when the Gateway does not say).
    Connected(u64, i64, Option<i64>),
    Sent(u64, i64),
    ResetInboundCommandSeq(u64),
    Frame(u64, Value),
    /// Gateway rejected an in-flight outbox `seq` with Close(1008) / policy error.
    PolicyRejected(u64, i64, String),
    Offline(u64),
    /// Local provider/watcher wakeup to drain events without sleeping.
    ProviderWake,
}
pub(crate) enum NetworkSend {
    Data(u64, i64, Value),
    Ack(u64, i64),
    Control(u64, Value),
    /// Ephemeral owner-scoped FS directory reply; bypasses `ws-*` path scrubbing.
    FsResponse(u64, Value),
    /// Ephemeral owner-scoped insights reply (pre-sanitized compact DTO).
    InsightsResponse(u64, Value),
}

pub(crate) struct NetworkLoopContext {
    pub(crate) url: String,
    pub(crate) preferred_urls: Vec<String>,
    pub(crate) fallback_urls: Vec<String>,
    pub(crate) identity: DeviceIdentity,
    pub(crate) host_generation: String,
    pub(crate) command_seq: Arc<AtomicI64>,
    pub(crate) control: Arc<RemoteControl>,
    pub(crate) remote_generation: Arc<AtomicU64>,
    pub(crate) expected_generation: u64,
}

pub(crate) fn network_loop(
    context: NetworkLoopContext,
    events: SyncSender<NetworkEvent>,
    control_outgoing: Receiver<NetworkSend>,
    outgoing: Receiver<NetworkSend>,
    net_wake: NetWakeReceiver,
) {
    let NetworkLoopContext {
        url,
        preferred_urls,
        fallback_urls,
        identity,
        host_generation,
        command_seq,
        control,
        remote_generation,
        expected_generation,
    } = context;
    let mut ordered_urls = Vec::with_capacity(preferred_urls.len() + 1 + fallback_urls.len());
    ordered_urls.extend(preferred_urls);
    ordered_urls.push(url.clone());
    ordered_urls.extend(fallback_urls);
    let mut endpoints = match ordered_urls
        .split_first()
        .and_then(|(first, rest)| RemoteEndpoints::from_primary_and_fallbacks(first, rest).ok())
    {
        Some(eps) => eps,
        None => match RemoteEndpoints::from_primary_and_fallbacks(&url, &[]) {
            Ok(eps) => eps,
            Err(err) => {
                control.set_last_error(Some(format!("invalid_remote_url: {err}")));
                return;
            }
        },
    };
    let mut epoch = expected_generation << 32;
    let mut attempt: u32 = 0;
    while !control.stopped.load(Ordering::Acquire)
        && remote_generation.load(Ordering::SeqCst) == expected_generation
    {
        epoch += 1;
        // Drop stale queued frames before announcing a new transport epoch.
        for _ in control_outgoing.try_iter() {}
        for _ in outgoing.try_iter() {}
        let active_url = endpoints.current().to_owned();
        let active_kind = endpoints.current_kind();
        let dial_timeout = endpoints.connect_timeout();
        let primary_reprobe_url = (!endpoints.is_primary() && endpoints.has_fallbacks())
            .then(|| endpoints.primary().to_owned());
        let mut switch_to_primary = false;
        let result = (|| -> Result<Duration> {
            let mut socket = connect_with_timeout(&active_url, dial_timeout, &control.stopped)?;
            let handshake_deadline = Instant::now() + Duration::from_secs(10);
            let challenge =
                receive_with_deadline(&mut socket, handshake_deadline, &control.stopped)?;
            let nonce = challenge["nonce"]
                .as_str()
                .filter(|value| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or_else(|| anyhow::anyhow!("invalid_remote_challenge"))?;
            if challenge["version"] != 3 || challenge["type"] != "challenge" {
                bail!("remote_version_mismatch");
            }
            let received = command_seq.load(Ordering::Acquire);
            let mut capabilities = vec![
                "plugins",
                "plugins_v2",
                "codex_session_control",
                "codex_turn_steer",
                "universal_preview",
                "remote_fs",
                "session_release",
                "runner_insights",
                "receipt_replay",
                "connect_initial_prompt",
                "host_rpc",
            ];
            if cfg!(windows) {
                capabilities.push("desktop_stream");
            }
            let signed = format!(
                "agenthub.remote.v3\n{}\n{}\n{}\n{}",
                identity.device_id(),
                nonce,
                host_generation,
                received
            );
            send(
                &mut socket,
                json!({
                    "type": "hello",
                    "runner_id": identity.device_id(),
                    "host_generation": host_generation,
                    "received_command_seq": received,
                    "signature": hex::encode(identity.sign(signed.as_bytes()).to_bytes()),
                    "capabilities": capabilities,
                }),
            )?;
            let ack = receive_with_deadline(&mut socket, handshake_deadline, &control.stopped)?;
            if ack["type"] != "hello_ack" || ack["version"] != 3 {
                eprintln!(
                    "[Runner Handshake] Server returned non-hello_ack: {:?}",
                    ack
                );
                if ack["type"] == "error" && ack["code"] == "command_journal_mismatch" {
                    eprintln!(
                        "[Runner Handshake] Server reported command_journal_mismatch, resetting received_command_seq to 0"
                    );
                    command_seq.store(0, Ordering::Release);
                    let _ = events.send(NetworkEvent::ResetInboundCommandSeq(epoch));
                }
                let reason = ack["code"].as_str().unwrap_or("remote_handshake_rejected");
                bail!("handshake_rejected:{reason}");
            }
            let supports_receipt_replay = ack["receipt_replay"] == true;
            // `command_seq` is the Gateway's own high-water mark. An older
            // Gateway does not send it, and then the local watermark stands.
            let received_seq = ack["received_seq"]
                .as_i64()
                .filter(|&seq| seq >= 0)
                .ok_or_else(|| anyhow::anyhow!("invalid_remote_ack"))?;
            let supports_available_commands = ack["available_commands"] == true;
            let server_command_seq = match ack.get("command_seq") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    value
                        .as_i64()
                        .filter(|&seq| seq >= 0)
                        .ok_or_else(|| anyhow::anyhow!("invalid_remote_command_seq"))?,
                ),
            };
            if let Some(server_command_seq) = server_command_seq
                && command_seq.load(Ordering::Acquire) > server_command_seq
            {
                eprintln!(
                    "[Runner Handshake] Gateway command journal is shorter than the applied watermark ({} > {server_command_seq}); rewinding inbound sequence",
                    command_seq.load(Ordering::Acquire)
                );
            }
            control.set_active_endpoint(Some(active_url.clone()), Some(active_kind.as_str()));
            control.set_last_error(None);
            events.send(NetworkEvent::Connected(
                epoch,
                received_seq,
                server_command_seq,
            ))?;
            const INBOUND_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(55);
            const MAX_INBOUND_READS_PER_TICK: usize = 32;
            const PRIMARY_REPROBE_INTERVAL: Duration = Duration::from_secs(600);
            const MAX_POLL_WAIT: Duration = Duration::from_millis(200);
            set_timeouts(&mut socket, Duration::from_secs(15))?;
            let mut socket_nonblocking = false;
            let connected_at = Instant::now();
            let mut heartbeat = Instant::now();
            let mut last_inbound_at = Instant::now();
            let mut last_primary_probe = Instant::now();
            let primary_probe_ok = Arc::new(AtomicBool::new(false));
            let primary_probe_inflight = Arc::new(AtomicBool::new(false));
            let mut in_flight = InFlightWindow::default();
            let mut deferred_data = std::collections::VecDeque::<NetworkSend>::new();
            let mut protocol_error: Option<String> = None;
            let mut policy_error: Option<String> = None;
            while remote_epoch_is_active(&control, &remote_generation, expected_generation, epoch) {
                // Always prioritize control/ack frames; stage sequenced data into
                // `deferred_data` so flow control never drops or reorders frames.
                let mut control_batch = Vec::new();
                for frame in drain_prioritized_lanes(
                    &control_outgoing,
                    &outgoing,
                    epoch,
                    OUTBOUND_DRAIN_LIMIT,
                ) {
                    match frame {
                        NetworkSend::Data(e, seq, payload) if e == epoch => {
                            deferred_data.push_back(NetworkSend::Data(e, seq, payload));
                        }
                        other => control_batch.push(other),
                    }
                }
                let will_send_data = !deferred_data.is_empty() && in_flight.can_send();
                let mut queued_writes = 0usize;
                let mut sent_seqs: Vec<i64> = Vec::new();
                if !control_batch.is_empty() || will_send_data {
                    if socket_nonblocking {
                        set_nonblocking(&mut socket, false)?;
                        socket_nonblocking = false;
                    }
                    for value in control_batch {
                        match value {
                            NetworkSend::Ack(e, seq) if e == epoch => {
                                queue_write(&mut socket, json!({"type":"command_ack","seq":seq}))?;
                                queued_writes += 1;
                            }
                            NetworkSend::Control(e, mut payload) if e == epoch => {
                                crate::privacy::sanitize_workspace_paths_in_json(&mut payload);
                                queue_write(&mut socket, payload)?;
                                queued_writes += 1;
                            }
                            NetworkSend::FsResponse(e, payload) if e == epoch => {
                                queue_write(&mut socket, payload)?;
                                queued_writes += 1;
                            }
                            NetworkSend::InsightsResponse(e, payload) if e == epoch => {
                                queue_write(&mut socket, payload)?;
                                queued_writes += 1;
                            }
                            NetworkSend::Ack(_, _)
                            | NetworkSend::Control(_, _)
                            | NetworkSend::FsResponse(_, _)
                            | NetworkSend::InsightsResponse(_, _)
                            | NetworkSend::Data(_, _, _) => {}
                        }
                    }
                    let mut sent_data_frames = 0usize;
                    let mut sent_data_bytes = 0usize;
                    while sent_data_frames < MAX_DATA_FRAMES_PER_TICK
                        && (sent_data_frames == 0 || sent_data_bytes < MAX_DATA_BYTES_PER_TICK)
                        && in_flight.can_send()
                    {
                        let Some(NetworkSend::Data(e, seq, mut payload)) =
                            deferred_data.pop_front()
                        else {
                            break;
                        };
                        if e != epoch {
                            continue;
                        }
                        if !supports_receipt_replay && let Some(payload) = payload.as_object_mut() {
                            payload.remove("receipt_replay");
                        }
                        if !supports_available_commands
                            && payload.pointer("/event/kind").and_then(Value::as_str)
                                == Some("thread/availableCommands/updated")
                            && let Some(event) =
                                payload.get_mut("event").and_then(Value::as_object_mut)
                        {
                            event.remove("raw");
                        }
                        crate::privacy::sanitize_workspace_paths_in_json(&mut payload);
                        let wire_bytes = queue_write(
                            &mut socket,
                            json!({"type":"data","seq":seq,"payload":payload}),
                        )?;
                        in_flight.record_sent(seq, wire_bytes);
                        sent_data_frames += 1;
                        sent_data_bytes = sent_data_bytes.saturating_add(wire_bytes);
                        queued_writes += 1;
                        sent_seqs.push(seq);
                    }
                    if queued_writes > 0 {
                        flush_socket(&mut socket)?;
                        for seq in sent_seqs {
                            events.send(NetworkEvent::Sent(epoch, seq))?;
                        }
                    }
                }
                if !socket_nonblocking {
                    set_nonblocking(&mut socket, true)?;
                    socket_nonblocking = true;
                }
                let mut should_break = false;
                let mut needs_pong_flush = false;
                let mut read_count = 0usize;
                for _ in 0..MAX_INBOUND_READS_PER_TICK {
                    match socket.read() {
                        Ok(Message::Text(text)) => {
                            read_count += 1;
                            last_inbound_at = Instant::now();
                            if let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) {
                                match frame.get("type").and_then(Value::as_str) {
                                    Some("ack") => {
                                        if let Some(seq) = frame.get("seq").and_then(Value::as_i64)
                                        {
                                            in_flight.ack_through(seq);
                                        }
                                    }
                                    Some("error") => {
                                        let code = frame
                                            .get("code")
                                            .and_then(Value::as_str)
                                            .unwrap_or("remote_error");
                                        eprintln!(
                                            "{{\"code\":\"remote_server_error\",\"reason\":\"{code}\",\"transport\":\"{}\"}}",
                                            active_kind.as_str()
                                        );
                                        if matches!(
                                            code,
                                            "unsafe_provider_event"
                                                | "invalid_event"
                                                | "invalid_content_type"
                                                | "invalid_models"
                                                | "invalid_approval_event"
                                                | "invalid_question_event"
                                                | "unsafe_approval_event"
                                                | "unsafe_question_event"
                                                | "unknown_command_receipt"
                                        ) {
                                            policy_error = Some(code.to_string());
                                        }
                                        protocol_error = Some(format!("server_error:{code}"));
                                    }
                                    _ => {}
                                }
                                if events.send(NetworkEvent::Frame(epoch, frame)).is_err() {
                                    should_break = true;
                                    break;
                                }
                                if protocol_error.is_some() {
                                    should_break = true;
                                    break;
                                }
                            }
                        }
                        Ok(Message::Ping(_)) => {
                            // tungstenite queues the Pong reply in its write buffer.
                            read_count += 1;
                            needs_pong_flush = true;
                            last_inbound_at = Instant::now();
                        }
                        Ok(Message::Pong(_)) => {
                            read_count += 1;
                            last_inbound_at = Instant::now();
                        }
                        Ok(Message::Close(close_frame)) => {
                            if let Some(cf) = close_frame {
                                let code_num: u16 = cf.code.into();
                                let reason = cf.reason.as_str();
                                eprintln!(
                                    "{{\"code\":\"remote_closed\",\"close_code\":{code_num},\"reason\":\"{reason}\",\"transport\":\"{}\"}}",
                                    active_kind.as_str()
                                );
                                if code_num == 1008 {
                                    policy_error.get_or_insert_with(|| reason.to_string());
                                }
                                if matches!(code_num, 1008 | 1009 | 1013) {
                                    protocol_error = Some(format!("ws_close_{code_num}:{reason}"));
                                }
                            }
                            should_break = true;
                            break;
                        }
                        Err(tungstenite::Error::Io(error))
                            if matches!(
                                error.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) =>
                        {
                            break;
                        }
                        Err(error) => return Err(error.into()),
                        _ => {}
                    }
                }
                if should_break {
                    break;
                }
                if needs_pong_flush {
                    if socket_nonblocking {
                        set_nonblocking(&mut socket, false)?;
                        socket_nonblocking = false;
                    }
                    flush_socket(&mut socket)?;
                }
                if last_inbound_at.elapsed() > INBOUND_HEARTBEAT_TIMEOUT {
                    eprintln!("{{\"code\":\"remote_heartbeat_timeout\"}}");
                    bail!("remote_heartbeat_timeout");
                }
                if heartbeat.elapsed() >= Duration::from_secs(10) {
                    if socket_nonblocking {
                        set_nonblocking(&mut socket, false)?;
                        socket_nonblocking = false;
                    }
                    queue_write(
                        &mut socket,
                        json!({"type":"command_ack","seq":command_seq.load(Ordering::Acquire)}),
                    )?;
                    queue_write(&mut socket, json!({"type":"heartbeat"}))?;
                    flush_socket(&mut socket)?;
                    heartbeat = Instant::now();
                }
                if let Some(ref primary_url) = primary_reprobe_url {
                    if primary_probe_ok.load(Ordering::Acquire)
                        && deferred_data.is_empty()
                        && in_flight.is_empty()
                    {
                        eprintln!(
                            "{{\"code\":\"remote_primary_recovered\",\"from\":\"{}\",\"to\":\"{}\"}}",
                            active_kind.as_str(),
                            classify_endpoint(primary_url).as_str()
                        );
                        switch_to_primary = true;
                        break;
                    }
                    if last_primary_probe.elapsed() >= PRIMARY_REPROBE_INTERVAL
                        && !primary_probe_inflight.swap(true, Ordering::AcqRel)
                    {
                        last_primary_probe = Instant::now();
                        let url_clone = primary_url.clone();
                        let ok_flag = primary_probe_ok.clone();
                        let inflight_flag = primary_probe_inflight.clone();
                        let _ = thread::Builder::new()
                            .name("runner-primary-probe".into())
                            .spawn(move || {
                                if probe_endpoint_reachable(&url_clone, Duration::from_secs(3)) {
                                    ok_flag.store(true, Ordering::Release);
                                }
                                inflight_flag.store(false, Ordering::Release);
                            });
                    }
                }
                // Sleep in OS poll/WSAPoll only when both inbound TLS buffer and
                // outbound queues are fully drained. Any new outbound frame wakes
                // `net_wake` in ~15-50us instead of waiting on a 4-20ms read timeout.
                let more_inbound_likely = read_count >= MAX_INBOUND_READS_PER_TICK;
                let more_outbound_ready = !deferred_data.is_empty() && in_flight.can_send();
                if !more_inbound_likely && !more_outbound_ready && !net_wake.consume_armed() {
                    let wait_budget = Duration::from_secs(10)
                        .saturating_sub(heartbeat.elapsed())
                        .min(MAX_POLL_WAIT)
                        .max(Duration::from_millis(1));
                    if let Some(tcp) = underlying_tcp(&socket) {
                        net_wake.wait_readable_or_wake(tcp, wait_budget);
                    }
                }
            }
            if socket_nonblocking {
                let _ = set_nonblocking(&mut socket, false);
            }
            let _ = socket.close(None);
            if let (Some(reason), Some(poison_seq)) = (policy_error, in_flight.oldest_seq()) {
                let _ = events.send(NetworkEvent::PolicyRejected(epoch, poison_seq, reason));
            }
            if let Some(err_reason) = protocol_error {
                bail!("{err_reason}");
            }
            Ok(connected_at.elapsed())
        })();
        if remote_generation.load(Ordering::SeqCst) != expected_generation {
            return;
        }
        control.connected.store(false, Ordering::Release);
        control.set_active_endpoint(None, None);
        if events.send(NetworkEvent::Offline(epoch)).is_err() {
            break;
        }
        let stayed_healthy = matches!(result, Ok(elapsed) if elapsed >= Duration::from_secs(10));
        let mut fast_failover = false;
        if switch_to_primary {
            attempt = 0;
            endpoints.reset_to_primary();
            fast_failover = true;
        } else if stayed_healthy {
            attempt = 0;
            endpoints.reset_to_primary();
        } else {
            if let Err(ref err) = result {
                control.set_last_error(Some(err.to_string()));
                eprintln!(
                    "{{\"code\":\"remote_transport_retry\",\"attempt\":{},\"transport\":\"{}\",\"error\":\"{}\"}}",
                    attempt.saturating_add(1),
                    active_kind.as_str(),
                    err
                );
            }
            let wrapped = endpoints.advance_on_failure();
            if wrapped {
                attempt = attempt.saturating_add(1);
            } else {
                fast_failover = true;
            }
        }
        let delay = if fast_failover {
            Duration::from_millis(200)
        } else {
            reconnect_delay(attempt)
        };
        let deadline = Instant::now() + delay;
        while Instant::now() < deadline {
            if control.stopped.load(Ordering::Acquire)
                || remote_generation.load(Ordering::SeqCst) != expected_generation
            {
                return;
            }
            let step = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(50));
            if step.is_zero() {
                break;
            }
            thread::sleep(step);
        }
    }
}

fn reconnect_delay(attempt: u32) -> Duration {
    const STEPS_MS: &[u64] = &[250, 500, 1000, 2000, 5000];
    let idx = attempt.saturating_sub(1) as usize;
    let base_ms = STEPS_MS.get(idx).copied().unwrap_or(5000);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::from(d.subsec_nanos()))
        .unwrap_or(0);
    let jitter_ms = nanos % (base_ms / 4 + 1);
    Duration::from_millis(base_ms + jitter_ms)
}

/// Collapses adjacent monotonic `Sent` or valid `ack` frames on the same epoch so
/// a streaming burst commits one watermark/delete transaction per tick instead of N.
pub(crate) fn coalesce_network_events(events: Vec<NetworkEvent>) -> Vec<NetworkEvent> {
    let mut out: Vec<NetworkEvent> = Vec::with_capacity(events.len());
    for event in events {
        if let Some(last) = out.last_mut() {
            match (&*last, &event) {
                (NetworkEvent::Sent(e1, s1), NetworkEvent::Sent(e2, s2))
                    if e1 == e2 && s2 >= s1 =>
                {
                    *last = event;
                    continue;
                }
                (NetworkEvent::Frame(e1, f1), NetworkEvent::Frame(e2, f2))
                    if e1 == e2
                        && f1.get("type").and_then(Value::as_str) == Some("ack")
                        && f2.get("type").and_then(Value::as_str) == Some("ack") =>
                {
                    if let (Some(s1), Some(s2)) = (
                        f1.get("seq").and_then(Value::as_i64),
                        f2.get("seq").and_then(Value::as_i64),
                    ) && s1 >= 0
                        && s2 >= s1
                    {
                        *last = event;
                        continue;
                    }
                }
                _ => {}
            }
        }
        out.push(event);
    }
    out
}
