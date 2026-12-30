// Author: Tanner
// Osmat — Windows Taskbar Status State Machine (Progress Bar, Pure-Rust Numeric Overlay Badge, Unfocused Attention Flash)

use serde::Deserialize;
use std::sync::{Mutex, OnceLock};
use tauri::image::Image;
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{AppHandle, Manager, UserAttentionType, WebviewWindow, Window};

pub const BADGE_SIZE: u32 = 32;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskbarStatusPayload {
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub waiting_count: u32,
    #[serde(default)]
    pub unread_error_count: u32,
    #[serde(default)]
    pub attention_seq: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TaskbarProgress {
    #[default]
    None,
    Indeterminate,
    Paused,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadgeTone {
    Waiting,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadgeLabel {
    Digit(u8),
    NinePlus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BadgeSpec {
    pub tone: BadgeTone,
    pub label: BadgeLabel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlashAction {
    Start,
    Stop,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TaskbarEffects {
    pub progress: Option<TaskbarProgress>,
    pub badge: Option<Option<BadgeSpec>>,
    pub flash: Option<FlashAction>,
}

impl TaskbarEffects {
    pub fn is_empty(&self) -> bool {
        self.progress.is_none() && self.badge.is_none() && self.flash.is_none()
    }
}

#[derive(Debug, Default)]
pub struct TaskbarStatusState {
    focused: bool,
    flashing: bool,
    busy: bool,
    waiting_count: u32,
    unread_error_count: u32,
    last_attention_seq: u64,
    applied_progress: TaskbarProgress,
    applied_badge: Option<BadgeSpec>,
}

impl TaskbarStatusState {
    pub fn new(focused: bool) -> Self {
        Self {
            focused,
            ..Self::default()
        }
    }

    pub fn sync_focus_hint(&mut self, focused: Option<bool>) {
        if let Some(is_focused) = focused {
            self.focused = is_focused;
            if is_focused {
                self.unread_error_count = 0;
            }
        }
    }

    pub fn update(&mut self, payload: TaskbarStatusPayload) -> TaskbarEffects {
        let prev_waiting = self.waiting_count;
        let prev_errors = self.unread_error_count;
        let prev_attention_seq = self.last_attention_seq;

        self.busy = payload.busy;
        self.waiting_count = payload.waiting_count;
        self.unread_error_count = if self.focused {
            0
        } else {
            payload.unread_error_count
        };
        if payload.attention_seq > self.last_attention_seq {
            self.last_attention_seq = payload.attention_seq;
        }

        let new_attention_arrived = payload.attention_seq > prev_attention_seq
            || self.waiting_count > prev_waiting
            || self.unread_error_count > prev_errors;
        let has_attention_items = self.waiting_count > 0 || self.unread_error_count > 0;

        let flash = if !self.focused && has_attention_items && new_attention_arrived {
            self.flashing = true;
            Some(FlashAction::Start)
        } else if self.flashing && (self.focused || !has_attention_items) {
            self.flashing = false;
            Some(FlashAction::Stop)
        } else {
            None
        };

        self.diff_visual_effects(flash)
    }

    pub fn set_focused(&mut self, focused: bool) -> TaskbarEffects {
        self.focused = focused;
        if !focused {
            return TaskbarEffects::default();
        }
        self.unread_error_count = 0;
        let flash = if self.flashing {
            self.flashing = false;
            Some(FlashAction::Stop)
        } else {
            None
        };
        self.diff_visual_effects(flash)
    }

    fn desired_progress(&self) -> TaskbarProgress {
        if self.waiting_count > 0 {
            TaskbarProgress::Paused
        } else if self.unread_error_count > 0 {
            TaskbarProgress::Error
        } else if self.busy {
            TaskbarProgress::Indeterminate
        } else {
            TaskbarProgress::None
        }
    }

    fn desired_badge(&self) -> Option<BadgeSpec> {
        let total = self.waiting_count.saturating_add(self.unread_error_count);
        let label = clamp_badge_label(total)?;
        let tone = if self.waiting_count > 0 {
            BadgeTone::Waiting
        } else {
            BadgeTone::Error
        };
        Some(BadgeSpec { tone, label })
    }

    fn diff_visual_effects(&mut self, flash: Option<FlashAction>) -> TaskbarEffects {
        let next_progress = self.desired_progress();
        let next_badge = self.desired_badge();

        let progress = if next_progress != self.applied_progress {
            self.applied_progress = next_progress;
            Some(next_progress)
        } else {
            None
        };

        let badge = if next_badge != self.applied_badge {
            self.applied_badge = next_badge;
            Some(next_badge)
        } else {
            None
        };

        TaskbarEffects {
            progress,
            badge,
            flash,
        }
    }
}

pub fn clamp_badge_label(count: u32) -> Option<BadgeLabel> {
    match count {
        0 => None,
        1..=9 => Some(BadgeLabel::Digit(count as u8)),
        _ => Some(BadgeLabel::NinePlus),
    }
}

// 5x7 crisp bitmap font rows (MSB = leftmost pixel in low 5 bits).
fn digit_bitmap(digit: u8) -> [u8; 7] {
    match digit {
        1 => [
            0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        2 => [
            0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111,
        ],
        3 => [
            0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110,
        ],
        4 => [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        5 => [
            0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
        ],
        6 => [
            0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        7 => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        8 => [
            0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
        ],
        9 => [
            0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100,
        ],
        _ => [0; 7],
    }
}

const PLUS_BITMAP: [u8; 7] = [
    0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000,
];

fn paint_glyph_2x(buf: &mut [u8], bitmap: [u8; 7], origin_x: u32, origin_y: u32) {
    for (row_idx, bits) in bitmap.iter().enumerate() {
        for col_idx in 0..5u32 {
            if (bits & (1 << (4 - col_idx))) == 0 {
                continue;
            }
            let base_x = origin_x + col_idx * 2;
            let base_y = origin_y + (row_idx as u32) * 2;
            for dy in 0..2 {
                for dx in 0..2 {
                    let x = base_x + dx;
                    let y = base_y + dy;
                    if x < BADGE_SIZE && y < BADGE_SIZE {
                        let offset = ((y * BADGE_SIZE + x) * 4) as usize;
                        buf[offset..offset + 4].copy_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]);
                    }
                }
            }
        }
    }
}

/// Renders a high-contrast 32x32 RGBA badge icon in pure Rust (`1`..`9` or `9+`).
pub fn render_badge_rgba(spec: BadgeSpec) -> Vec<u8> {
    let mut buf = vec![0u8; (BADGE_SIZE * BADGE_SIZE * 4) as usize];
    let fill: [u8; 4] = match spec.tone {
        // Burnt amber (#B45309) and vivid crimson (#DC2626), both >= 4.8:1 contrast with white.
        BadgeTone::Waiting => [0xB4, 0x53, 0x09, 0xFF],
        BadgeTone::Error => [0xDC, 0x26, 0x26, 0xFF],
    };
    let border: [u8; 4] = [0x18, 0x18, 0x1B, 0xE6];
    let center = (BADGE_SIZE as f32 - 1.0) * 0.5;
    let outer_r2 = 15.2_f32 * 15.2_f32;
    let inner_r2 = 13.7_f32 * 13.7_f32;

    for y in 0..BADGE_SIZE {
        let dy = y as f32 - center;
        for x in 0..BADGE_SIZE {
            let dx = x as f32 - center;
            let dist2 = dx * dx + dy * dy;
            let offset = ((y * BADGE_SIZE + x) * 4) as usize;
            if dist2 <= inner_r2 {
                buf[offset..offset + 4].copy_from_slice(&fill);
            } else if dist2 <= outer_r2 {
                buf[offset..offset + 4].copy_from_slice(&border);
            }
        }
    }

    match spec.label {
        BadgeLabel::Digit(n) => {
            paint_glyph_2x(&mut buf, digit_bitmap(n), 11, 9);
        }
        BadgeLabel::NinePlus => {
            paint_glyph_2x(&mut buf, digit_bitmap(9), 5, 9);
            paint_glyph_2x(&mut buf, PLUS_BITMAP, 17, 9);
        }
    }

    buf
}

fn state_slot() -> &'static Mutex<TaskbarStatusState> {
    static STATE: OnceLock<Mutex<TaskbarStatusState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(TaskbarStatusState::default()))
}

fn to_tauri_progress(progress: TaskbarProgress) -> ProgressBarState {
    match progress {
        TaskbarProgress::None => ProgressBarState {
            status: Some(ProgressBarStatus::None),
            progress: None,
        },
        TaskbarProgress::Indeterminate => ProgressBarState {
            status: Some(ProgressBarStatus::Indeterminate),
            progress: None,
        },
        TaskbarProgress::Paused => ProgressBarState {
            status: Some(ProgressBarStatus::Paused),
            progress: Some(100),
        },
        TaskbarProgress::Error => ProgressBarState {
            status: Some(ProgressBarStatus::Error),
            progress: Some(100),
        },
    }
}

fn apply_effects_to_webview(webview: &WebviewWindow, effects: TaskbarEffects) {
    if let Some(progress) = effects.progress {
        let _ = webview.set_progress_bar(to_tauri_progress(progress));
    }
    if let Some(badge_opt) = effects.badge {
        match badge_opt {
            Some(spec) => {
                let rgba = render_badge_rgba(spec);
                let _ =
                    webview.set_overlay_icon(Some(Image::new_owned(rgba, BADGE_SIZE, BADGE_SIZE)));
            }
            None => {
                let _ = webview.set_overlay_icon(None);
            }
        }
    }
    if let Some(flash) = effects.flash {
        match flash {
            FlashAction::Start => {
                let _ = webview.request_user_attention(Some(UserAttentionType::Informational));
            }
            FlashAction::Stop => {
                let _ = webview.request_user_attention(None);
            }
        }
    }
}

fn apply_status_on_main_thread(app: &AppHandle, payload: TaskbarStatusPayload) {
    let Some(webview) = app.get_webview_window("main") else {
        return;
    };
    let focused_hint = webview.is_focused().ok();
    let effects = {
        let mut guard = state_slot().lock().unwrap_or_else(|e| e.into_inner());
        guard.sync_focus_hint(focused_hint);
        guard.update(payload)
    };
    if !effects.is_empty() {
        apply_effects_to_webview(&webview, effects);
    }
}

pub(crate) fn on_window_focused(window: &Window, focused: bool) {
    let effects = {
        let mut guard = state_slot().lock().unwrap_or_else(|e| e.into_inner());
        guard.set_focused(focused)
    };
    if effects.is_empty() {
        return;
    }
    if let Some(webview) = window.app_handle().get_webview_window("main") {
        apply_effects_to_webview(&webview, effects);
    }
}

pub(crate) fn reset() {
    let mut guard = state_slot().lock().unwrap_or_else(|e| e.into_inner());
    *guard = TaskbarStatusState::default();
}

#[tauri::command]
pub(crate) async fn osmat_set_taskbar_status(app: AppHandle, status: TaskbarStatusPayload) -> bool {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        apply_status_on_main_thread(&handle, status);
    })
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn priority_order_maps_waiting_over_error_over_busy_over_idle() {
        let mut state = TaskbarStatusState::new(false);

        // Idle on fresh state produces no redundant effects.
        assert!(state.update(TaskbarStatusPayload::default()).is_empty());

        // Busy -> Indeterminate, no badge, no flash.
        let eff = state.update(TaskbarStatusPayload {
            busy: true,
            ..Default::default()
        });
        assert_eq!(eff.progress, Some(TaskbarProgress::Indeterminate));
        assert_eq!(eff.badge, None);
        assert_eq!(eff.flash, None);

        // Error overrides Busy -> Error + red badge(1) + flash while unfocused.
        let eff = state.update(TaskbarStatusPayload {
            busy: true,
            unread_error_count: 1,
            attention_seq: 1,
            ..Default::default()
        });
        assert_eq!(eff.progress, Some(TaskbarProgress::Error));
        assert_eq!(
            eff.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Error,
                label: BadgeLabel::Digit(1),
            }))
        );
        assert_eq!(eff.flash, Some(FlashAction::Start));

        // Waiting overrides Error and Busy -> Paused + amber badge(3 = 2 waiting + 1 error).
        let eff = state.update(TaskbarStatusPayload {
            busy: true,
            waiting_count: 2,
            unread_error_count: 1,
            attention_seq: 2,
        });
        assert_eq!(eff.progress, Some(TaskbarProgress::Paused));
        assert_eq!(
            eff.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Waiting,
                label: BadgeLabel::Digit(3),
            }))
        );
        assert_eq!(eff.flash, Some(FlashAction::Start));

        // Clearing waiting & errors while still busy returns to Indeterminate and clears badge + flash.
        let eff = state.update(TaskbarStatusPayload {
            busy: true,
            waiting_count: 0,
            unread_error_count: 0,
            attention_seq: 2,
        });
        assert_eq!(eff.progress, Some(TaskbarProgress::Indeterminate));
        assert_eq!(eff.badge, Some(None));
        assert_eq!(eff.flash, Some(FlashAction::Stop));

        // Returning to idle clears progress bar.
        let eff = state.update(TaskbarStatusPayload {
            busy: false,
            waiting_count: 0,
            unread_error_count: 0,
            attention_seq: 2,
        });
        assert_eq!(eff.progress, Some(TaskbarProgress::None));
        assert_eq!(eff.badge, None);
        assert_eq!(eff.flash, None);
    }

    #[test]
    fn badge_count_clamping_covers_zero_digits_and_nine_plus() {
        assert_eq!(clamp_badge_label(0), None);
        for n in 1..=9 {
            assert_eq!(clamp_badge_label(n), Some(BadgeLabel::Digit(n as u8)));
        }
        assert_eq!(clamp_badge_label(10), Some(BadgeLabel::NinePlus));
        assert_eq!(clamp_badge_label(u32::MAX), Some(BadgeLabel::NinePlus));
    }

    #[test]
    fn deduplication_skips_identical_updates_and_clamped_badge_redraws() {
        let mut state = TaskbarStatusState::new(false);
        let first = state.update(TaskbarStatusPayload {
            busy: false,
            waiting_count: 10,
            unread_error_count: 0,
            attention_seq: 1,
        });
        assert_eq!(first.progress, Some(TaskbarProgress::Paused));
        assert_eq!(
            first.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Waiting,
                label: BadgeLabel::NinePlus,
            }))
        );
        assert_eq!(first.flash, Some(FlashAction::Start));

        // Exact repeat produces zero effects.
        assert!(state
            .update(TaskbarStatusPayload {
                busy: false,
                waiting_count: 10,
                unread_error_count: 0,
                attention_seq: 1,
            })
            .is_empty());

        // Incrementing from 10 to 11 keeps NinePlus badge without redrawing, but still flashes.
        let next = state.update(TaskbarStatusPayload {
            busy: false,
            waiting_count: 11,
            unread_error_count: 0,
            attention_seq: 2,
        });
        assert_eq!(next.progress, None);
        assert_eq!(next.badge, None);
        assert_eq!(next.flash, Some(FlashAction::Start));
    }

    #[test]
    fn focus_clears_flash_and_unread_errors_while_keeping_waiting_state() {
        let mut state = TaskbarStatusState::new(false);

        // Unfocused failure triggers red error progress, badge, and flash.
        let eff = state.update(TaskbarStatusPayload {
            busy: false,
            waiting_count: 0,
            unread_error_count: 2,
            attention_seq: 1,
        });
        assert_eq!(eff.progress, Some(TaskbarProgress::Error));
        assert_eq!(
            eff.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Error,
                label: BadgeLabel::Digit(2),
            }))
        );
        assert_eq!(eff.flash, Some(FlashAction::Start));

        // Focusing immediately stops flash and clears unread error progress & badge.
        let focused_eff = state.set_focused(true);
        assert_eq!(focused_eff.progress, Some(TaskbarProgress::None));
        assert_eq!(focused_eff.badge, Some(None));
        assert_eq!(focused_eff.flash, Some(FlashAction::Stop));

        // While focused, new waiting approval shows Paused + badge, but does NOT flash.
        let waiting_eff = state.update(TaskbarStatusPayload {
            busy: false,
            waiting_count: 1,
            unread_error_count: 0,
            attention_seq: 2,
        });
        assert_eq!(waiting_eff.progress, Some(TaskbarProgress::Paused));
        assert_eq!(
            waiting_eff.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Waiting,
                label: BadgeLabel::Digit(1),
            }))
        );
        assert_eq!(waiting_eff.flash, None);

        // Blur, add an unread error + new approval -> flashes and shows combined count 3.
        assert!(state.set_focused(false).is_empty());
        let blur_eff = state.update(TaskbarStatusPayload {
            busy: false,
            waiting_count: 2,
            unread_error_count: 1,
            attention_seq: 3,
        });
        assert_eq!(blur_eff.progress, None);
        assert_eq!(
            blur_eff.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Waiting,
                label: BadgeLabel::Digit(3),
            }))
        );
        assert_eq!(blur_eff.flash, Some(FlashAction::Start));

        // Focus stops flash and drops unread error from badge, keeping Paused + waiting badge(2).
        let refocus_eff = state.set_focused(true);
        assert_eq!(refocus_eff.progress, None);
        assert_eq!(
            refocus_eff.badge,
            Some(Some(BadgeSpec {
                tone: BadgeTone::Waiting,
                label: BadgeLabel::Digit(2),
            }))
        );
        assert_eq!(refocus_eff.flash, Some(FlashAction::Stop));
    }

    #[test]
    fn render_badge_rgba_produces_distinct_high_contrast_32x32_icons() {
        let one_waiting = render_badge_rgba(BadgeSpec {
            tone: BadgeTone::Waiting,
            label: BadgeLabel::Digit(1),
        });
        let two_waiting = render_badge_rgba(BadgeSpec {
            tone: BadgeTone::Waiting,
            label: BadgeLabel::Digit(2),
        });
        let nine_plus_error = render_badge_rgba(BadgeSpec {
            tone: BadgeTone::Error,
            label: BadgeLabel::NinePlus,
        });

        assert_eq!(one_waiting.len(), (BADGE_SIZE * BADGE_SIZE * 4) as usize);
        assert_eq!(
            nine_plus_error.len(),
            (BADGE_SIZE * BADGE_SIZE * 4) as usize
        );
        // Corner pixel (0, 0) outside badge circle stays transparent.
        assert_eq!(&one_waiting[0..4], &[0, 0, 0, 0]);
        // Distinct glyphs and tones produce distinct RGBA buffers.
        assert_ne!(one_waiting, two_waiting);
        assert_ne!(one_waiting, nine_plus_error);
        // White glyph pixels must be present inside the badge.
        assert!(one_waiting
            .as_chunks::<4>()
            .0
            .contains(&[0xFF, 0xFF, 0xFF, 0xFF]));
        assert!(nine_plus_error
            .as_chunks::<4>()
            .0
            .contains(&[0xFF, 0xFF, 0xFF, 0xFF]));
    }

    #[test]
    fn reset_clears_cached_visual_state_for_reopened_window() {
        let mut state = TaskbarStatusState::new(false);
        let first = state.update(TaskbarStatusPayload {
            busy: true,
            waiting_count: 0,
            unread_error_count: 0,
            attention_seq: 0,
        });
        assert_eq!(first.progress, Some(TaskbarProgress::Indeterminate));

        // Simulate window destroy + reset.
        state = TaskbarStatusState::default();

        // Reopened window syncing the same busy state must re-apply Indeterminate.
        let reopened = state.update(TaskbarStatusPayload {
            busy: true,
            waiting_count: 0,
            unread_error_count: 0,
            attention_seq: 0,
        });
        assert_eq!(reopened.progress, Some(TaskbarProgress::Indeterminate));
    }
}
