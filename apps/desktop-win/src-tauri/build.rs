// Author: Tanner
// Osmat v2.6.2 — Tauri v2 build script (embeds Win32 icon + ACL into OUT_DIR, preserves gen/ for incremental Cargo builds)

fn main() {
    tauri_build::build();
}
