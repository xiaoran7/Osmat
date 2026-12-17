use super::*;

#[test]
fn idle_tracker_counts_inactive_ticks_and_resets_on_activity() {
    use super::webview_idle::{IdleAction, IdleTracker};

    let mut tracker = IdleTracker::new(3);
    assert_eq!(tracker.step(false), IdleAction::KeepAlive);
    assert_eq!(tracker.inactive_ticks(), 1);
    assert_eq!(tracker.step(false), IdleAction::KeepAlive);
    assert_eq!(tracker.inactive_ticks(), 2);

    // Becoming visible/foreground resets immediately
    assert_eq!(tracker.step(true), IdleAction::KeepAlive);
    assert_eq!(tracker.inactive_ticks(), 0);

    // Three consecutive inactive ticks trigger Release
    assert_eq!(tracker.step(false), IdleAction::KeepAlive);
    assert_eq!(tracker.step(false), IdleAction::KeepAlive);
    assert_eq!(tracker.step(false), IdleAction::Release);

    // Zero limit disables auto-release
    let mut disabled = IdleTracker::new(0);
    for _ in 0..10 {
        assert_eq!(disabled.step(false), IdleAction::KeepAlive);
    }
    assert_eq!(disabled.inactive_ticks(), 0);
}

#[test]
fn display_host_strips_bootstrap_path_query_and_fragment() {
    assert_eq!(
        display_host_from_web_url("http://127.0.0.1:4200/auth/bootstrap?token=demo"),
        "127.0.0.1:4200"
    );
    assert_eq!(
        display_host_from_web_url("http://127.0.0.1:4200/auth/bootstrap?token=demo#usage"),
        "127.0.0.1:4200"
    );
    assert_eq!(
        display_host_from_web_url("http://localhost:14200/"),
        "localhost:14200"
    );
}

#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
#[test]
fn hash_navigation_script_normalizes_hash_and_dispatches_change() {
    let script = super::desktop_window::build_hash_navigation_script("settings/gateway");
    assert!(script.contains("\"#settings/gateway\""));
    assert!(script.contains("HashChangeEvent"));

    let script2 = super::desktop_window::build_hash_navigation_script("#usage");
    assert!(script2.contains("\"#usage\""));
}

#[cfg(all(target_os = "windows", feature = "desktop-ui"))]
#[test]
fn window_size_persistence_ignores_below_minimum_and_stores_valid_rect() {
    let dir = tempfile::tempdir().expect("temp dir");
    super::desktop_window::save_window_size(dir.path(), 120, 80);
    assert!(!dir.path().join("app_window.txt").exists());

    super::desktop_window::save_window_size(dir.path(), 900, 650);
    let saved = std::fs::read_to_string(dir.path().join("app_window.txt")).expect("saved");
    assert_eq!(saved.trim(), "900,650");
}
