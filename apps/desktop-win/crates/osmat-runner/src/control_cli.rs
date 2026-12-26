//! User-scoped Codex CLI registration. Only manage our private Node + entry pair.
use crate::{config::strip_utf8_bom, default_user_home_dir, osmat_home_root};
use semver::Version;
use serde::Serialize;
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::{Builder, NamedTempFile};
use toml_edit::{value, Array, DocumentMut, Item, Table};

const NAME: &str = "osmat_control";
const ENTRY: &str = "osmat-control.mjs";
const DRIVER: &str = "osmat-win-driver.exe";
const PLAYWRIGHT: &str = "node_modules/playwright-core";
// Codex drops every other variable; the control server needs the data folders to protect them.
const ENV_VARS: &[&str] = &["OSMAT_CONTROL_BROWSER", "OSMAT_HOME", "OSMAT_DATA_DIR"];
const RUNTIME_FILES: &[&str] = &["node.exe", ENTRY, DRIVER, "NODE-LICENSE.txt"];
const BROWSER_FILES: &[&str] = &[
    "package.json",
    "index.js",
    "index.mjs",
    "browsers.json",
    "LICENSE",
    "lib/coreBundle.js",
];
const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Absent,
    Ready,
    Disabled,
    External,
    Outdated,
    Incomplete,
}

pub fn manage(action: &str) -> io::Result<State> {
    let codex = env::var_os("CODEX_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_user_home_dir().join(".codex"));
    let root = osmat_home_root().join("control");
    if !codex.is_absolute() || !root.is_absolute() {
        return Err(io::Error::other("CODEX_HOME 和 OSMAT_HOME 需要绝对路径"));
    }
    let exe = env::current_exe()?;
    let install = exe
        .parent()
        .ok_or_else(|| io::Error::other("无法定位 Osmat"))?;
    apply(action, &codex.join("config.toml"), &root, install)
}

#[cfg(any(windows, test))]
fn normalize_windows_path(path: &Path) -> String {
    let mut normalized = path.to_string_lossy().replace('/', "\\").to_lowercase();
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized
}

#[cfg(any(windows, test))]
fn paths_match_windows(a: &Path, b: &Path) -> bool {
    normalize_windows_path(a) == normalize_windows_path(b)
}

fn paths_match(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        paths_match_windows(a, b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn is_cli_runtime_name(name: &str) -> bool {
    #[cfg(windows)]
    {
        name.get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("cli-"))
    }
    #[cfg(not(windows))]
    {
        name.starts_with("cli-")
    }
}

fn registration(doc: &DocumentMut, root: &Path) -> (State, Option<PathBuf>) {
    let Some(server) = doc.get("mcp_servers").and_then(|servers| servers.get(NAME)) else {
        return (State::Absent, None);
    };
    let external = (State::External, None);
    let Some(command) = server.get("command").and_then(Item::as_str).map(Path::new) else {
        return external;
    };
    let Some(dir) = command.parent() else {
        return external;
    };
    let Some(args) = server.get("args").and_then(Item::as_array) else {
        return external;
    };
    let legacy = paths_match(dir, root);
    let managed = dir.parent().is_some_and(|parent| paths_match(parent, root))
        && dir
            .file_name()
            .is_some_and(|s| is_cli_runtime_name(&s.to_string_lossy()));
    if !(managed || legacy)
        || !paths_match(command, &dir.join("node.exe"))
        || server.get("url").is_some()
        || args.len() != 1
        || !args
            .get(0)
            .and_then(|v| v.as_str())
            .map(Path::new)
            .is_some_and(|entry| paths_match(entry, &dir.join(ENTRY)))
    {
        return external;
    }
    let version = fs::read_to_string(dir.join("osmat-version"))
        .ok()
        .and_then(|v| Version::parse(v.trim()).ok());
    let state = if server.get("enabled").and_then(Item::as_bool) == Some(false) {
        State::Disabled
    } else if !complete(dir) {
        State::Incomplete
    } else if legacy || version.is_none_or(|v| v < Version::parse(VERSION).unwrap()) {
        State::Outdated
    } else {
        State::Ready
    };
    (state, Some(dir.to_owned()))
}

fn complete(dir: &Path) -> bool {
    RUNTIME_FILES.iter().all(|name| dir.join(name).is_file())
        && BROWSER_FILES
            .iter()
            .all(|name| dir.join(PLAYWRIGHT).join(name).is_file())
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let dest = to.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &dest)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), dest)?;
        } else {
            return Err(io::Error::other("控制组件包含不支持的文件类型"));
        }
    }
    Ok(())
}

fn install_runtime(install: &Path, root: &Path) -> io::Result<tempfile::TempDir> {
    let hub = [install.join("hub"), install.join("resources/hub")]
        .into_iter()
        .find(|dir| dir.join(ENTRY).is_file())
        .ok_or_else(|| io::Error::other("缺少 Windows 控制组件，请修复 Osmat 安装"))?;
    fs::create_dir_all(root)?;
    let runtime = Builder::new().prefix("cli-").tempdir_in(root)?;
    let dir = runtime.path();
    for file in ["node.exe", ENTRY, "NODE-LICENSE.txt"] {
        fs::copy(hub.join(file), dir.join(file))?;
    }
    let driver = if hub.join(DRIVER).is_file() {
        hub.join(DRIVER)
    } else {
        install.join(DRIVER)
    };
    fs::copy(driver, dir.join(DRIVER))?;
    copy_tree(&hub.join(PLAYWRIGHT), &dir.join(PLAYWRIGHT))?;
    if !complete(dir) {
        return Err(io::Error::other("控制组件不完整，请修复 Osmat 安装"));
    }
    fs::write(dir.join("osmat-version"), VERSION)?;
    Ok(runtime)
}

fn configure(doc: &mut DocumentMut, dir: &Path, action: &str) -> io::Result<()> {
    let invalid = || io::Error::other("Codex MCP 配置格式无效");
    let inline = doc.get("mcp_servers").is_some_and(Item::is_inline_table);
    let servers = doc
        .as_table_mut()
        .entry("mcp_servers")
        .or_insert(Item::Table(Table::new()))
        .as_table_like_mut()
        .ok_or_else(invalid)?;
    let server = servers
        .entry(NAME)
        .or_insert(if inline {
            value(toml_edit::InlineTable::new())
        } else {
            Item::Table(Table::new())
        })
        .as_table_like_mut()
        .ok_or_else(invalid)?;
    let path = |name| dir.join(name).to_string_lossy().into_owned();
    server.insert("command", value(path("node.exe")));
    server.insert("args", value(Array::from_iter([path(ENTRY)])));
    server
        .entry("omit_tools_from")
        .or_insert(value(Array::from_iter(["code_mode", "deferred"])));
    let env_vars = server
        .entry("env_vars")
        .or_insert(value(Array::new()))
        .as_array_mut()
        .ok_or_else(invalid)?;
    for name in ENV_VARS {
        if !env_vars.iter().any(|v| v.as_str() == Some(name)) {
            env_vars.push(*name);
        }
    }
    if action == "enable" && server.get("enabled").and_then(Item::as_bool) == Some(false) {
        server.insert("enabled", value(true));
    }
    Ok(())
}

fn read_config(path: &Path) -> io::Result<String> {
    match fs::read_to_string(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        result => result,
    }
}

fn persist_config_if_unchanged(path: &Path, original: &str, updated: &str) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Codex 配置路径无效"))?;
    fs::create_dir_all(parent)?;
    let mut file = NamedTempFile::new_in(parent)?;
    file.write_all(updated.as_bytes())?;
    file.as_file().sync_all()?;
    if read_config(path)? != original {
        return Err(io::Error::other("Codex 配置已变化，请重新检测"));
    }
    file.persist(path).map_err(|err| err.error)?;
    Ok(())
}

fn apply(action: &str, path: &Path, root: &Path, install: &Path) -> io::Result<State> {
    let original = read_config(path)?;
    let mut doc = strip_utf8_bom(&original)
        .parse::<DocumentMut>()
        .map_err(|_| io::Error::other("无法解析 Codex config.toml，请检查 TOML 格式"))?;
    let (state, previous) = registration(&doc, root);
    let runtime = match action {
        "status" => return Ok(state),
        "update" if !matches!(state, State::Outdated | State::Incomplete) => return Ok(state),
        "enable" if state == State::Ready => return Ok(state),
        "remove" if state == State::Absent => return Ok(state),
        _ if state == State::External => {
            return Err(io::Error::other("同名 MCP 服务由其他配置管理"))
        }
        "remove" => {
            doc["mcp_servers"].as_table_like_mut().unwrap().remove(NAME);
            None
        }
        "repair" if state == State::Disabled || state == State::Absent => return Ok(state),
        "enable" | "repair" | "update" => {
            let runtime = install_runtime(install, root)?;
            configure(&mut doc, runtime.path(), action)?;
            Some(runtime)
        }
        _ => return Err(io::Error::other("未知 Codex CLI 操作")),
    };

    // Codex may edit config.toml while the runtime is being copied.
    persist_config_if_unchanged(path, &original, &doc.to_string())?;
    let active = runtime.map(|rt| rt.keep());
    // Only clean up the previous managed runtime explicitly replaced/removed by this config.toml
    // so sibling CODEX_HOME profiles sharing the same control root keep their own runtimes intact.
    if let Some(dir) = previous
        .filter(|p| !paths_match(p, root) && !active.as_deref().is_some_and(|a| paths_match(p, a)))
    {
        remove_unused_runtime(root, &dir);
    }
    Ok(registration(&doc, root).0)
}

fn remove_unused_runtime(root: &Path, dir: &Path) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if !meta.file_type().is_dir() {
        return;
    }
    let (Ok(root), Ok(path), Some(name)) =
        (root.canonicalize(), dir.canonicalize(), dir.file_name())
    else {
        return;
    };
    if !is_cli_runtime_name(&name.to_string_lossy()) || !paths_match(&path, &root.join(name)) {
        return;
    }
    match fs::remove_file(path.join("node.exe")) {
        Ok(()) => {
            let _ = fs::remove_dir_all(path);
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let _ = fs::remove_dir_all(path);
        }
        Err(_) => {
            // A running Windows CLI holds node.exe open. Keep its entire runtime in that case.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_bundle(base: &Path, zip: bool) {
        let hub = base.join("hub");
        fs::create_dir_all(hub.join(PLAYWRIGHT).join("lib")).unwrap();
        for name in RUNTIME_FILES {
            let dir = if zip && *name == DRIVER { base } else { &hub };
            fs::write(dir.join(name), name).unwrap();
        }
        for name in BROWSER_FILES {
            fs::write(hub.join(PLAYWRIGHT).join(name), name).unwrap();
        }
    }

    #[test]
    fn install_repair_upgrade_disable_and_remove_preserve_other_settings() {
        for zip in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let base = temp.path().join("测试 安装");
            let root = temp.path().join("control");
            let path = temp.path().join("config.toml");
            let original = "# user settings\nmodel_provider = 'custom'\n[mcp_servers.other]\ncommand = 'other'\n";
            fs::write(&path, original).unwrap();
            make_bundle(&base, zip);
            let run = |a| apply(a, &path, &root, &base).unwrap();
            let read = || read_config(&path).unwrap().parse::<DocumentMut>().unwrap();
            let current = || registration(&read(), &root).1.unwrap();
            assert_eq!(run("update"), State::Absent);
            assert!(!root.exists());
            assert_eq!(run("enable"), State::Ready);
            let first = current();
            assert_eq!(run("update"), State::Ready);
            assert_eq!(current(), first);
            fs::write(first.join("osmat-version"), "0.1.0").unwrap();
            let mut doc = read();
            doc["mcp_servers"][NAME]["env_vars"] =
                value(Array::from_iter(["OSMAT_CONTROL_BROWSER", "MINE"]));
            fs::write(&path, doc.to_string()).unwrap();
            assert_eq!(run("status"), State::Outdated);
            assert_eq!(run("update"), State::Ready);
            assert_ne!(first, current());
            let doc = read();
            let names = doc["mcp_servers"][NAME]["env_vars"].as_array().unwrap();
            assert_eq!(
                names.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>(),
                [
                    "OSMAT_CONTROL_BROWSER",
                    "MINE",
                    "OSMAT_HOME",
                    "OSMAT_DATA_DIR"
                ]
            );
            fs::remove_file(current().join(DRIVER)).unwrap();
            assert_eq!(run("status"), State::Incomplete);
            assert_eq!(run("repair"), State::Ready);
            let mut doc = read();
            doc["mcp_servers"][NAME]["enabled"] = value(false);
            doc["mcp_servers"][NAME]["tool_timeout_sec"] = value(70);
            fs::write(&path, doc.to_string()).unwrap();
            assert_eq!(run("update"), State::Disabled);
            assert_eq!(run("repair"), State::Disabled);
            assert_eq!(run("enable"), State::Ready);
            assert_eq!(
                read()["mcp_servers"][NAME]["tool_timeout_sec"].as_integer(),
                Some(70)
            );
            assert_eq!(run("remove"), State::Absent);
            assert_eq!(run("update"), State::Absent);
            assert!(read_config(&path).unwrap().contains(original));
        }
    }

    #[test]
    fn registers_beside_inline_servers_and_preserves_toml_comments() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("control");
        let path = temp.path().join("config.toml");
        make_bundle(temp.path(), true);
        fs::write(
            &path,
            "mcp_servers = { other = { command = 'custom' } } # keep\n",
        )
        .unwrap();
        assert_eq!(
            apply("enable", &path, &root, temp.path()).unwrap(),
            State::Ready
        );
        let written = read_config(&path).unwrap();
        assert!(written.contains("# keep"));
        let doc = written.parse::<DocumentMut>().unwrap();
        assert_eq!(
            doc["mcp_servers"]["other"]["command"].as_str(),
            Some("custom")
        );
        assert_eq!(registration(&doc, &root).0, State::Ready);
    }

    #[test]
    fn conflicts_and_incomplete_installs_preserve_the_original_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.toml");
        let root = temp.path().join("control");
        let run = |action| apply(action, &path, &root, temp.path());
        for original in [
            "[mcp_servers.osmat_control]\nurl = 'https://example.org/mcp'\n",
            "mcp_servers.osmat_control = { command = 'other', enabled = false }\n",
        ] {
            fs::write(&path, original).unwrap();
            assert_eq!(run("update").unwrap(), State::External);
            for action in ["enable", "repair", "remove"] {
                assert!(run(action).is_err());
                assert_eq!(read_config(&path).unwrap(), original);
            }
        }
        make_bundle(temp.path(), true);
        fs::remove_file(temp.path().join(DRIVER)).unwrap();
        fs::write(&path, "# preserved\n").unwrap();
        assert!(run("enable").is_err());
        assert_eq!(read_config(&path).unwrap(), "# preserved\n");
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    }

    #[test]
    fn windows_path_matching_is_case_insensitive_and_normalizes_separators() {
        assert!(paths_match_windows(
            Path::new(r"C:\Users\Alice\.Osmat\control\cli-abc\node.exe"),
            Path::new(r"c:\users\alice\.osmat\control\CLI-ABC\NODE.EXE"),
        ));
        assert!(paths_match_windows(
            Path::new(r"C:/Users/Alice/.Osmat/control/cli-abc/osmat-control.mjs"),
            Path::new(r"c:\Users\Alice\.Osmat\control\cli-abc\OSMAT-CONTROL.MJS"),
        ));
        assert!(paths_match_windows(
            Path::new(r"C:\Users\Alice\.Osmat\control\"),
            Path::new(r"c:\users\alice\.osmat\control"),
        ));
        assert!(!paths_match_windows(
            Path::new(r"C:\Users\Alice\.Osmat\control\cli-abc\node.exe"),
            Path::new(r"D:\Other\control\cli-abc\node.exe"),
        ));
    }

    #[cfg(windows)]
    #[test]
    fn registration_classifies_windows_path_casing_variants_as_managed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("control");
        let path = temp.path().join("config.toml");
        make_bundle(temp.path(), true);
        assert_eq!(
            apply("enable", &path, &root, temp.path()).unwrap(),
            State::Ready
        );

        let mut doc = read_config(&path).unwrap().parse::<DocumentMut>().unwrap();
        let active_dir = registration(&doc, &root).1.unwrap();
        let upper_command = active_dir.join("NODE.EXE").to_string_lossy().to_uppercase();
        let lower_entry = active_dir.join(ENTRY).to_string_lossy().to_lowercase();
        doc["mcp_servers"][NAME]["command"] = value(upper_command);
        doc["mcp_servers"][NAME]["args"] = value(Array::from_iter([lower_entry]));
        assert_eq!(registration(&doc, &root).0, State::Ready);
    }

    #[test]
    fn repair_and_remove_clean_previous_runtime_even_when_node_exe_is_missing_without_touching_status(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("control");
        let path = temp.path().join("config.toml");
        make_bundle(temp.path(), true);

        assert_eq!(
            apply("enable", &path, &root, temp.path()).unwrap(),
            State::Ready
        );
        let doc = read_config(&path).unwrap().parse::<DocumentMut>().unwrap();
        let first = registration(&doc, &root).1.unwrap();

        let unrelated = root.join("keep-user-dir");
        fs::create_dir_all(&unrelated).unwrap();

        // Simulate a partially broken runtime missing both node.exe and osmat-version.
        fs::remove_file(first.join("node.exe")).unwrap();
        fs::remove_file(first.join("osmat-version")).unwrap();

        // Read-only status must not delete anything.
        assert_eq!(
            apply("status", &path, &root, temp.path()).unwrap(),
            State::Incomplete
        );
        assert!(first.exists());

        // Repair replaces the broken runtime and removes the old directory even though node.exe is absent.
        assert_eq!(
            apply("repair", &path, &root, temp.path()).unwrap(),
            State::Ready
        );
        let doc = read_config(&path).unwrap().parse::<DocumentMut>().unwrap();
        let second = registration(&doc, &root).1.unwrap();
        assert_ne!(second, first);
        assert!(!first.exists());
        assert!(second.exists());
        assert!(unrelated.exists());

        // Remove cleans up its own runtime even if node.exe was already missing.
        fs::remove_file(second.join("node.exe")).unwrap();
        assert_eq!(
            apply("remove", &path, &root, temp.path()).unwrap(),
            State::Absent
        );
        assert!(!second.exists());
        assert!(unrelated.exists());
    }

    #[test]
    fn shared_root_multiple_configs_preserve_sibling_runtimes_across_enable_update_and_remove() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("control");
        let config_a = temp.path().join("codex-a").join("config.toml");
        let config_b = temp.path().join("codex-b").join("config.toml");
        make_bundle(temp.path(), true);

        let current = |cfg: &Path| {
            let doc = read_config(cfg).unwrap().parse::<DocumentMut>().unwrap();
            registration(&doc, &root).1
        };

        // Enable A, then enable B sharing the same control root: B must not delete A's runtime.
        assert_eq!(
            apply("enable", &config_a, &root, temp.path()).unwrap(),
            State::Ready
        );
        let dir_a1 = current(&config_a).unwrap();
        assert_eq!(
            apply("enable", &config_b, &root, temp.path()).unwrap(),
            State::Ready
        );
        let dir_b1 = current(&config_b).unwrap();
        assert_ne!(dir_a1, dir_b1);
        assert!(dir_a1.exists());
        assert!(dir_b1.exists());
        assert_eq!(
            apply("status", &config_a, &root, temp.path()).unwrap(),
            State::Ready
        );

        // Update A when outdated: removes dir_a1 only, keeping dir_b1 intact.
        fs::write(dir_a1.join("osmat-version"), "0.1.0").unwrap();
        assert_eq!(
            apply("update", &config_a, &root, temp.path()).unwrap(),
            State::Ready
        );
        let dir_a2 = current(&config_a).unwrap();
        assert_ne!(dir_a2, dir_a1);
        assert!(!dir_a1.exists());
        assert!(dir_a2.exists());
        assert!(dir_b1.exists());
        assert_eq!(
            apply("status", &config_b, &root, temp.path()).unwrap(),
            State::Ready
        );

        // No-op update on Ready B must preserve both A and B.
        assert_eq!(
            apply("update", &config_b, &root, temp.path()).unwrap(),
            State::Ready
        );
        assert!(dir_a2.exists());
        assert!(dir_b1.exists());

        // Update B when outdated: removes dir_b1 only, keeping dir_a2 intact.
        fs::write(dir_b1.join("osmat-version"), "0.1.0").unwrap();
        assert_eq!(
            apply("update", &config_b, &root, temp.path()).unwrap(),
            State::Ready
        );
        let dir_b2 = current(&config_b).unwrap();
        assert_ne!(dir_b2, dir_b1);
        assert!(!dir_b1.exists());
        assert!(dir_b2.exists());
        assert!(dir_a2.exists());

        // Remove A (and repeated remove on Absent A) must remove dir_a2 only, keeping B Ready.
        assert_eq!(
            apply("remove", &config_a, &root, temp.path()).unwrap(),
            State::Absent
        );
        assert!(!dir_a2.exists());
        assert!(dir_b2.exists());
        assert_eq!(
            apply("remove", &config_a, &root, temp.path()).unwrap(),
            State::Absent
        );
        assert!(dir_b2.exists());
        assert_eq!(
            apply("status", &config_b, &root, temp.path()).unwrap(),
            State::Ready
        );

        // Finally remove B: cleans up dir_b2.
        assert_eq!(
            apply("remove", &config_b, &root, temp.path()).unwrap(),
            State::Absent
        );
        assert!(!dir_b2.exists());
    }

    #[test]
    fn parses_utf8_bom_config_toml_writes_bom_free_and_rejects_concurrent_edits() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("control");
        let path = temp.path().join("config.toml");
        make_bundle(temp.path(), true);

        let bom_original = "\u{feff}# powerShell saved\nmodel_provider = 'custom'\n";
        fs::write(&path, bom_original).unwrap();

        assert_eq!(
            apply("status", &path, &root, temp.path()).unwrap(),
            State::Absent
        );
        assert_eq!(
            apply("enable", &path, &root, temp.path()).unwrap(),
            State::Ready
        );
        let written = fs::read_to_string(&path).unwrap();
        assert!(!written.starts_with('\u{feff}'));
        assert!(written.contains("model_provider = 'custom'"));
        assert_eq!(
            registration(&written.parse::<DocumentMut>().unwrap(), &root).0,
            State::Ready
        );

        // Concurrent external edit on disk (even after BOM-prefixed read) must abort safely.
        fs::write(&path, bom_original).unwrap();
        let captured_original = read_config(&path).unwrap();
        let concurrent_edit = "# external edit\nmodel_provider = 'changed'\n";
        fs::write(&path, concurrent_edit).unwrap();
        let err =
            persist_config_if_unchanged(&path, &captured_original, "model_provider = 'stale'\n")
                .unwrap_err();
        assert!(err.to_string().contains("Codex 配置已变化"));
        assert_eq!(fs::read_to_string(&path).unwrap(), concurrent_edit);
    }
}
