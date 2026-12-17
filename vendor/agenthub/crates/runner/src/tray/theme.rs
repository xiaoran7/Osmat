fn pending_window_hash_slot() -> &'static std::sync::Mutex<Option<String>> {
    static SLOT: std::sync::OnceLock<std::sync::Mutex<Option<String>>> = std::sync::OnceLock::new();
    SLOT.get_or_init(|| std::sync::Mutex::new(None))
}

pub fn set_pending_window_hash(hash: Option<String>) {
    if let Ok(mut guard) = pending_window_hash_slot().lock() {
        *guard = hash;
    }
}

pub fn take_pending_window_hash() -> Option<String> {
    pending_window_hash_slot()
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
}

/// Returns whether the console/tray should render in dark mode.
/// Checks `~/.agenthub/window_shell/theme.txt` first (written by the web console),
/// and falls back to light mode (`#f4f5f8`) which matches the console default.
pub fn is_dark_theme() -> bool {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from);
    if let Some(dir) = home {
        let theme_file = dir.join(".agenthub").join(SHELL_DIR).join("theme.txt");
        if let Ok(text) = std::fs::read_to_string(theme_file) {
            let trimmed = text.trim();
            if trimmed == "dark" {
                return true;
            }
            if trimmed == "light" {
                return false;
            }
        }
    }
    false
}

pub(crate) const SHELL_DIR: &str = "window_shell";

/// Writes the theme the reader picked for the window's caption and notifies any
/// open native UI window immediately so its titlebar and background switch live.
pub fn remember_window_theme(dark: bool) -> Option<()> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)?;
    let dir = home.join(".agenthub").join(SHELL_DIR);
    std::fs::create_dir_all(&dir).ok()?;
    std::fs::write(dir.join("theme.txt"), if dark { "dark" } else { "light" }).ok()?;
    #[cfg(all(target_os = "windows", feature = "desktop-ui"))]
    super::windows::notify_ui_window_theme(dark);
    Some(())
}
