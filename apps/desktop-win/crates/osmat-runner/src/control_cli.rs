//! User-scoped Codex CLI registration. Only manage our private Node + entry pair.
use crate::{default_user_home_dir, osmat_home_root};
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
    let legacy = dir == root;
    let managed = dir.parent() == Some(root)
        && dir
            .file_name()
            .is_some_and(|s| s.to_string_lossy().starts_with("cli-"));
    if !(managed || legacy)
        || command != dir.join("node.exe")
        || server.get("url").is_some()
        || args.len() != 1
        || args.get(0).and_then(|v| v.as_str()).map(Path::new) != Some(&dir.join(ENTRY))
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

fn apply(action: &str, path: &Path, root: &Path, install: &Path) -> io::Result<State> {
    let original = read_config(path)?;
    let mut doc = original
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
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Codex 配置路径无效"))?;
    fs::create_dir_all(parent)?;
    let mut file = NamedTempFile::new_in(parent)?;
    file.write_all(doc.to_string().as_bytes())?;
    file.as_file().sync_all()?;
    if read_config(path)? != original {
        return Err(io::Error::other("Codex 配置已变化，请重新检测"));
    }
    file.persist(path).map_err(|err| err.error)?;
    if let Some(runtime) = runtime {
        let _ = runtime.keep();
    }
    // A running Windows CLI holds node.exe open. Keep its entire runtime in that case.
    if let Some(dir) = previous.filter(|p| p != root && p.join("osmat-version").is_file()) {
        remove_unused_runtime(root, &dir);
    }
    Ok(registration(&doc, root).0)
}

fn remove_unused_runtime(root: &Path, dir: &Path) {
    let (Ok(root), Ok(path), Some(name)) =
        (root.canonicalize(), dir.canonicalize(), dir.file_name())
    else {
        return;
    };
    if path == root.join(name) && fs::remove_file(path.join("node.exe")).is_ok() {
        let _ = fs::remove_dir_all(path);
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
}
