#[cfg(windows)]
use std::path::PathBuf;
use std::path::{Component, Path};

pub(crate) const SENSITIVE_DOT_DIRS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".azure",
    ".agenthub",
    ".docker",
];

pub(crate) fn normalize_fs_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\"))
        .unwrap_or(&raw);
    trimmed.replace('\\', "/")
}

pub(crate) fn is_sensitive_dir_entry_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    SENSITIVE_DOT_DIRS.contains(&lower.as_str())
}

#[cfg(any(windows, test))]
pub(crate) fn matches_forbidden_normalized_prefixes(norm: &str, prefixes: &[String]) -> bool {
    for prefix in prefixes {
        let clean = prefix.trim().trim_end_matches('/').to_ascii_lowercase();
        if clean.is_empty() {
            continue;
        }
        if norm == clean || norm.starts_with(&format!("{clean}/")) {
            return true;
        }
    }
    false
}

/// Returns `true` when `canonical` points directly to a filesystem root
/// (such as `/` on Unix or `C:/` / `D:/` on Windows).
pub(crate) fn is_filesystem_root(canonical: &Path) -> bool {
    if canonical.as_os_str().is_empty() || (canonical.has_root() && canonical.parent().is_none()) {
        return true;
    }
    let norm = normalize_fs_display_path(canonical)
        .trim_end_matches('/')
        .to_ascii_lowercase();
    norm.is_empty()
        || norm == "/"
        || (norm.len() == 2
            && norm.as_bytes()[0].is_ascii_alphabetic()
            && norm.as_bytes()[1] == b':')
}

/// Returns `true` when `canonical` points to an OS system directory or a
/// credential/key/state dot-directory (`.ssh`, `.gnupg`, `.aws`, `.kube`,
/// `.azure`, `.config/gcloud`, `.agenthub`, `.docker`, etc.) or any
/// subdirectory beneath them.
///
/// Unlike [`is_forbidden_workspace_dir`], filesystem roots (`C:/`, `D:/`, `/`)
/// are NOT blocked here so the remote folder browser can list top-level
/// directories on a drive while `mkdir` and `select` remain forbidden on roots.
pub(crate) fn is_forbidden_browse_dir(canonical: &Path) -> bool {
    WorkspaceGuard::default().forbids_browsing(canonical)
}

#[cfg(windows)]
fn windows_system_roots() -> Vec<String> {
    let mut dynamic_roots = Vec::new();
    for env_key in [
        "SystemRoot",
        "windir",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ] {
        if let Some(raw_val) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
            let pb = PathBuf::from(&raw_val);
            let resolved = dunce::canonicalize(&pb).unwrap_or(pb);
            dynamic_roots.push(normalize_fs_display_path(&resolved));
        }
    }
    dynamic_roots
}

/// Scope resolved system roots to one catalog pass. Never cache workspace permissions.
#[derive(Default)]
pub(crate) struct WorkspaceGuard {
    #[cfg(windows)]
    dynamic_roots: std::cell::OnceCell<Vec<String>>,
}

impl WorkspaceGuard {
    pub(crate) fn forbids(&self, canonical: &Path) -> bool {
        is_filesystem_root(canonical) || self.forbids_browsing(canonical)
    }

    fn forbids_browsing(&self, canonical: &Path) -> bool {
        if canonical.as_os_str().is_empty() {
            return true;
        }
        let norm = normalize_fs_display_path(canonical)
            .trim_end_matches('/')
            .to_ascii_lowercase();
        if norm.is_empty() {
            return false;
        }

        #[cfg(windows)]
        {
            if let Some(after_drive) = norm
                .get(..2)
                .filter(|p| p.as_bytes()[0].is_ascii_alphabetic() && p.as_bytes()[1] == b':')
                .and_then(|_| norm.get(2..))
                && norm.starts_with("c:")
            {
                let forbidden_win = [
                    "/windows",
                    "/program files",
                    "/program files (x86)",
                    "/programdata",
                ];
                if forbidden_win
                    .iter()
                    .any(|f| after_drive == *f || after_drive.starts_with(&format!("{f}/")))
                {
                    return true;
                }
            }
            if matches_forbidden_normalized_prefixes(
                &norm,
                self.dynamic_roots.get_or_init(windows_system_roots),
            ) {
                return true;
            }
        }

        #[cfg(not(windows))]
        {
            let forbidden_unix = [
                "/etc",
                "/private/etc",
                "/system",
                "/usr",
                "/bin",
                "/sbin",
                "/lib",
                "/lib64",
                "/proc",
                "/sys",
                "/dev",
                "/var/run",
                "/run",
                "/boot",
            ];
            if forbidden_unix
                .iter()
                .any(|f| norm == *f || norm.starts_with(&format!("{f}/")))
            {
                return true;
            }
        }

        for comp in canonical.components() {
            if let Component::Normal(seg) = comp {
                let lower = seg.to_string_lossy().to_ascii_lowercase();
                if SENSITIVE_DOT_DIRS.contains(&lower.as_str()) {
                    return true;
                }
            }
        }
        for seg in norm.split('/') {
            if SENSITIVE_DOT_DIRS.contains(&seg) {
                return true;
            }
        }
        norm.ends_with("/.config/gcloud") || norm.contains("/.config/gcloud/")
    }
}

/// Returns `true` when `canonical` points to a filesystem root, OS system directory,
/// or credential/key/state dot-directory (`.ssh`, `.gnupg`, `.aws`, `.kube`,
/// `.azure`, `.config/gcloud`, `.agenthub`, `.docker`, etc.) or any subdirectory
/// beneath them.
pub(crate) fn is_forbidden_workspace_dir(canonical: &Path) -> bool {
    WorkspaceGuard::default().forbids(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn batch_rechecks_each_path_against_the_same_system_roots() {
        let guard = WorkspaceGuard {
            dynamic_roots: vec!["D:/System".to_string()].into(),
        };
        for (path, forbidden) in [
            ("D:/Systematic", false),
            (r"d:\SYSTEM\child", true),
            ("D:/work/.ssh", true),
            ("D:/work", false),
            ("D:/", true),
        ] {
            assert_eq!(guard.forbids(Path::new(path)), forbidden, "{path}");
        }
    }

    #[test]
    fn blocks_sensitive_dot_dirs_gcloud_and_dynamic_windows_roots() {
        for p in [
            "/home/alice/.ssh",
            "/home/alice/.ssh/keys",
            "/home/alice/.gnupg",
            "/home/alice/.aws/cli",
            "/home/alice/.kube",
            "/home/alice/.azure",
            "/home/alice/.config/gcloud",
            "/home/alice/.config/gcloud/configurations",
            "/home/alice/.agenthub",
            "/home/alice/.agenthub/plugins",
            "/home/alice/.docker",
        ] {
            assert!(
                is_forbidden_workspace_dir(Path::new(p)),
                "expected forbidden workspace: {p}"
            );
        }

        assert!(matches_forbidden_normalized_prefixes(
            "d:/windows/system32",
            &["D:/Windows".to_string(), "D:/Program Files".to_string()]
        ));
        assert!(!matches_forbidden_normalized_prefixes(
            "d:/workspaces/windows-app",
            &["D:/Windows".to_string()]
        ));

        for root in ["/", "C:/", "D:/", "D:"] {
            let p = Path::new(root);
            assert!(is_filesystem_root(p), "expected root: {root}");
            assert!(is_forbidden_workspace_dir(p), "root not selectable: {root}");
            assert!(
                !is_forbidden_browse_dir(p),
                "root must remain browsable: {root}"
            );
        }
    }
}
