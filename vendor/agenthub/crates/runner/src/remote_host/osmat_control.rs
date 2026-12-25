use super::*;

#[cfg(windows)]
pub(crate) fn same_windows_home(info: &Value) -> bool {
    let local = std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::collectors::home_dir().map(|home| home.join(".codex")));
    let Some(remote) = info["codexHome"].as_str().map(Path::new) else {
        return false;
    };
    let Some(local) = local.filter(|path| path.is_absolute()) else {
        return false;
    };
    if info["platformOs"] != "windows" || !remote.is_absolute() {
        return false;
    }
    matches!((dunce::canonicalize(local), dunce::canonicalize(remote)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(windows)]
pub(super) fn configure(codex: &mut CodexAppServer, method: &str, params: Value) -> Value {
    let Some(cwd) = params["cwd"].as_str() else {
        return params;
    };
    let timeout = Duration::from_secs(2);
    if codex.is_shared() && method == "thread/resume" {
        // A loaded thread may be in use by another client. Only configure a fresh runtime.
        let read = json!({"threadId": params["threadId"], "includeTurns": false});
        if !codex
            .request_with_timeout("thread/read", read, timeout)
            .is_ok_and(|r| r["thread"]["status"]["type"] == "notLoaded")
        {
            return params;
        }
    }
    let Ok(effective) = codex.request_with_timeout("config/read", json!({"cwd":cwd}), timeout)
    else {
        return params;
    };
    if !allows_injection(&effective, &params["config"]) {
        return params;
    }
    with_osmat_control(
        params,
        std::env::var_os("NODE_BINARY").map(PathBuf::from),
        std::env::var_os("OSMAT_CONTROL_MCP").map(PathBuf::from),
    )
}

#[cfg(any(windows, test))]
fn allows_injection(effective: &Value, overrides: &Value) -> bool {
    let Some(servers) = effective["config"]["mcp_servers"].as_object() else {
        return false;
    };
    !servers.contains_key("osmat_control")
        && overrides.pointer("/mcp_servers/osmat_control").is_none()
        && !overrides.as_object().is_some_and(|config| {
            config.keys().any(|key| {
                key == "mcp_servers.osmat_control" || key.starts_with("mcp_servers.osmat_control.")
            })
        })
}

// The host supplies both absolute paths. Never resolve an executable from the project cwd.
#[cfg(any(windows, test))]
fn with_osmat_control(mut params: Value, node: Option<PathBuf>, entry: Option<PathBuf>) -> Value {
    let (Some(node), Some(entry)) = (node, entry) else {
        return params;
    };
    if !node.is_absolute() || !entry.is_absolute() || !node.is_file() || !entry.is_file() {
        return params;
    }
    if params["config"].is_null() {
        params["config"] = json!({});
    }
    let Some(config) = params["config"].as_object_mut() else {
        return params;
    };
    if let Some(servers) = config
        .entry("mcp_servers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    {
        servers.entry("osmat_control").or_insert_with(|| {
            json!({
                "command": node,
                "args": [entry],
                "env_vars": ["OSMAT_CONTROL_BROWSER", "OSMAT_HOME", "OSMAT_DATA_DIR"],
                "omit_tools_from": ["code_mode", "deferred"],
                "required": false,
                "startup_timeout_sec": 5
            })
        });
    }
    params
}

impl NativeSessionHost<MultiProviderTransport> {
    pub(crate) fn codex_control_status(&mut self, hub_id: Option<&str>) -> Value {
        let mut connected = self.sessions.values().filter(|s| {
            s.control_connected
                && session_control::is_codex_thread_id(&s.provider_session_id)
                && hub_id.is_none_or(|id| id == s.hub_session_id)
        });
        let Some(session) = connected.next() else {
            return json!({"state":"idle"});
        };
        if connected.next().is_some() {
            return json!({"state":"select"});
        }
        let Some(codex) = self.transport.codex.as_mut() else {
            return json!({"state":"unavailable"});
        };
        let mut report = control_tools(codex, &session.provider_session_id);
        report["shared"] = json!(codex.is_shared());
        report
    }
}

fn control_tools(codex: &mut CodexAppServer, thread_id: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut cursor = Value::Null;
    loop {
        let timeout = deadline.saturating_duration_since(Instant::now());
        if timeout.is_zero() {
            return json!({"state":"unavailable"});
        }
        let params = json!({"threadId":thread_id, "detail":"toolsAndAuthOnly", "limit":100, "cursor":cursor});
        let Ok(page) = codex.request_with_timeout("mcpServerStatus/list", params, timeout) else {
            return json!({"state":"unavailable"});
        };
        let Some(entries) = page["data"].as_array() else {
            return json!({"state":"unavailable"});
        };
        if let Some(service) = entries.iter().find(|s| s["name"] == "osmat_control") {
            return service_status(service);
        }
        if !page["nextCursor"].is_string() {
            return json!({"state":"missing"});
        }
        if cursor == page["nextCursor"] {
            return json!({"state":"unavailable"});
        }
        cursor = page["nextCursor"].clone();
    }
}

fn service_status(service: &Value) -> Value {
    if service["runtimeStatus"] == "disabled" {
        return json!({"state":"disabled"});
    }
    let tools = [
        "control_status",
        "desktop_inspect",
        "desktop_act",
        "browser",
    ]
    .into_iter()
    .filter(|name| service["tools"].get(name).is_some())
    .collect::<Vec<_>>();
    let state = match tools.len() {
        4 => "ready",
        0 => "unavailable",
        _ => "partial",
    };
    json!({"state":state, "tools":tools})
}

#[cfg(test)]
mod osmat_control_tests {
    use super::*;

    #[test]
    fn skips_unknown_config_and_effective_user_project_or_request_overrides() {
        let empty = json!({"config":{"mcp_servers":{}}});
        assert!(allows_injection(&empty, &Value::Null));
        assert!(!allows_injection(&Value::Null, &Value::Null));
        for service in [
            json!({"url":"http://localhost/mcp"}),
            json!({"enabled":false}),
            json!({"command":"custom"}),
        ] {
            let config = json!({"mcp_servers":{"osmat_control":service}});
            assert!(!allows_injection(&json!({"config":config}), &Value::Null));
            assert!(!allows_injection(&empty, &config));
        }
        assert!(!allows_injection(
            &empty,
            &json!({"mcp_servers.osmat_control.enabled":false})
        ));
        assert!(!allows_injection(
            &empty,
            &json!({"mcp_servers.osmat_control":{}})
        ));
    }

    #[test]
    fn reports_only_known_tools_and_respects_disabled_services() {
        let mut server = json!({"tools":{"browser":{}, "other":{}}, "url":"private"});
        assert_eq!(
            service_status(&server),
            json!({"state":"partial","tools":["browser"]})
        );
        server["runtimeStatus"] = json!("disabled");
        assert_eq!(service_status(&server), json!({"state":"disabled"}));
    }

    #[test]
    fn preserves_other_servers_unload_and_explicit_control_settings() {
        let exe = std::env::current_exe().unwrap();
        let add = |params| with_osmat_control(params, Some(exe.clone()), Some(exe.clone()));
        let params = json!({"config":{"thread_unload_delay_secs":1,"mcp_servers":{"existing":{}}}});
        let merged = add(params);
        assert_eq!(merged["config"]["thread_unload_delay_secs"], 1);
        let servers = &merged["config"]["mcp_servers"];
        assert_eq!(servers["existing"], json!({}));
        assert_eq!(servers["osmat_control"]["command"], json!(exe));
        assert_eq!(servers["osmat_control"]["required"], false);
        assert_eq!(
            servers["osmat_control"]["env_vars"],
            json!(["OSMAT_CONTROL_BROWSER", "OSMAT_HOME", "OSMAT_DATA_DIR"])
        );
        let disabled = json!({"config":{"mcp_servers":{"osmat_control":{"enabled":false}}}});
        assert_eq!(add(disabled.clone()), disabled);
        assert_eq!(add(json!({"config":null})), add(json!({})));
    }

    #[test]
    fn missing_or_relative_control_path_keeps_cli_request_intact() {
        let params = json!({"threadId":"resume"});
        let node = Some(std::env::current_exe().unwrap());
        for entry in [
            None,
            Some(PathBuf::from("project.js")),
            Some(std::env::temp_dir()),
        ] {
            assert_eq!(
                with_osmat_control(params.clone(), node.clone(), entry),
                params
            );
        }
    }
}
