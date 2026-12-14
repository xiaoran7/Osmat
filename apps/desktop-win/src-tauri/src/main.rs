// Author: Tanner
// Osmat v0.5.0 (M2) — Lightweight Tauri v2 + WebView2 Host Entrypoint

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    osmat_desktop_lib::run_desktop_host();
}
