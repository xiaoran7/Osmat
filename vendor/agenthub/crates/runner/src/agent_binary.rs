//! Agent CLI discovery and selection.
//!
//! An agent CLI is picked in three steps: collect every candidate the machine
//! offers, probe each one for a usable version, then select. Selection is
//! *newest-first* rather than *first-found* because transcript formats only
//! gain fields: a newer binary can read an older transcript, but an older
//! binary reports a session it cannot parse as missing. Picking the newest
//! therefore maximises the chance a resume succeeds, and a recorded
//! session-to-binary affinity covers the case where newest still cannot read it.
//!
//! Discovery is deliberately not provider-specific. Codex, Grok and Antigravity
//! install side-by-side with a user's own copy, and ZCode ships as a node
//! script, so every one of them can end up with two versions on the same
//! machine.

use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

/// A parsed provider CLI version. Only the components that order releases are
/// kept; pre-release and build metadata are ignored because they carry no
/// ordering meaning for "can this binary read that transcript".
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct AgentCliVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl AgentCliVersion {
    pub fn new(major: u32, minor: u32, patch: u32) -> Self {
        Self {
            major,
            minor,
            patch,
        }
    }

    /// Extracts a `2.1.281`-shaped version from arbitrary CLI text.
    ///
    /// Providers print different shapes (`claude 2.1.281 (Claude Code)`,
    /// `codex-cli 0.52.0`, `1.2`). The first dotted triple wins, which matches
    /// every current provider because the leading token is the version itself.
    pub fn parse(text: &str) -> Option<Self> {
        for token in text.split(|ch: char| ch.is_whitespace() || ch == '(' || ch == ')') {
            let token = token.trim_start_matches('v');
            if token.is_empty() {
                continue;
            }
            // Skip a bare number that is only a year or a pid-shaped token.
            let mut parts = token.split('.');
            let (Some(major), Some(minor)) = (
                parts.next().and_then(|part| part.parse::<u32>().ok()),
                parts.next().and_then(|part| part.parse::<u32>().ok()),
            ) else {
                continue;
            };
            let patch = parts
                .next()
                .and_then(|part| part.parse::<u32>().ok())
                .unwrap_or(0);
            return Some(Self::new(major, minor, patch));
        }
        None
    }
}

impl std::fmt::Display for AgentCliVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Where a candidate binary came from. Kept separate from ordering so the
/// fallback log can explain why a particular executable was tried.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateOrigin {
    /// The user's explicit override. Never probed past the first candidate and
    /// never replaced, so a pinned binary keeps behaving exactly as pinned.
    EnvironmentOverride,
    /// A provider-managed install directory that the owning app updates.
    ManagedInstall,
    /// A version-manager shim, e.g. `~/.local/bin/claude`.
    UserInstall,
    /// Resolved through `PATH`.
    PathLookup,
}

impl CandidateOrigin {
    /// Prefers managed installs over user installs when versions tie: the
    /// managed copy is the one the provider's own launcher runs, so it is the
    /// binary most likely to match the transcripts on disk.
    fn rank(self) -> u8 {
        match self {
            Self::EnvironmentOverride => 0,
            Self::ManagedInstall => 1,
            Self::UserInstall => 2,
            Self::PathLookup => 3,
        }
    }
}

/// One discovered executable plus the version it reported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BinaryCandidate {
    pub path: PathBuf,
    pub version: Option<AgentCliVersion>,
    pub origin: CandidateOrigin,
}

impl BinaryCandidate {
    fn new(
        path: impl Into<PathBuf>,
        version: Option<AgentCliVersion>,
        origin: CandidateOrigin,
    ) -> Self {
        Self {
            path: path.into(),
            version,
            origin,
        }
    }

    /// Selection key: known versions sort above unknown ones, and among known
    /// versions the newest wins. Origin only breaks exact ties.
    fn rank(&self) -> (u8, Option<AgentCliVersion>, u8) {
        (
            self.version.is_some() as u8,
            self.version,
            self.origin.rank(),
        )
    }
}

/// Runs `<binary> --version` and parses the result.
///
/// A binary that will not start, hangs, or prints something unparseable is
/// reported as version-less rather than as an error: discovery must survive a
/// half-installed CLI rather than abort the whole selection.
///
/// The child is killed once `timeout` elapses. `Command::output()` alone would
/// block forever on a wedged binary, and discovery runs on the daemon startup
/// path, so the wait is bounded explicitly.
pub fn probe_version(binary: &Path, timeout: Duration) -> Option<AgentCliVersion> {
    AgentCliVersion::parse(&probe_cli_output(binary, "--version", timeout)?)
}

pub(crate) fn probe_cli_output(binary: &Path, arg: &str, timeout: Duration) -> Option<String> {
    let mut command = crate::collectors::command_for_binary(binary);
    command
        .arg(arg)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // A version probe must never flash a console window on Windows.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().ok()?;
    let stdout_pipe = child.stdout.take()?;
    let stdout_reader = thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::with_capacity(4096);
        let _ = stdout_pipe.take(64 * 1024).read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(_status)) => break true,
            Ok(None) => {}
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                return None;
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_reader.join();
            return None;
        }
        thread::sleep(Duration::from_millis(20));
    };
    if !exited_ok {
        return None;
    }
    let stdout = stdout_reader.join().ok()?;
    Some(String::from_utf8_lossy(&stdout).into_owned())
}

/// Probes every candidate, drops duplicates, and orders them best-first.
///
/// Probes run concurrently, one short-lived thread per candidate. Discovery
/// runs on the daemon startup path and a machine that has several versions of
/// an agent installed can hold a dozen candidates; probing them one at a time
/// made startup cost `candidates × timeout` in the worst case, where a probe
/// only ever has to outlive the slowest single binary. The result is
/// order-independent, so the concurrency does not change what is returned.
pub fn rank_candidates(
    mut candidates: Vec<BinaryCandidate>,
    timeout: Duration,
) -> Vec<BinaryCandidate> {
    // Same path discovered twice (PATH and an explicit dir, say) is one
    // candidate, not two fallback attempts.
    let mut by_path: BTreeMap<PathBuf, CandidateOrigin> = BTreeMap::new();
    for candidate in candidates.drain(..) {
        if candidate.origin == CandidateOrigin::PathLookup
            && !candidate.path.is_absolute()
            && is_single_component_name(&candidate.path)
        {
            for resolved in resolve_in_path(&candidate.path.to_string_lossy()) {
                let entry = by_path
                    .entry(normalize_key(&resolved))
                    .or_insert(candidate.origin);
                if candidate.origin.rank() < entry.rank() {
                    *entry = candidate.origin;
                }
            }
            continue;
        }
        if !candidate.path.is_absolute() && candidate.origin != CandidateOrigin::EnvironmentOverride
        {
            continue;
        }
        let entry = by_path
            .entry(normalize_key(&candidate.path))
            .or_insert(candidate.origin);
        if candidate.origin.rank() < entry.rank() {
            *entry = candidate.origin;
        }
    }
    let mut unique: Vec<BinaryCandidate> = by_path
        .into_iter()
        .map(|(path, origin)| BinaryCandidate::new(path, None, origin))
        .collect();
    let probed: Vec<Option<AgentCliVersion>> = probe_all(
        unique.iter().map(|candidate| candidate.path.clone()),
        timeout,
    );
    for (candidate, version) in unique.iter_mut().zip(probed) {
        candidate.version = version;
    }
    unique.sort_by_key(|candidate| std::cmp::Reverse(candidate.rank()));
    unique
}

/// Probes each path in its own thread and returns the versions in the same
/// order. Threads, not async: a probe is a blocking spawn/wait/kill loop, and
/// there is at most a dozen of them.
fn probe_all(
    paths: impl IntoIterator<Item = PathBuf>,
    timeout: Duration,
) -> Vec<Option<AgentCliVersion>> {
    thread::scope(|scope| {
        let handles: Vec<_> = paths
            .into_iter()
            .map(|path| scope.spawn(move || probe_version(&path, timeout)))
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap_or(None))
            .collect()
    })
}

/// Windows and Unix spell the same file differently once canonicalized;
/// comparing raw strings would make `/path/claude` and `C:\path\claude.exe`
/// two candidates. Case folding only applies to Windows paths.
///
/// Relative paths are never canonicalized so a bare name like `"claude"` cannot
/// accidentally resolve against `./claude` in the current working directory.
fn normalize_key(path: &Path) -> PathBuf {
    let canonical = if path.is_absolute() {
        fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };
    #[cfg(windows)]
    let canonical = PathBuf::from(canonical.to_string_lossy().to_lowercase());
    canonical
}

fn is_single_component_name(path: &Path) -> bool {
    let mut comps = path.components();
    matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

/// Resolves a bare executable name against absolute `PATH` directories only,
/// skipping empty and relative entries (such as `"."`) to block CWD hijacking.
fn resolve_in_path(stem: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let Some(path_var) = env::var_os("PATH") else {
        return found;
    };
    #[cfg(windows)]
    let suffixes: &[&str] = &["exe", "cmd", "bat", ""];
    #[cfg(not(windows))]
    let suffixes: &[&str] = &[""];

    for dir in env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        for suffix in suffixes {
            let file_name = if suffix.is_empty() || stem.contains('.') {
                stem.to_owned()
            } else {
                format!("{stem}.{suffix}")
            };
            let candidate = dir.join(file_name);
            if candidate.is_file() {
                found.push(candidate);
            }
            if stem.contains('.') {
                break;
            }
        }
    }
    found
}

/// The ordered set of executables worth trying for one agent.
#[derive(Debug, Default)]
pub struct CandidateSet {
    candidates: Vec<BinaryCandidate>,
}

impl CandidateSet {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records a user override. The first one wins and is never replaced: an
    /// explicit pin must survive every other source.
    ///
    /// Setting an override also suppresses every candidate added afterwards,
    /// so a caller cannot accidentally widen a pinned binary back out to
    /// whatever else happens to be installed.
    pub fn push_override(&mut self, path: impl Into<PathBuf>) {
        if self.is_overridden() {
            return;
        }
        self.candidates.push(BinaryCandidate::new(
            path,
            None,
            CandidateOrigin::EnvironmentOverride,
        ));
    }

    fn is_overridden(&self) -> bool {
        self.candidates
            .iter()
            .any(|candidate| candidate.origin == CandidateOrigin::EnvironmentOverride)
    }

    /// Adds a discovered candidate. Ignored once an override is set, which is
    /// what makes the override authoritative rather than merely preferred.
    pub fn push(&mut self, path: impl Into<PathBuf>, origin: CandidateOrigin) {
        if self.is_overridden() {
            return;
        }
        self.candidates
            .push(BinaryCandidate::new(path, None, origin));
    }

    /// Adds `<dir>/<stem>.exe`, `<dir>/<stem>.cmd`, and the extension-less
    /// `<dir>/<stem>` variants that npm shims use on Unix.
    pub fn push_suffixed(&mut self, dir: &Path, stem: &str, origin: CandidateOrigin) {
        self.push_with_suffixes(dir, stem, &["exe", "cmd", ""], origin);
    }

    fn push_with_suffixes(
        &mut self,
        dir: &Path,
        stem: &str,
        suffixes: &[&str],
        origin: CandidateOrigin,
    ) {
        for suffix in suffixes {
            let name = if suffix.is_empty() {
                stem.to_owned()
            } else {
                format!("{stem}.{suffix}")
            };
            let candidate = dir.join(name);
            if candidate.is_file() {
                self.push(candidate, origin);
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.candidates.is_empty()
    }

    pub fn candidates(&self) -> &[BinaryCandidate] {
        &self.candidates
    }

    pub fn into_ranked(self, timeout: Duration) -> Vec<BinaryCandidate> {
        rank_candidates(self.candidates, timeout)
    }
}

#[cfg(any(windows, test))]
fn windows_managed_claude_roots_in(local: Option<&Path>, roaming: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(roaming) = roaming {
        for profile in ["Claude-3p", "Claude", "Claude Nest-3p", "Claude Nest"] {
            roots.push(roaming.join(profile));
        }
    }
    if let Some(local) = local {
        for profile in [
            "Claude-3p",
            "Claude",
            "Claude Nest-3p",
            "Claude Nest",
            "AnthropicClaude",
        ] {
            roots.push(local.join(profile));
        }
        roots.push(local.join("Programs").join("Claude"));
        roots.extend(crate::claude_gateway::windows_msix_claude_roots_in(local));
    }
    roots
}

/// Where the managed (provider-owned) install of a Claude Code CLI lives.
///
/// The layout includes a version directory (`claude-code/<ver>[/<hash>]`) as
/// well as the fixed A/B slots (`claude-code-fixed/{a,b}`).
#[cfg(windows)]
pub fn managed_claude_install_roots() -> Vec<PathBuf> {
    let local =
        env_local_app_data().or_else(|| env_home().map(|home| home.join("AppData").join("Local")));
    let roaming = env_roaming_app_data()
        .or_else(|| env_home().map(|home| home.join("AppData").join("Roaming")));
    windows_managed_claude_roots_in(local.as_deref(), roaming.as_deref())
}

#[cfg(not(windows))]
pub fn managed_claude_install_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = env_home() {
        let app_support = home.join("Library").join("Application Support");
        let xdg_config = home.join(".config");
        for base in [app_support, xdg_config] {
            for profile in ["Claude", "Claude-3p", "Claude Nest", "Claude Nest-3p"] {
                roots.push(base.join(profile));
            }
        }
    }
    roots
}

#[cfg(windows)]
fn env_local_app_data() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(windows)]
fn env_roaming_app_data() -> Option<PathBuf> {
    env::var_os("APPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn env_home() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn managed_claude_binaries() -> Vec<BinaryCandidate> {
    managed_claude_binaries_in(&managed_claude_install_roots())
}

fn managed_claude_binaries_in(roots: &[PathBuf]) -> Vec<BinaryCandidate> {
    let mut set = CandidateSet::new();
    for root in roots {
        if let Ok(entries) = fs::read_dir(root.join("claude-code")) {
            for version in entries.flatten() {
                if !version.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let version_dir = version.path();
                set.push_suffixed(&version_dir, "claude", CandidateOrigin::ManagedInstall);
                let Ok(builds) = fs::read_dir(version_dir) else {
                    continue;
                };
                for build in builds.flatten() {
                    let name = build.file_name();
                    if name.to_str().is_some_and(|name| {
                        (8..=64).contains(&name.len())
                            && name.bytes().all(|byte| byte.is_ascii_hexdigit())
                    }) && build.file_type().is_ok_and(|kind| kind.is_dir())
                    {
                        set.push_suffixed(&build.path(), "claude", CandidateOrigin::ManagedInstall);
                    }
                }
            }
        }
        // Claude Desktop also manages fixed A/B slot binaries under `claude-code-fixed/{a,b}`.
        let fixed_root = root.join("claude-code-fixed");
        for slot in ["a", "b"] {
            let slot_dir = fixed_root.join(slot);
            if slot_dir.is_dir() {
                set.push_suffixed(&slot_dir, "claude", CandidateOrigin::ManagedInstall);
            }
        }
    }
    set.candidates
}

fn user_claude_binaries_in(
    home: &Path,
    roaming: Option<&Path>,
    local: Option<&Path>,
) -> Vec<BinaryCandidate> {
    let mut set = CandidateSet::new();
    set.push_suffixed(
        &home.join(".local").join("bin"),
        "claude",
        CandidateOrigin::UserInstall,
    );
    // Anthropic's native installer places versioned executables under `~/.local/share/claude/versions/`.
    let versions_dir = home
        .join(".local")
        .join("share")
        .join("claude")
        .join("versions");
    if let Ok(entries) = fs::read_dir(&versions_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                set.push_suffixed(&path, "claude", CandidateOrigin::UserInstall);
            } else if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                let name = entry.file_name().to_string_lossy().to_string();
                let stem = name.strip_suffix(".exe").unwrap_or(&name);
                if AgentCliVersion::parse(stem).is_some() {
                    set.push(path, CandidateOrigin::UserInstall);
                }
            }
        }
    }
    if let Some(local) = local {
        set.push_with_suffixes(
            &local.join("Programs").join("claude-code"),
            "claude",
            &["exe", "cmd"],
            CandidateOrigin::UserInstall,
        );
    }
    if let Some(roaming) = roaming {
        // On Windows npm writes both `claude.cmd` and an extensionless POSIX shell
        // shim (`claude`) for Git Bash; skip the unspawnable POSIX text file.
        set.push_with_suffixes(
            &roaming.join("npm"),
            "claude",
            &["exe", "cmd"],
            CandidateOrigin::UserInstall,
        );
    }
    set.candidates
}

/// Builds the full candidate list for a Claude Code CLI.
///
/// Order of *collection* is irrelevant to the result — `rank_candidates`
/// re-sorts by probed version — but collecting the override first lets
/// `push_override` short-circuit the rest of the scan.
pub fn claude_candidates() -> CandidateSet {
    let mut set = CandidateSet::new();
    if let Some(path) = non_empty_env_path("CLAUDE_BINARY") {
        set.push_override(path);
        // An explicit pin is the whole answer; probing other installs would
        // risk falling back away from what the user asked for.
        return set;
    }
    if let Some(execpath) = non_empty_env_path("CLAUDE_CODE_EXECPATH") {
        set.push(execpath, CandidateOrigin::ManagedInstall);
    }
    for binary in managed_claude_binaries() {
        set.push(binary.path, binary.origin);
    }
    if let Some(home) = env_home() {
        #[cfg(windows)]
        let local = env_local_app_data().or_else(|| Some(home.join("AppData").join("Local")));
        #[cfg(not(windows))]
        let local: Option<PathBuf> = None;
        #[cfg(windows)]
        let roaming = env_roaming_app_data().or_else(|| Some(home.join("AppData").join("Roaming")));
        #[cfg(not(windows))]
        let roaming: Option<PathBuf> = None;
        for binary in user_claude_binaries_in(&home, roaming.as_deref(), local.as_deref()) {
            set.push(binary.path, binary.origin);
        }
    }
    for path in resolve_in_path("claude") {
        set.push(path, CandidateOrigin::PathLookup);
    }
    set
}

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Compatibility cache mapping a provider session to the binary that could
/// actually resume it.
///
/// A newest-first probe is right the vast majority of the time. This exists for
/// the remainder: a transcript format the newest local build still cannot read,
/// where an older sibling install can.
#[derive(Debug, Default)]
pub struct BinaryAffinity {
    entries: BTreeMap<String, String>,
}

impl BinaryAffinity {
    pub fn new() -> Self {
        Self::default()
    }

    fn cache_path() -> Option<PathBuf> {
        Some(
            env_home()?
                .join(".agent-pulse")
                .join("agent-binary-affinity.json"),
        )
    }

    /// Returns the binary recorded as working for `session_key`, if it is
    /// still present among the current candidates.
    pub fn lookup(&self, session_key: &str, candidates: &[BinaryCandidate]) -> Option<PathBuf> {
        let recorded = self.entries.get(session_key)?;
        candidates
            .iter()
            .find(|candidate| candidate.path.as_os_str() == recorded.as_str())
            .map(|candidate| candidate.path.clone())
    }

    pub fn record(&mut self, session_key: &str, binary: &Path) {
        self.entries
            .insert(session_key.to_owned(), binary.display().to_string());
        self.persist();
    }

    fn persist(&self) {
        let Some(path) = Self::cache_path() else {
            return;
        };
        self.persist_to(&path);
    }

    fn persist_to(&self, path: &Path) {
        if let Ok(bytes) = serde_json::to_vec(&self.entries) {
            let _ =
                crate::device::write_private_file(path, &bytes, ".agent-binary-affinity-", true);
        }
    }

    pub fn load() -> Self {
        let Some(path) = Self::cache_path() else {
            return Self::new();
        };
        Self::load_from(&path)
    }

    fn load_from(path: &Path) -> Self {
        let entries =
            crate::collectors::read_bounded_json_de(path, 4 * 1024 * 1024, "agent-binary-affinity")
                .ok()
                .flatten()
                .unwrap_or_default();
        Self { entries }
    }
}

/// True when an agent's failure means "this binary cannot read that session",
/// so trying a different binary is worth the cost of another process.
///
/// The match is deliberately narrow. A generic non-zero exit, a timeout, or a
/// cancelled turn must not trigger a fallback: replaying a turn that may have
/// partially executed is exactly the duplicate side effect the remote command
/// contract forbids. `output` must be the failing binary's own stdout — the
/// caller drains another process's stderr and never passes it here.
pub fn is_unreadable_session_failure(_program: &str, output: &str) -> bool {
    output.contains("No conversation found with session ID")
}

#[cfg(test)]
#[path = "agent_binary_tests.rs"]
mod tests;
