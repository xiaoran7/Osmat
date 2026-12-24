// Author: Tanner
// Osmat — Fail-Closed Drag Waypoint Guard & Compensating Release Stepper

pub(crate) const DRAG_STEPS: usize = 8;

pub(crate) fn drag_waypoints(x: i32, y: i32, to_x: i32, to_y: i32) -> [(i32, i32); DRAG_STEPS] {
    let steps = DRAG_STEPS as i64;
    let dx = i64::from(to_x) - i64::from(x);
    let dy = i64::from(to_y) - i64::from(y);
    std::array::from_fn(|idx| {
        let step = (idx + 1) as i64;
        let nx = (i64::from(x) + (dx * step) / steps) as i32;
        let ny = (i64::from(y) + (dy * step) / steps) as i32;
        (nx, ny)
    })
}

pub(crate) fn run_guarded_drag<FVerify, FMove, FDown, FUp, FSleep>(
    x: i32,
    y: i32,
    to_x: i32,
    to_y: i32,
    mut verify_point: FVerify,
    mut set_cursor: FMove,
    mut press_left: FDown,
    mut release_left: FUp,
    mut sleep_step: FSleep,
) -> Result<(), String>
where
    FVerify: FnMut(i32, i32) -> Result<(), String>,
    FMove: FnMut(i32, i32) -> bool,
    FDown: FnMut() -> bool,
    FUp: FnMut() -> bool,
    FSleep: FnMut(),
{
    let waypoints = drag_waypoints(x, y, to_x, to_y);

    // Pre-flight check start, intermediate, and end waypoints before pressing LEFTDOWN.
    verify_point(x, y)?;
    let mut prev = (x, y);
    for &(wx, wy) in &waypoints {
        if (wx, wy) != prev {
            verify_point(wx, wy)?;
            prev = (wx, wy);
        }
    }

    if !set_cursor(x, y) {
        return Err("SetCursorPos(start) failed.".to_string());
    }
    if !press_left() {
        return Err("SendInput(LEFTDOWN) failed.".to_string());
    }

    for (idx, &(nx, ny)) in waypoints.iter().enumerate() {
        let step = idx + 1;
        let step_err = match verify_point(nx, ny) {
            Err(err) => Some(err),
            Ok(()) => {
                if !set_cursor(nx, ny) {
                    Some(format!(
                        "SetCursorPos(step {step}/{DRAG_STEPS}) failed at ({nx},{ny})."
                    ))
                } else {
                    None
                }
            }
        };
        if let Some(err) = step_err {
            if !release_left() {
                return Err(format!(
                    "{err} (compensating SendInput(LEFTUP) failed; left mouse button may remain held)"
                ));
            }
            return Err(err);
        }
        sleep_step();
    }

    if !release_left() {
        return Err(
            "SendInput(LEFTUP) failed (UIPI or lock screen; left mouse button may remain held)."
                .to_string(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drag_waypoints_interpolates_positive_negative_zero_and_large_coords() {
        assert_eq!(
            drag_waypoints(10, 20, 90, 100),
            [
                (20, 30),
                (30, 40),
                (40, 50),
                (50, 60),
                (60, 70),
                (70, 80),
                (80, 90),
                (90, 100),
            ]
        );
        assert_eq!(
            drag_waypoints(100, 20, 20, -60),
            [
                (90, 10),
                (80, 0),
                (70, -10),
                (60, -20),
                (50, -30),
                (40, -40),
                (30, -50),
                (20, -60),
            ]
        );
        assert_eq!(drag_waypoints(42, 42, 42, 42), [(42, 42); DRAG_STEPS]);
        let extreme = drag_waypoints(i32::MIN / 2, 0, i32::MAX / 2, 0);
        assert_eq!(extreme[DRAG_STEPS - 1], (i32::MAX / 2, 0));
    }

    #[test]
    fn happy_path_and_zero_length_drag_validate_every_step_and_release() {
        let mut verified = Vec::new();
        let mut moved = Vec::new();
        let mut down_count = 0;
        let mut up_count = 0;
        let mut sleeps = 0;

        run_guarded_drag(
            10,
            20,
            90,
            100,
            |px, py| {
                verified.push((px, py));
                Ok(())
            },
            |px, py| {
                moved.push((px, py));
                true
            },
            || {
                down_count += 1;
                true
            },
            || {
                up_count += 1;
                true
            },
            || sleeps += 1,
        )
        .expect("unoccluded drag should succeed");

        assert_eq!(verified.len(), 1 + DRAG_STEPS + DRAG_STEPS);
        assert_eq!(moved.len(), 1 + DRAG_STEPS);
        assert_eq!(moved[0], (10, 20));
        assert_eq!(moved[DRAG_STEPS], (90, 100));
        assert_eq!(down_count, 1);
        assert_eq!(up_count, 1);
        assert_eq!(sleeps, DRAG_STEPS);

        // Zero-length drag still validates all 8 loop steps and checks LEFTUP.
        let mut zero_verified = 0;
        let mut zero_up = 0;
        run_guarded_drag(
            50,
            60,
            50,
            60,
            |_, _| {
                zero_verified += 1;
                Ok(())
            },
            |_, _| true,
            || true,
            || {
                zero_up += 1;
                true
            },
            || {},
        )
        .expect("zero-length drag should succeed");
        assert_eq!(zero_verified, 1 + DRAG_STEPS);
        assert_eq!(zero_up, 1);
    }

    #[test]
    fn preflight_occlusion_rejects_without_pressing_or_releasing_mouse() {
        let mut moved = 0;
        let mut down = 0;
        let mut up = 0;

        let err = run_guarded_drag(
            0,
            0,
            80,
            80,
            |px, _| {
                if px == 40 {
                    Err("WINDOW_OCCLUDED: intermediate waypoint blocked".to_string())
                } else {
                    Ok(())
                }
            },
            |_, _| {
                moved += 1;
                true
            },
            || {
                down += 1;
                true
            },
            || {
                up += 1;
                true
            },
            || {},
        )
        .expect_err("statically occluded intermediate waypoint must fail pre-flight");

        assert!(err.contains("WINDOW_OCCLUDED"));
        assert_eq!(moved, 0);
        assert_eq!(down, 0);
        assert_eq!(up, 0);
    }

    #[test]
    fn start_cursor_or_leftdown_failure_does_not_send_leftup() {
        let mut up = 0;
        let err = run_guarded_drag(
            0,
            0,
            80,
            80,
            |_, _| Ok(()),
            |_, _| false,
            || true,
            || {
                up += 1;
                true
            },
            || {},
        )
        .expect_err("SetCursorPos(start) failure must abort");
        assert!(err.contains("SetCursorPos(start)"));
        assert_eq!(up, 0);

        let err = run_guarded_drag(
            0,
            0,
            80,
            80,
            |_, _| Ok(()),
            |_, _| true,
            || false,
            || {
                up += 1;
                true
            },
            || {},
        )
        .expect_err("SendInput(LEFTDOWN) failure must abort");
        assert!(err.contains("SendInput(LEFTDOWN)"));
        assert_eq!(up, 0);
    }

    #[test]
    fn mid_drag_safety_failure_aborts_and_sends_compensating_leftup() {
        let mut verify_calls = 0usize;
        let mut moved = Vec::new();
        let mut up_count = 0;
        let mut sleeps = 0;

        // Pre-flight makes 9 verify calls (start + 8 distinct waypoints); fail on loop step 3 (call 12).
        let err = run_guarded_drag(
            0,
            0,
            80,
            80,
            |_, _| {
                verify_calls += 1;
                if verify_calls == 12 {
                    Err("DESKTOP_LOCKED: session locked mid-drag".to_string())
                } else {
                    Ok(())
                }
            },
            |px, py| {
                moved.push((px, py));
                true
            },
            || true,
            || {
                up_count += 1;
                true
            },
            || sleeps += 1,
        )
        .expect_err("mid-drag lock must abort");

        assert!(err.contains("DESKTOP_LOCKED"));
        assert!(!err.contains("compensating"));
        assert_eq!(moved, vec![(0, 0), (10, 10), (20, 20)]);
        assert_eq!(sleeps, 2);
        assert_eq!(up_count, 1);

        // If compensating LEFTUP also fails, error string reports the release failure.
        let mut calls = 0usize;
        let err = run_guarded_drag(
            0,
            0,
            80,
            80,
            |_, _| {
                calls += 1;
                if calls == 10 {
                    Err("WINDOW_OCCLUDED: vault popped up".to_string())
                } else {
                    Ok(())
                }
            },
            |_, _| true,
            || true,
            || false,
            || {},
        )
        .expect_err("mid-drag occlusion with blocked release must report both");

        assert!(err.contains("WINDOW_OCCLUDED"));
        assert!(err.contains("compensating SendInput(LEFTUP) failed"));
    }

    #[test]
    fn mid_drag_cursor_failure_aborts_and_sends_compensating_leftup() {
        let mut up_count = 0;
        let mut sleeps = 0;

        let err = run_guarded_drag(
            0,
            0,
            80,
            80,
            |_, _| Ok(()),
            |px, _| px != 50,
            || true,
            || {
                up_count += 1;
                true
            },
            || sleeps += 1,
        )
        .expect_err("mid-drag SetCursorPos failure must abort");

        assert!(err.contains("SetCursorPos(step 5/8)"));
        assert_eq!(sleeps, 4);
        assert_eq!(up_count, 1);

        let err_stuck = run_guarded_drag(
            0,
            0,
            80,
            80,
            |_, _| Ok(()),
            |px, _| px != 20,
            || true,
            || false,
            || {},
        )
        .expect_err("mid-drag SetCursorPos + LEFTUP failure must report both");

        assert!(err_stuck.contains("SetCursorPos(step 2/8)"));
        assert!(err_stuck.contains("compensating SendInput(LEFTUP) failed"));
    }

    #[test]
    fn final_leftup_failure_fails_closed() {
        let err = run_guarded_drag(
            10,
            10,
            10,
            10,
            |_, _| Ok(()),
            |_, _| true,
            || true,
            || false,
            || {},
        )
        .expect_err("final SendInput(LEFTUP) failure must fail closed");

        assert!(err.contains("SendInput(LEFTUP) failed"));
    }
}
