use super::is_forbidden_workspace_dir;
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const PREVIEW_LIMIT: usize = 64 * 1024;
const LIST_LIMIT: usize = 200;
const DENIED: &str = "workspace_path_forbidden";

fn safe_component(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.is_empty()
        && !name.starts_with('.')
        && !name.ends_with(['.', ' '])
        && !name.contains([':', '\\', '/'])
        && !name.chars().any(char::is_control)
        && !matches!(
            lower.as_str(),
            "credentials" | "credentials.json" | "auth.json" | "id_rsa" | "id_ed25519"
        )
        && ![".pem", ".key", ".pfx", ".p12", ".kdbx", ".keystore", ".jks"]
            .iter()
            .any(|ext| lower.ends_with(ext))
}

fn checked_child(parent: &Path, name: &str) -> Result<(PathBuf, fs::Metadata), &'static str> {
    if !safe_component(name) {
        return Err(DENIED);
    }
    let path = parent.join(name);
    let meta = fs::symlink_metadata(&path).map_err(|_| "path_not_found")?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(DENIED);
        }
    }
    if (!meta.is_dir() && !meta.is_file()) || is_forbidden_workspace_dir(&path) {
        return Err(DENIED);
    }
    Ok((path, meta))
}

pub(super) fn execute(root: Option<&Path>, params: &Value) -> Result<Value, &'static str> {
    let root = root.ok_or("session_not_bound")?;
    let mut target = dunce::canonicalize(root).map_err(|_| "path_not_found")?;
    if target != root || is_forbidden_workspace_dir(&target) || !target.is_dir() {
        return Err(DENIED);
    }
    let relative = params["path"]
        .as_str()
        .filter(|path| path.len() <= 4096)
        .ok_or(DENIED)?;
    if !relative.is_empty() {
        for component in relative.split('/') {
            target = checked_child(&target, component)?.0;
        }
        if !dunce::canonicalize(&target)
            .map_err(|_| DENIED)?
            .starts_with(root)
        {
            return Err(DENIED);
        }
    }
    match params["action"].as_str() {
        Some("list") if target.is_dir() => {
            let directory = fs::read_dir(&target).map_err(|_| "permission_denied")?;
            let mut entries = Vec::new();
            let mut truncated = false;
            for (index, entry) in directory.enumerate() {
                if index == 10_000 || entries.len() == LIST_LIMIT {
                    truncated = true;
                    break;
                }
                let entry = entry.map_err(|_| "permission_denied")?;
                let Ok(name) = entry.file_name().into_string() else {
                    continue;
                };
                let Ok((_, meta)) = checked_child(&target, &name) else {
                    continue;
                };
                let path = if relative.is_empty() {
                    name.clone()
                } else {
                    format!("{relative}/{name}")
                };
                entries.push(json!({
                    "path": path, "name": name, "isDir": meta.is_dir(), "sizeBytes": meta.len()
                }));
            }
            entries.sort_by_key(|item| {
                (
                    item["isDir"] != true,
                    item["name"].as_str().unwrap_or_default().to_lowercase(),
                )
            });
            Ok(json!({"entries": entries, "truncated": truncated}))
        }
        Some("read") if target.is_file() => {
            let mut bytes = Vec::new();
            fs::File::open(target)
                .and_then(|file| file.take(PREVIEW_LIMIT as u64 + 1).read_to_end(&mut bytes))
                .map_err(|_| "permission_denied")?;
            let truncated = bytes.len() > PREVIEW_LIMIT;
            bytes.truncate(PREVIEW_LIMIT);
            if bytes.contains(&0) {
                return Err("binary_file");
            }
            let content = match std::str::from_utf8(&bytes) {
                Ok(text) => text,
                Err(error) if truncated && error.error_len().is_none() => {
                    std::str::from_utf8(&bytes[..error.valid_up_to()]).map_err(|_| "binary_file")?
                }
                Err(_) => return Err("binary_file"),
            };
            Ok(json!({"content":content, "truncated":truncated}))
        }
        _ => Err("invalid_fs_path"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_previews_only_bound_workspace_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("nested/check.txt"), "ok").unwrap();
        fs::write(root.join(".env"), "private").unwrap();
        fs::write(root.join("data.bin"), [0, 1, 2]).unwrap();
        let list = json!({"action":"list", "path":""});
        assert_eq!(execute(None, &list), Err("session_not_bound"));
        let files = execute(Some(&root), &list).unwrap();
        assert_eq!(files["entries"].as_array().unwrap().len(), 2);
        assert_eq!(files["entries"][0]["name"], "nested");
        let read = |path: &str| execute(Some(&root), &json!({"action":"read", "path":path}));
        assert_eq!(read("nested/check.txt").unwrap()["content"], "ok");
        assert_eq!(read("data.bin"), Err("binary_file"));
        for path in [
            "../file",
            "/file",
            "C:\\file",
            "nested/../file",
            ".env",
            "data.bin:stream",
        ] {
            assert_eq!(read(path), Err(DENIED));
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join(".env"), root.join("link")).unwrap();
            assert_eq!(read("link"), Err(DENIED));
        }
    }
}
