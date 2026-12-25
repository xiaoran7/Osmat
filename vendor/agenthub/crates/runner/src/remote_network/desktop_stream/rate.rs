//! Delay-based congestion control for the desktop video stream.
//!
//! The viewer acknowledges the newest record it has received together with how
//! long that record travelled. Travel time rising over the path's baseline means
//! a queue is building somewhere on the route, so the encoder slows down before
//! the picture starts to lag. Ack arrival itself is too irregular to judge that:
//! acks are HTTP posts that wait for each other.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

const MIN_BITRATE: u32 = 250_000;
const MIN_WIDTH: u32 = 480;
const START_BITRATE: u32 = 2_000_000;
const MAX_BITRATE: u32 = 20_000_000;
const BASELINE_WINDOW: Duration = Duration::from_secs(10);
const QUEUE_HIGH_MS: i64 = 90;
const QUEUE_LOW_MS: i64 = 35;
/// A queue this long means the rate is several times what the link carries.
const QUEUE_SEVERE_MS: i64 = 500;
const INCREASE_EVERY: Duration = Duration::from_millis(250);
/// Capture pauses once the oldest unacknowledged record is this late.
const STALL_SLACK: Duration = Duration::from_millis(300);
const STALL_BACKOFF: Duration = Duration::from_secs(1);
/// Always allow roughly one keyframe in flight, however slow the path.
const MIN_WINDOW_BYTES: u64 = 96 * 1024;
/// Below this the pictures are small updates such as a blinking cursor, which
/// measured up to 143 kbps, not motion.
const LIGHT_LOAD: u32 = 200_000;
/// What a sharpened picture may cost before it counts as motion: the encoder
/// keeps improving it for some pictures, measured at 50 to 120 kB.
const SHARPEN_BYTES: u64 = 128 * 1024;
const SHRINK_HOLD: Duration = Duration::from_secs(1);
const RESIZE_HOLD: Duration = Duration::from_secs(4);
const MAX_RESIZE_HOLD: Duration = Duration::from_secs(32);
/// Stillness after which a picture blurred by a slow link is sent sharper.
const IDLE_RECOVERY: Duration = Duration::from_secs(3);
const LOAD_WINDOW: Duration = Duration::from_secs(1);
/// Unchanged pictures still sent after motion stops, letting the encoder spend
/// its budget sharpening what the user is now reading.
pub(crate) const REFINE_FRAMES: u32 = 12;

#[derive(Clone, Copy)]
struct Sent {
    seq: u32,
    at: Instant,
    bytes: u64,
}

/// Recent minimum. Two staggered windows keep it honest when the route changes.
#[derive(Default)]
struct Baseline {
    current: Option<(i64, Instant)>,
    next: Option<(i64, Instant)>,
}

impl Baseline {
    fn observe(&mut self, value: i64, now: Instant) -> i64 {
        let keep_min = |slot: Option<(i64, Instant)>| match slot {
            Some((best, since)) => (best.min(value), since),
            None => (value, now),
        };
        let (current, next) = (keep_min(self.current), keep_min(self.next));
        if now.saturating_duration_since(current.1) >= BASELINE_WINDOW {
            self.current = Some((next.0, now));
            self.next = None;
        } else {
            self.current = Some(current);
            self.next = Some(next);
        }
        self.current.map_or(value, |(best, _)| best)
    }
}

pub(crate) struct RateController {
    bitrate: u32,
    probing: bool,
    /// Something arrived without queueing, so the round trip is a real one.
    proven: bool,
    rtt: Baseline,
    /// On the viewer's clock, so only differences mean anything.
    travel: Baseline,
    in_flight: VecDeque<Sent>,
    in_flight_bytes: u64,
    sent_bytes: u64,
    changed_at: Instant,
    load_from: Instant,
    load_bytes: u64,
    /// Pictures of a sharpened still left to send; they are not lasting load.
    settling: u32,
    /// Bytes still expected from it.
    sharpen_bytes: u64,
    /// The rate to return to after them, since they prove nothing about the link.
    resume_bitrate: u32,
    /// When the pictures last filled the link or queued on it.
    busy_at: Instant,
    width: u32,
    width_changed_at: Option<Instant>,
    /// Whether the last width change was an increase.
    grown: bool,
    grow_hold: Duration,
    /// The picture was already sent again for reading; its width is not one the
    /// link carries in motion.
    sharpened: bool,
}

impl RateController {
    pub(crate) fn new(now: Instant) -> Self {
        Self {
            bitrate: START_BITRATE,
            probing: true,
            proven: false,
            rtt: Baseline::default(),
            travel: Baseline::default(),
            in_flight: VecDeque::new(),
            in_flight_bytes: 0,
            sent_bytes: 0,
            changed_at: now,
            load_from: now,
            load_bytes: 0,
            settling: 0,
            sharpen_bytes: 0,
            resume_bitrate: START_BITRATE,
            busy_at: now,
            width: 0,
            width_changed_at: None,
            grown: false,
            grow_hold: RESIZE_HOLD,
            sharpened: false,
        }
    }

    pub(crate) fn bitrate(&self) -> u32 {
        self.bitrate
    }

    pub(crate) fn on_sent(&mut self, seq: u32, bytes: usize, now: Instant) {
        let bytes = bytes as u64;
        self.in_flight.push_back(Sent {
            seq,
            at: now,
            bytes,
        });
        self.in_flight_bytes += bytes;
        self.sent_bytes += bytes;
        if self.settling > 0 {
            self.settling -= 1;
            if self.settling == 0 && self.resume_bitrate < self.bitrate {
                self.set_bitrate(f64::from(self.resume_bitrate), now);
                self.probing = true;
            }
        }
        self.sharpen_bytes = self.sharpen_bytes.saturating_sub(bytes);
        // Sharpening sets the width's time too.
        let improving = self.sharpen_bytes > 0
            && self
                .width_changed_at
                .is_some_and(|at| now.saturating_duration_since(at) < RESIZE_HOLD);
        if self.settling > 0 || improving {
            (self.load_from, self.load_bytes) = (now, 0);
            return;
        }
        self.load_bytes += bytes;
        let elapsed = now.saturating_duration_since(self.load_from);
        if elapsed >= LOAD_WINDOW {
            let load = self.load_bytes as f64 * 8.0 / elapsed.as_secs_f64();
            // Pictures held back by a congested link stay far below the bitrate
            // until it has been cut far enough.
            let congested = self.busy_at > self.load_from;
            let rate = if congested { 0 } else { self.bitrate / 2 };
            if load >= f64::from(rate.max(LIGHT_LOAD)) {
                self.busy_at = now;
                self.sharpened = false;
            }
            (self.load_from, self.load_bytes) = (now, 0);
        }
    }

    pub(crate) fn on_ack(&mut self, seq: u32, travel_ms: i64, now: Instant) {
        let mut newest = None;
        while let Some(sent) = self.in_flight.front().copied() {
            if sent.seq > seq {
                break;
            }
            self.in_flight.pop_front();
            self.in_flight_bytes -= sent.bytes;
            newest = Some(sent);
        }
        let Some(sent) = newest else { return };
        let rtt = now.saturating_duration_since(sent.at);
        self.rtt.observe(rtt.as_millis() as i64, now);
        if self.travel.current.is_none() {
            // Nothing to compare the first arrival with, so it proves nothing.
            self.travel.observe(travel_ms, now);
            (self.changed_at, self.sent_bytes) = (now, 0);
            return;
        }
        let queued = travel_ms - self.travel.observe(travel_ms, now);
        if queued > QUEUE_SEVERE_MS {
            self.back_off(0.5, now);
        } else if queued > QUEUE_HIGH_MS {
            self.back_off(0.8, now);
        } else if queued < QUEUE_LOW_MS {
            self.grow(now);
        }
    }

    fn base_rtt(&self) -> Duration {
        Duration::from_millis(self.rtt.current.map_or(200, |(rtt, _)| rtt as u64))
    }

    /// Longest healthy wait: an ack post may first wait for the previous one.
    fn ack_deadline(&self) -> Duration {
        self.base_rtt() * 2 + STALL_SLACK
    }

    fn grow(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.changed_at);
        if elapsed < INCREASE_EVERY {
            return;
        }
        self.proven = true;
        // An idle desktop says nothing about spare capacity.
        let sent_bps = self.sent_bytes as f64 * 8.0 / elapsed.as_secs_f64();
        if sent_bps >= f64::from(self.bitrate) * 0.5 {
            let factor = if self.probing { 1.25 } else { 1.06 };
            self.set_bitrate(f64::from(self.bitrate) * factor, now);
        } else {
            self.changed_at = now;
            self.sent_bytes = 0;
        }
    }

    fn back_off(&mut self, factor: f64, now: Instant) {
        self.busy_at = now;
        // One reduction per round trip: older acks describe the previous rate.
        let settle = self.base_rtt() + Duration::from_millis(100);
        if now.saturating_duration_since(self.changed_at) < settle {
            return;
        }
        self.probing = false;
        self.set_bitrate(f64::from(self.bitrate) * factor, now);
    }

    fn set_bitrate(&mut self, target: f64, now: Instant) {
        self.bitrate = (target as u32).clamp(MIN_BITRATE, MAX_BITRATE);
        self.changed_at = now;
        self.sent_bytes = 0;
    }

    /// Little traffic never earns a higher rate through acks, so text would stay
    /// blurred after motion stops, even with only a cursor blinking. Returns
    /// whether the picture should be sent again, larger if it had shrunk.
    pub(crate) fn sharpen_when_quiet(&mut self, requested: u32, now: Instant) -> bool {
        let since = |at: Instant| now.saturating_duration_since(at);
        let bitrate = self.bitrate.max(START_BITRATE);
        let width = fitted_width(bitrate, requested).max(self.width);
        let blurred = width > self.width || (self.bitrate < bitrate && !self.sharpened);
        // A still picture costs the link once, so the longer waits that failed
        // attempts during motion earned do not apply.
        let held = self
            .width_changed_at
            .is_none_or(|at| since(at) < RESIZE_HOLD);
        if !blurred || held || since(self.busy_at) < IDLE_RECOVERY {
            return false;
        }
        self.resume_bitrate = self.bitrate;
        self.set_bitrate(f64::from(bitrate), now);
        (self.width, self.width_changed_at) = (width, Some(now));
        (self.grown, self.sharpened) = (false, true);
        (self.settling, self.sharpen_bytes) = (REFINE_FRAMES, SHARPEN_BYTES);
        true
    }

    /// The gateway dropped records, so their acks will never arrive.
    pub(crate) fn on_congested(&mut self, now: Instant) {
        self.in_flight.clear();
        self.in_flight_bytes = 0;
        self.back_off(0.6, now);
    }

    /// Whether another picture may be captured. Refusing here skips frames
    /// before they are encoded, so no keyframe is needed to recover.
    pub(crate) fn may_send(&mut self, now: Instant) -> bool {
        let Some(oldest) = self.in_flight.front().copied() else {
            return true;
        };
        let age = now.saturating_duration_since(oldest.at);
        let deadline = self.ack_deadline();
        if age > deadline + STALL_BACKOFF {
            self.back_off(0.6, now);
        }
        // Until proven, the measured round trip may be mostly queueing.
        let window = if self.proven {
            // Slack in bytes too: whatever is in flight when a fast link turns
            // slow has to drain before anything newer is seen.
            let bytes =
                |time: Duration| (f64::from(self.bitrate) / 8.0 * time.as_secs_f64()) as u64;
            bytes(self.base_rtt() * 2) + bytes(STALL_SLACK).min(MIN_WINDOW_BYTES)
        } else {
            0
        };
        age <= deadline && self.in_flight_bytes < window.max(MIN_WINDOW_BYTES)
    }

    /// Resolution goes down with the bitrate so motion stays smooth; it is held
    /// between changes because every switch costs a keyframe.
    pub(crate) fn width(&mut self, requested: u32, now: Instant) -> u32 {
        let fitted = fitted_width(self.bitrate, requested);
        // Shrinking relieves a full link, so it does not wait as long.
        let shrinking = fitted < self.width;
        let hold = if shrinking {
            SHRINK_HOLD
        } else {
            self.grow_hold
        };
        let held = self
            .width_changed_at
            .is_some_and(|at| now.saturating_duration_since(at) < hold)
            || (shrinking && self.sharpened);
        if self.width == 0 || (fitted != self.width && !held) {
            // A larger picture the link could not carry is retried ever later.
            let kept = self
                .width_changed_at
                .map_or(Duration::MAX, |at| now.saturating_duration_since(at));
            if shrinking && self.grown && kept < RESIZE_HOLD * 2 {
                self.grow_hold = (self.grow_hold * 2).min(MAX_RESIZE_HOLD);
            } else if self.grown {
                self.grow_hold = RESIZE_HOLD;
            }
            self.grown = self.width != 0 && !shrinking;
            self.sharpened = false;
            self.width = fitted;
            self.width_changed_at = Some(now);
        } else if self.width > requested {
            // A lower limit says nothing about the link.
            (self.width, self.width_changed_at) = (requested, Some(now));
        }
        self.width
    }

    /// Follows the width rather than the bitrate: a new frame rate costs a new
    /// encoder and keyframe, which a new width needs anyway.
    pub(crate) fn fps(&self, requested: u32, max_width: u32) -> u32 {
        if self.width <= MIN_WIDTH && max_width > MIN_WIDTH {
            requested.min(30)
        } else {
            requested
        }
    }
}

fn fitted_width(bitrate: u32, requested: u32) -> u32 {
    match bitrate {
        0..400_000 => MIN_WIDTH,
        400_000..600_000 => 640,
        600_000..1_200_000 => 960,
        1_200_000..2_500_000 => 1280,
        2_500_000..6_000_000 => 1920,
        _ => 3840,
    }
    .min(requested)
}

#[cfg(test)]
mod tests;
