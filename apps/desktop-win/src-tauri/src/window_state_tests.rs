// Author: Tanner
// Osmat — Unit tests for persisted main window placement, DPI rescaling, and flush gate

use super::*;
use std::cell::{Cell, RefCell};
use std::sync::Arc;
use std::thread;

static APPLY_GUARD_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn placement_atomic_roundtrip_and_corrupt_fallback() {
    let dir = std::env::temp_dir().join(format!("osmat-window-state-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let path = dir.join(WINDOW_STATE_FILENAME);

    let sample = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 1960,
        y: 80,
        width: 1440,
        height: 900,
        maximized: true,
        scale_factor: 1.5,
    };
    save_window_placement_atomic(&path, &sample).expect("atomic save");
    let loaded = load_window_placement_from_path(&path).expect("load saved");
    assert_eq!(loaded, sample);

    fs::write(&path, "{not-valid-json").expect("write corrupt");
    assert_eq!(load_window_placement_from_path(&path), None);

    fs::write(
        &path,
        r#"{"version":1,"x":0,"y":0,"width":0,"height":800,"maximized":false,"scaleFactor":1.0}"#,
    )
    .expect("write zero width");
    assert_eq!(load_window_placement_from_path(&path), None);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn monitor_clamping_handles_secondary_disconnected_and_min_size() {
    let primary = MonitorWorkArea {
        x: 0,
        y: 0,
        width: 1920,
        height: 1040,
        scale_factor: 1.0,
    };
    let secondary = MonitorWorkArea {
        x: 1920,
        y: 0,
        width: 2560,
        height: 1400,
        scale_factor: 1.25,
    };

    let on_secondary = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 2100,
        y: 120,
        width: 1600,
        height: 1000,
        maximized: false,
        scale_factor: 1.25,
    };
    let clamped_sec =
        clamp_placement_to_monitors(&on_secondary, &[primary, secondary]).expect("secondary");
    assert_eq!(clamped_sec.x, 2100);
    assert_eq!(clamped_sec.y, 120);
    assert_eq!(clamped_sec.width, 1600);
    assert_eq!(clamped_sec.height, 1000);

    let clamped_primary =
        clamp_placement_to_monitors(&on_secondary, &[primary]).expect("clamped to primary");
    assert!(clamped_primary.x >= primary.x);
    assert!(clamped_primary.x + clamped_primary.width as i32 <= primary.x + primary.width as i32);
    assert!(clamped_primary.y >= primary.y);
    assert!(clamped_primary.y + clamped_primary.height as i32 <= primary.y + primary.height as i32);

    let tiny = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 50,
        y: 50,
        width: 300,
        height: 200,
        maximized: false,
        scale_factor: 1.0,
    };
    let min_clamped = clamp_placement_to_monitors(&tiny, &[primary]).expect("min clamped");
    assert_eq!(min_clamped.width, 920);
    assert_eq!(min_clamped.height, 620);

    assert_eq!(clamp_placement_to_monitors(&tiny, &[]), None);
}

#[test]
fn clamp_rescales_physical_size_across_dpi_downscale_and_upscale() {
    let laptop_100 = MonitorWorkArea {
        x: 0,
        y: 0,
        width: 1920,
        height: 1040,
        scale_factor: 1.0,
    };
    let uhd_200 = MonitorWorkArea {
        x: 0,
        y: 0,
        width: 3840,
        height: 2080,
        scale_factor: 2.0,
    };

    let saved_200 = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 400,
        y: 200,
        width: 2560,
        height: 1640,
        maximized: false,
        scale_factor: 2.0,
    };
    let downscaled = clamp_placement_to_monitors(&saved_200, &[laptop_100]).expect("downscale");
    assert_eq!(downscaled.width, 1280);
    assert_eq!(downscaled.height, 820);
    assert_eq!(downscaled.scale_factor, 1.0);
    assert!(downscaled.x >= 0 && downscaled.x + downscaled.width as i32 <= 1920);
    assert!(downscaled.y >= 0 && downscaled.y + downscaled.height as i32 <= 1040);

    let saved_100 = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 100,
        y: 80,
        width: 1280,
        height: 820,
        maximized: false,
        scale_factor: 1.0,
    };
    let upscaled = clamp_placement_to_monitors(&saved_100, &[uhd_200]).expect("upscale");
    assert_eq!(upscaled.width, 2560);
    assert_eq!(upscaled.height, 1640);
    assert_eq!(upscaled.scale_factor, 2.0);
    assert!(upscaled.x >= 0 && upscaled.x + upscaled.width as i32 <= 3840);
    assert!(upscaled.y >= 0 && upscaled.y + upscaled.height as i32 <= 2080);

    // Extreme scale factors clamp to 0.5..=8.0 without overflow.
    let extreme_saved = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 0,
        y: 0,
        width: u32::MAX,
        height: u32::MAX,
        maximized: false,
        scale_factor: 0.1,
    };
    let clamped_extreme = clamp_placement_to_monitors(&extreme_saved, &[uhd_200]).expect("extreme");
    assert_eq!(
        (clamped_extreme.width, clamped_extreme.height),
        (3840, 2080)
    );
}

fn test_bounds(x: i32, y: i32, width: u32, height: u32, scale_factor: f64) -> MonitorWorkArea {
    MonitorWorkArea {
        x,
        y,
        width,
        height,
        scale_factor,
    }
}

#[test]
fn tracker_preserves_normal_bounds_when_maximized_and_ignores_minimized() {
    let mut tracker = PlacementTracker::default();
    let normal = tracker
        .update(test_bounds(120, 90, 1320, 860, 1.0), false, false)
        .expect("normal");
    assert!(!normal.maximized);

    let maxed = tracker
        .update(test_bounds(0, 0, 1920, 1040, 1.0), true, false)
        .expect("maximized");
    assert!(maxed.maximized);
    assert_eq!(
        (maxed.x, maxed.y, maxed.width, maxed.height),
        (120, 90, 1320, 860)
    );

    assert_eq!(
        tracker.update(test_bounds(-32000, -32000, 160, 28, 1.0), false, true),
        None
    );
    assert_eq!(
        tracker.update(test_bounds(0, 0, 0, 0, 1.0), false, false),
        None
    );
    assert_eq!(tracker.current, Some(maxed));
}

#[test]
fn tracker_rescales_and_reanchors_maximized_window_on_monitor_or_dpi_change() {
    let mut tracker = PlacementTracker::default();
    tracker
        .update(test_bounds(120, 90, 1280, 820, 1.0), false, false)
        .expect("normal");
    let same = tracker
        .update(test_bounds(0, 0, 1920, 1040, 1.0), true, false)
        .expect("same monitor max");
    assert_eq!(
        (same.x, same.y, same.width, same.height, same.scale_factor),
        (120, 90, 1280, 820, 1.0)
    );

    let moved_200 = tracker
        .update(test_bounds(1920, 0, 3840, 2080, 2.0), true, false)
        .expect("move to 200% monitor");
    assert!(moved_200.maximized);
    assert_eq!(moved_200.width, 2560);
    assert_eq!(moved_200.height, 1640);
    assert_eq!(moved_200.scale_factor, 2.0);
    assert!(moved_200.x >= 1920 && moved_200.x + moved_200.width as i32 <= 1920 + 3840);
    assert!(moved_200.y >= 0 && moved_200.y + moved_200.height as i32 <= 2080);

    let moved_back = tracker
        .update(test_bounds(0, 0, 1920, 1040, 1.0), true, false)
        .expect("move back to 100% monitor");
    assert!(moved_back.maximized);
    assert_eq!(moved_back.width, 1280);
    assert_eq!(moved_back.height, 820);
    assert_eq!(moved_back.scale_factor, 1.0);
    assert!(moved_back.x >= 0 && moved_back.x + moved_back.width as i32 <= 1920);
    assert!(moved_back.y >= 0 && moved_back.y + moved_back.height as i32 <= 1040);

    let same_dpi_other = tracker
        .update(test_bounds(-1920, 0, 1920, 1040, 1.0), true, false)
        .expect("move to left 100% monitor");
    assert!(same_dpi_other.maximized);
    assert_eq!(
        (
            same_dpi_other.width,
            same_dpi_other.height,
            same_dpi_other.scale_factor
        ),
        (1280, 820, 1.0)
    );
    assert!(same_dpi_other.x >= -1920 && same_dpi_other.x + same_dpi_other.width as i32 <= 0);

    let dpi_only = tracker
        .update(test_bounds(-1920, 0, 2880, 1560, 1.5), true, false)
        .expect("same monitor dpi change");
    assert!(dpi_only.maximized);
    assert_eq!(dpi_only.width, 1920);
    assert_eq!(dpi_only.height, 1230);
    assert_eq!(dpi_only.scale_factor, 1.5);
    assert!(dpi_only.x >= -1920 && dpi_only.x + dpi_only.width as i32 <= -1920 + 2880);
    assert!(dpi_only.y >= 0 && dpi_only.y + dpi_only.height as i32 <= 1560);
}

#[test]
fn pending_restore_maximized_consumes_once() {
    set_pending_restore_maximized(true);
    assert!(is_pending_restore_maximized());
    assert!(take_pending_restore_maximized());
    assert!(!is_pending_restore_maximized());
    assert!(!take_pending_restore_maximized());

    set_pending_restore_maximized(false);
    assert!(!is_pending_restore_maximized());
    assert!(!take_pending_restore_maximized());
}

#[test]
fn pending_restore_maximized_guards_events_until_ui_thread_maximize_finishes() {
    let mut tracker = PlacementTracker::default();
    let saved = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 120,
        y: 80,
        width: 1400,
        height: 900,
        maximized: true,
        scale_factor: 1.0,
    };
    tracker.seed(saved.clone());
    set_pending_restore_maximized(true);

    // Worker schedules reveal; UI thread peeks pending flag to plan maximize without clearing yet.
    let plan = plan_window_reveal(is_pending_restore_maximized(), true);
    assert!(plan.maximize);
    assert!(is_pending_restore_maximized());

    // Intermediate non-maximized Moved/Resized emitted before or during unminimize/maximize are skipped.
    assert!(should_skip_window_event_update(
        false,
        is_pending_restore_maximized(),
        false
    ));
    if !should_skip_window_event_update(false, is_pending_restore_maximized(), false) {
        let _ = tracker.update(test_bounds(120, 80, 1280, 820, 1.0), false, false);
    }
    assert_eq!(tracker.current, Some(saved.clone()));

    // Maximized event emitted once live_win.maximize() completes is accepted and keeps maximized=true.
    assert!(!should_skip_window_event_update(
        false,
        is_pending_restore_maximized(),
        true
    ));
    let after_max = tracker
        .update(test_bounds(0, 0, 1920, 1040, 1.0), true, false)
        .expect("maximized update");
    assert!(after_max.maximized);

    // Clearing via take_pending_restore_maximized() after maximize finishes re-enables normal tracking.
    assert!(take_pending_restore_maximized());
    assert!(!is_pending_restore_maximized());
    assert!(!should_skip_window_event_update(
        false,
        is_pending_restore_maximized(),
        false
    ));
}

#[test]
fn placement_guard_preserves_maximized_during_initial_setup_and_pending_restore() {
    let _lock = APPLY_GUARD_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut tracker = PlacementTracker::default();
    let seeded = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 100,
        y: 60,
        width: 1360,
        height: 860,
        maximized: true,
        scale_factor: 1.25,
    };
    tracker.seed(seeded.clone());

    {
        let _guard = ApplyingPlacementGuard::enter();
        assert!(APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));
        assert!(should_skip_window_event_update(true, true, false));
        assert!(should_skip_window_event_update(true, false, false));
        assert!(!should_skip_window_event_update(true, true, true));
    }
    assert!(!APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));

    // While reveal has not maximized the window yet, non-maximized move/resize events are skipped.
    assert!(should_skip_window_event_update(false, true, false));
    if !should_skip_window_event_update(false, true, false) {
        let _ = tracker.update(test_bounds(100, 60, 1280, 820, 1.25), false, false);
    }
    assert_eq!(tracker.current, Some(seeded.clone()));

    // Once reveal completes and pending_restore_maximized is cleared, normal updates record.
    assert!(!should_skip_window_event_update(false, false, false));
    let updated = tracker
        .update(test_bounds(180, 110, 1400, 900, 1.25), false, false)
        .expect("normal update after reveal");
    assert!(!updated.maximized);
    assert_eq!(
        (updated.x, updated.y, updated.width, updated.height),
        (180, 110, 1400, 900)
    );
}

#[test]
fn reveal_plan_covers_all_maximized_and_focus_pairs() {
    assert_eq!(
        plan_window_reveal(false, false),
        RevealPlan {
            maximize: false,
            show: true,
            uncloak: true,
            focus: false,
        }
    );
    assert_eq!(
        plan_window_reveal(false, true),
        RevealPlan {
            maximize: false,
            show: true,
            uncloak: true,
            focus: true,
        }
    );
    assert_eq!(
        plan_window_reveal(true, false),
        RevealPlan {
            maximize: true,
            show: true,
            uncloak: true,
            focus: false,
        }
    );
    assert_eq!(
        plan_window_reveal(true, true),
        RevealPlan {
            maximize: true,
            show: true,
            uncloak: true,
            focus: true,
        }
    );
}

#[test]
fn flush_gate_completes_on_matching_token_and_bounds_timeout() {
    let gate = Arc::new(PreReleaseFlushGate::new());
    let tok1 = gate.begin();
    assert!(
        !gate.complete(tok1 + 99),
        "stale or future token must be rejected"
    );

    let gate_bg = Arc::clone(&gate);
    let waiter = thread::spawn(move || gate_bg.wait_for(tok1, Duration::from_millis(250)));
    thread::sleep(Duration::from_millis(15));
    assert!(gate.complete(tok1));
    assert!(waiter.join().expect("join waiter"));

    let tok2 = gate.begin();
    assert!(tok2 > tok1);
    let start = Instant::now();
    let ok = gate.wait_for(tok2, Duration::from_millis(60));
    let elapsed = start.elapsed();
    assert!(!ok);
    assert!(elapsed >= Duration::from_millis(45));
    assert!(elapsed < Duration::from_millis(250));
}

#[test]
fn cross_dpi_reapply_predicate_handles_valid_epsilon_and_invalid_scales() {
    assert!(should_reapply_position_after_dpi_change(
        Some(1.0),
        Some(1.5)
    ));
    assert!(should_reapply_position_after_dpi_change(
        Some(2.0),
        Some(1.25)
    ));
    assert!(should_reapply_position_after_dpi_change(
        Some(1.0),
        Some(1.0 + 2e-6)
    ));

    assert!(!should_reapply_position_after_dpi_change(
        Some(1.0),
        Some(1.0)
    ));
    assert!(!should_reapply_position_after_dpi_change(
        Some(1.0),
        Some(1.0 + 5e-7)
    ));
    assert!(!should_reapply_position_after_dpi_change(None, Some(1.5)));
    assert!(!should_reapply_position_after_dpi_change(Some(1.0), None));
    assert!(!should_reapply_position_after_dpi_change(None, None));
    assert!(!should_reapply_position_after_dpi_change(
        Some(f64::NAN),
        Some(1.5)
    ));
    assert!(!should_reapply_position_after_dpi_change(
        Some(1.0),
        Some(f64::INFINITY)
    ));
    assert!(!should_reapply_position_after_dpi_change(
        Some(f64::NEG_INFINITY),
        Some(1.5)
    ));
    assert!(!should_reapply_position_after_dpi_change(
        Some(0.0),
        Some(1.5)
    ));
    assert!(!should_reapply_position_after_dpi_change(
        Some(1.0),
        Some(-1.25)
    ));
}

#[test]
fn apply_placement_sequence_guards_non_maximized_events_reapplies_on_dpi_change_and_releases_guard()
{
    let _lock = APPLY_GUARD_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let clamped = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 1960,
        y: 120,
        width: 1600,
        height: 960,
        maximized: false,
        scale_factor: 1.5,
    };

    let tracker = RefCell::new(PlacementTracker::default());
    tracker.borrow_mut().seed(clamped.clone());

    let scale = Cell::new(Some(1.0));
    let calls: RefCell<Vec<String>> = RefCell::new(Vec::new());
    let pos_count = Cell::new(0usize);

    apply_placement_sequence(
        &clamped,
        || scale.get(),
        |x, y| {
            assert!(APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));
            calls.borrow_mut().push(format!("pos:{x},{y}"));
            let idx = pos_count.get();
            pos_count.set(idx + 1);
            if idx == 0 {
                // Simulate cross-DPI monitor transition emitting synchronous Moved and ScaleFactorChanged
                // on a non-maximized window while ApplyingPlacementGuard is held.
                scale.set(Some(1.5));
                let applying = APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst);
                assert!(should_skip_window_event_update(applying, false, false));
                if !should_skip_window_event_update(applying, false, false) {
                    let _ = tracker.borrow_mut().update(
                        MonitorWorkArea {
                            x: 1960,
                            y: 120,
                            width: 1280,
                            height: 820,
                            scale_factor: 1.0,
                        },
                        false,
                        false,
                    );
                }
                if !should_skip_window_event_update(applying, false, false) {
                    let _ = tracker.borrow_mut().update(
                        MonitorWorkArea {
                            x: 1984,
                            y: 144,
                            width: 1920,
                            height: 1230,
                            scale_factor: 1.5,
                        },
                        false,
                        false,
                    );
                }
            }
        },
        |w, h| {
            assert!(APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));
            calls.borrow_mut().push(format!("size:{w}x{h}"));
            let applying = APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst);
            assert!(should_skip_window_event_update(applying, false, false));
            if !should_skip_window_event_update(applying, false, false) {
                let _ = tracker.borrow_mut().update(
                    MonitorWorkArea {
                        x: 1984,
                        y: 144,
                        width: w,
                        height: h,
                        scale_factor: 1.5,
                    },
                    false,
                    false,
                );
            }
        },
    );

    // Guard must be released after completion.
    assert!(!APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));
    assert_eq!(
        *calls.borrow(),
        vec![
            "pos:1960,120".to_string(),
            "size:1600x960".to_string(),
            "pos:1960,120".to_string(),
        ]
    );
    assert_eq!(tracker.borrow().current, Some(clamped));

    // Subsequent user move/resize after guard release records normally.
    assert!(!should_skip_window_event_update(
        APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst),
        false,
        false
    ));
    let updated = tracker
        .borrow_mut()
        .update(
            MonitorWorkArea {
                x: 2040,
                y: 160,
                width: 1680,
                height: 1000,
                scale_factor: 1.5,
            },
            false,
            false,
        )
        .expect("normal update after guard release");
    assert_eq!(
        (updated.x, updated.y, updated.width, updated.height),
        (2040, 160, 1680, 1000)
    );
}

#[test]
fn apply_placement_sequence_skips_reapply_when_scale_unchanged_or_invalid() {
    let _lock = APPLY_GUARD_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let clamped = WindowPlacement {
        version: WINDOW_STATE_VERSION,
        x: 120,
        y: 80,
        width: 1400,
        height: 900,
        maximized: false,
        scale_factor: 1.0,
    };

    for scale_value in [Some(1.0), None, Some(f64::NAN), Some(0.0)] {
        let calls: RefCell<Vec<String>> = RefCell::new(Vec::new());
        apply_placement_sequence(
            &clamped,
            || scale_value,
            |x, y| calls.borrow_mut().push(format!("pos:{x},{y}")),
            |w, h| calls.borrow_mut().push(format!("size:{w}x{h}")),
        );
        assert!(!APPLYING_SAVED_PLACEMENT.load(Ordering::SeqCst));
        assert_eq!(
            *calls.borrow(),
            vec!["pos:120,80".to_string(), "size:1400x900".to_string()]
        );
    }
}

#[test]
fn dispatch_placement_to_ui_thread_skips_late_task_after_timeout() {
    let apply_count = Arc::new(AtomicU64::new(0));
    let ui_apply_count = Arc::clone(&apply_count);
    let (gate_tx, gate_rx) = mpsc::sync_channel::<()>(1);
    let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
    let worker_handle = RefCell::new(None);

    let applied = dispatch_placement_to_ui_thread(
        7,
        Duration::from_millis(25),
        |task| {
            let handle = thread::spawn(move || {
                // Hold the queued UI closure until after the caller has timed out.
                let _ = gate_rx.recv();
                task();
                let _ = done_tx.send(());
            });
            *worker_handle.borrow_mut() = Some(handle);
            true
        },
        || 7,
        move || {
            ui_apply_count.fetch_add(1, Ordering::SeqCst);
            true
        },
    );

    assert!(!applied, "caller must time out and fall back to center");
    // Now let the late UI closure run and verify it does NOT touch window geometry.
    let _ = gate_tx.send(());
    done_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("late UI closure should complete");
    if let Some(handle) = worker_handle.into_inner() {
        handle.join().expect("ui thread");
    }
    assert_eq!(
        apply_count.load(Ordering::SeqCst),
        0,
        "late UI closure after timeout must not modify window geometry"
    );
}

#[test]
fn dispatch_placement_to_ui_thread_rejects_stale_window_generation() {
    let current_gen = Arc::new(AtomicU64::new(11));
    let ui_gen = Arc::clone(&current_gen);
    let apply_count = Arc::new(AtomicU64::new(0));
    let ui_apply_count = Arc::clone(&apply_count);

    let applied = dispatch_placement_to_ui_thread(
        10,
        Duration::from_millis(200),
        |task| {
            thread::spawn(task);
            true
        },
        move || ui_gen.load(Ordering::SeqCst),
        move || {
            ui_apply_count.fetch_add(1, Ordering::SeqCst);
            true
        },
    );

    assert!(
        !applied,
        "stale window generation must fail placement apply"
    );
    assert_eq!(
        apply_count.load(Ordering::SeqCst),
        0,
        "stale window generation must not modify replacement window geometry"
    );
}

#[test]
fn dispatch_placement_to_ui_thread_applies_timely_matching_generation_and_handles_failures() {
    let apply_count = Arc::new(AtomicU64::new(0));
    let ui_apply_count = Arc::clone(&apply_count);

    let applied = dispatch_placement_to_ui_thread(
        42,
        Duration::from_millis(200),
        |task| {
            thread::spawn(task);
            true
        },
        || 42,
        move || {
            ui_apply_count.fetch_add(1, Ordering::SeqCst);
            true
        },
    );
    assert!(applied);
    assert_eq!(apply_count.load(Ordering::SeqCst), 1);

    // Failed scheduling must return false without running apply.
    let fail_count = Arc::new(AtomicU64::new(0));
    let ui_fail_count = Arc::clone(&fail_count);
    let scheduled_ok = dispatch_placement_to_ui_thread(
        42,
        Duration::from_millis(200),
        |_task| false,
        || 42,
        move || {
            ui_fail_count.fetch_add(1, Ordering::SeqCst);
            true
        },
    );
    assert!(!scheduled_ok);
    assert_eq!(fail_count.load(Ordering::SeqCst), 0);
}

#[test]
fn dispatch_placement_to_ui_thread_waits_when_ui_already_claimed_at_timeout_boundary() {
    let (claimed_tx, claimed_rx) = mpsc::sync_channel::<()>(1);
    let apply_count = Arc::new(AtomicU64::new(0));
    let ui_apply_count = Arc::clone(&apply_count);

    let applied = dispatch_placement_to_ui_thread(
        99,
        Duration::from_millis(20),
        |task| {
            thread::spawn(task);
            // Wait until the UI closure has entered apply_on_ui (i.e. claimed state).
            let _ = claimed_rx.recv_timeout(Duration::from_secs(1));
            true
        },
        || 99,
        move || {
            let _ = claimed_tx.send(());
            // Hold execution past the caller's 20ms timeout after claiming.
            thread::sleep(Duration::from_millis(50));
            ui_apply_count.fetch_add(1, Ordering::SeqCst);
            true
        },
    );

    assert!(
        applied,
        "when UI thread already claimed execution before timeout, caller must observe its true outcome"
    );
    assert_eq!(apply_count.load(Ordering::SeqCst), 1);
}
