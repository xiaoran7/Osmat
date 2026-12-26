// Author: Tanner
// Osmat Native Runner Core — Runner Binary Discovery Across Bundled, Dev-Staged & PATH Locations

use std::env;
use std::path::{Path, PathBuf};

const HOST_WINDOWS_TRIPLE_SUFFIX: &str = if cfg!(target_arch = "aarch64") {
    "aarch64-pc-windows-msvc.exe"
} else {
    "x86_64-pc-windows-msvc.exe"
};

fn join_parts(base: &Path, parts: &[&str]) -> PathBuf {
    parts
        .iter()
        .fold(base.to_path_buf(), |acc, part| acc.join(part))
}

fn find_dev_staged_runner_for_triple(start: &Path, triple_suffix: &str) -> Option<PathBuf> {
    let mut cur = Some(start);
    for _ in 0..8 {
        let dir = cur?;
        let mut candidates = vec![
            join_parts(
                dir,
                &[
                    "apps",
                    "desktop-win",
                    "src-tauri",
                    "resources",
                    "runner",
                    "osmat-runner.exe",
                ],
            ),
            join_parts(
                dir,
                &["src-tauri", "resources", "runner", "osmat-runner.exe"],
            ),
        ];
        for prefix in ["osmat-runner", "agenthub-runner"] {
            let bin = format!("{prefix}-{triple_suffix}");
            candidates.push(join_parts(
                dir,
                &["apps", "desktop-win", "src-tauri", "binaries", &bin],
            ));
            candidates.push(join_parts(dir, &["src-tauri", "binaries", &bin]));
        }
        for candidate in candidates {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        cur = dir.parent();
    }
    None
}

fn find_dev_staged_runner(start: &Path) -> Option<PathBuf> {
    find_dev_staged_runner_for_triple(start, HOST_WINDOWS_TRIPLE_SUFFIX)
}

pub(crate) fn discover_osmat_runner_binary_in_for_triple(
    exe_dir: Option<&Path>,
    osmat_runner_dir: &Path,
    legacy_dir: &Path,
    triple_suffix: &str,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = exe_dir {
        candidates.push(join_parts(dir, &["runner", "osmat-runner.exe"]));
        candidates.push(join_parts(
            dir,
            &["resources", "runner", "osmat-runner.exe"],
        ));
        candidates.push(dir.join("osmat-runner.exe"));
        candidates.push(join_parts(dir, &["binaries", "osmat-runner.exe"]));
        let osmat_bin = format!("osmat-runner-{triple_suffix}");
        candidates.push(join_parts(dir, &["binaries", &osmat_bin]));
        candidates.push(dir.join(&osmat_bin));
    }
    candidates.push(osmat_runner_dir.join("osmat-runner.exe"));
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("agenthub-runner.exe"));
        candidates.push(join_parts(dir, &["binaries", "agenthub-runner.exe"]));
        let legacy_bin = format!("agenthub-runner-{triple_suffix}");
        candidates.push(join_parts(dir, &["binaries", &legacy_bin]));
        candidates.push(dir.join(&legacy_bin));
    }
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }
    if let Some(dir) = exe_dir {
        if let Some(dev_bin) = find_dev_staged_runner_for_triple(dir, triple_suffix) {
            return Some(dev_bin);
        }
    }
    for candidate in [
        osmat_runner_dir.join("agenthub-runner.exe"),
        legacy_dir.join("agenthub-runner.exe"),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn discover_osmat_runner_binary_in(
    exe_dir: Option<&Path>,
    osmat_runner_dir: &Path,
    legacy_dir: &Path,
) -> Option<PathBuf> {
    discover_osmat_runner_binary_in_for_triple(
        exe_dir,
        osmat_runner_dir,
        legacy_dir,
        HOST_WINDOWS_TRIPLE_SUFFIX,
    )
}

pub fn discover_osmat_runner_binary_full(
    exe_dir: Option<&Path>,
    osmat_runner_dir: &Path,
    legacy_dir: &Path,
) -> Option<PathBuf> {
    for env_key in ["OSMAT_RUNNER_BIN", "OSMAT_AGENTHUB_RUNNER_BIN"] {
        if let Some(raw) = env::var_os(env_key).filter(|v| !v.is_empty()) {
            let p = PathBuf::from(raw);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(found) = discover_osmat_runner_binary_in(exe_dir, osmat_runner_dir, legacy_dir) {
        return Some(found);
    }
    if let Ok(cwd) = env::current_dir() {
        if let Some(dev_bin) = find_dev_staged_runner(&cwd) {
            return Some(dev_bin);
        }
    }
    if let Some(path_var) = env::var_os("PATH") {
        for name in ["osmat-runner.exe", "agenthub-runner.exe"] {
            for dir in env::split_paths(&path_var) {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}
