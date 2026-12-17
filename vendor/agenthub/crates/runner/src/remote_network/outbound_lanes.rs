use super::*;

pub(crate) const OUTBOUND_DRAIN_LIMIT: usize = 64;
/// Bound outbound `data` writes per loop iteration so inbound `ack`, `error`,
/// `close`, and `command` frames are always read between large frames.
pub(crate) const MAX_DATA_FRAMES_PER_TICK: usize = 4;
pub(crate) const MAX_DATA_BYTES_PER_TICK: usize = 256 * 1024;
/// Bound un-acked in-flight `data` frames well below the Gateway's 16 MiB
/// inbound queue cap to prevent backpressure disconnects on large replays.
pub(crate) const MAX_IN_FLIGHT_DATA_FRAMES: usize = 16;
pub(crate) const MAX_IN_FLIGHT_DATA_BYTES: usize = 4 * 1024 * 1024;

/// Tracks unacknowledged sequenced `data` frames currently in flight on the
/// active WebSocket so the Runner pauses sending before starving reads or
/// overflowing the Gateway's inbound frame queue.
#[derive(Default)]
pub(crate) struct InFlightWindow {
    entries: std::collections::VecDeque<(i64, usize)>,
    total_bytes: usize,
}

impl InFlightWindow {
    pub(crate) fn can_send(&self) -> bool {
        if self.entries.is_empty() {
            return true;
        }
        self.entries.len() < MAX_IN_FLIGHT_DATA_FRAMES
            && self.total_bytes < MAX_IN_FLIGHT_DATA_BYTES
    }

    pub(crate) fn record_sent(&mut self, seq: i64, bytes: usize) {
        self.entries.push_back((seq, bytes));
        self.total_bytes = self.total_bytes.saturating_add(bytes);
    }

    pub(crate) fn ack_through(&mut self, seq: i64) {
        while let Some(&(head_seq, head_bytes)) = self.entries.front() {
            if head_seq > seq {
                break;
            }
            self.entries.pop_front();
            self.total_bytes = self.total_bytes.saturating_sub(head_bytes);
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(crate) fn oldest_seq(&self) -> Option<i64> {
        self.entries.front().map(|(seq, _)| *seq)
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub(crate) fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

/// Drains up to `limit` queued outbound frames for `epoch` and schedules
/// high-priority control/ack frames ahead of sequenced data frames.
///
/// Sequenced `Data` frames strictly preserve their arrival order so Gateway's
/// contiguous monotonic `seq` watermark invariant is never violated. Adjacent
/// `Ack` frames are collapsed to the highest command sequence number.
#[cfg(test)]
pub(crate) fn drain_prioritized(
    outgoing: &Receiver<NetworkSend>,
    epoch: u64,
    limit: usize,
) -> Vec<NetworkSend> {
    let (_dummy_tx, empty_rx) = mpsc::channel();
    drain_prioritized_lanes(&empty_rx, outgoing, epoch, limit)
}

/// Drains dedicated high-priority `control` frames ahead of sequenced `data` frames
/// so streaming bursts on `data` can never starve or drop `InsightsResponse`,
/// `FsResponse`, `Control`, or `Ack`.
pub(crate) fn drain_prioritized_lanes(
    control: &Receiver<NetworkSend>,
    data: &Receiver<NetworkSend>,
    epoch: u64,
    limit: usize,
) -> Vec<NetworkSend> {
    let mut control_lane: Vec<NetworkSend> = Vec::new();
    let mut data_lane: Vec<NetworkSend> = Vec::new();
    let mut latest_ack: Option<i64> = None;
    let mut taken = 0usize;

    let mut classify = |frame: NetworkSend| match frame {
        NetworkSend::Ack(e, seq) if e == epoch => {
            latest_ack = Some(latest_ack.map_or(seq, |prev| prev.max(seq)));
        }
        NetworkSend::Control(e, payload) if e == epoch => {
            control_lane.push(NetworkSend::Control(e, payload));
        }
        NetworkSend::FsResponse(e, payload) if e == epoch => {
            control_lane.push(NetworkSend::FsResponse(e, payload));
        }
        NetworkSend::InsightsResponse(e, payload) if e == epoch => {
            control_lane.push(NetworkSend::InsightsResponse(e, payload));
        }
        NetworkSend::Data(e, seq, payload) if e == epoch => {
            data_lane.push(NetworkSend::Data(e, seq, payload));
        }
        NetworkSend::Ack(_, _)
        | NetworkSend::Control(_, _)
        | NetworkSend::FsResponse(_, _)
        | NetworkSend::InsightsResponse(_, _)
        | NetworkSend::Data(_, _, _) => {}
    };

    for frame in control.try_iter().take(limit) {
        taken += 1;
        classify(frame);
    }
    for frame in data.try_iter().take(limit.saturating_sub(taken)) {
        classify(frame);
    }

    let mut ordered = Vec::with_capacity(
        usize::from(latest_ack.is_some()) + control_lane.len() + data_lane.len(),
    );
    if let Some(seq) = latest_ack {
        ordered.push(NetworkSend::Ack(epoch, seq));
    }
    ordered.extend(control_lane);
    ordered.extend(data_lane);
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prioritizes_acks_and_control_ahead_of_data_while_preserving_data_seq() {
        let (tx, rx) = mpsc::sync_channel(16);
        tx.send(NetworkSend::Data(1, 10, json!({"k": "a"})))
            .unwrap();
        tx.send(NetworkSend::Ack(1, 3)).unwrap();
        tx.send(NetworkSend::Data(1, 11, json!({"k": "b"})))
            .unwrap();
        tx.send(NetworkSend::Control(1, json!({"type": "plugin_state"})))
            .unwrap();
        tx.send(NetworkSend::Ack(1, 5)).unwrap();
        tx.send(NetworkSend::Data(2, 99, json!({"stale": true})))
            .unwrap();

        let drained = drain_prioritized(&rx, 1, 64);
        assert_eq!(drained.len(), 4);
        assert!(matches!(drained[0], NetworkSend::Ack(1, 5)));
        assert!(matches!(drained[1], NetworkSend::Control(1, _)));
        assert!(matches!(drained[2], NetworkSend::Data(1, 10, _)));
        assert!(matches!(drained[3], NetworkSend::Data(1, 11, _)));
    }

    #[test]
    fn prioritizes_fs_and_insights_responses_ahead_of_data_and_drops_stale_epoch() {
        let (control_tx, control_rx) = mpsc::sync_channel(16);
        let (data_tx, data_rx) = mpsc::sync_channel(16);
        data_tx
            .send(NetworkSend::Data(7, 1, json!({"type": "ready"})))
            .unwrap();
        control_tx
            .send(NetworkSend::FsResponse(7, json!({"type": "fs_result"})))
            .unwrap();
        control_tx
            .send(NetworkSend::InsightsResponse(
                7,
                json!({"type": "insights_result", "request_id": "ins-1", "ok": true}),
            ))
            .unwrap();
        control_tx
            .send(NetworkSend::InsightsResponse(
                6,
                json!({"type": "insights_result", "request_id": "ins-stale"}),
            ))
            .unwrap();

        let drained = drain_prioritized_lanes(&control_rx, &data_rx, 7, 64);
        assert_eq!(drained.len(), 3);
        assert!(matches!(drained[0], NetworkSend::FsResponse(7, _)));
        assert!(matches!(drained[1], NetworkSend::InsightsResponse(7, _)));
        assert!(matches!(drained[2], NetworkSend::Data(7, 1, _)));
    }

    #[test]
    fn in_flight_window_bounds_bytes_and_frames_and_releases_on_ack() {
        let mut window = InFlightWindow::default();
        assert!(window.can_send());
        // A single oversized ready frame is always allowed when empty, then blocks until acked.
        window.record_sent(10, MAX_IN_FLIGHT_DATA_BYTES + 128);
        assert_eq!(window.len(), 1);
        assert!(!window.can_send());
        window.ack_through(9);
        assert!(!window.can_send());
        window.ack_through(10);
        assert_eq!(window.len(), 0);
        assert_eq!(window.total_bytes(), 0);
        assert!(window.can_send());

        for seq in 11..(11 + MAX_IN_FLIGHT_DATA_FRAMES as i64) {
            assert!(window.can_send());
            window.record_sent(seq, 1024);
        }
        assert!(!window.can_send());
        window.ack_through(12);
        assert!(window.can_send());
    }
}
