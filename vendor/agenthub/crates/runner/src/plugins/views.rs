use super::*;

fn clean_opt_string(opt: Option<String>) -> Option<String> {
    opt.and_then(|s| {
        let trimmed = s.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

impl PluginManager {
    pub(super) fn build_plugins_view(
        &self,
        state: PluginStateFile,
        reg_opt: Option<RegistryDocument>,
        reg_url: &str,
        probe_live: bool,
    ) -> Vec<PluginView> {
        let mut by_id: BTreeMap<String, PluginView> = BTreeMap::new();
        let now = Utc::now().to_rfc3339();
        let catalog_source_url = (!reg_url.trim().is_empty()).then(|| reg_url.trim().to_string());

        if let Some(reg) = reg_opt {
            for entry in reg.plugins {
                if validate_plugin_id(&entry.id).is_err()
                    || !is_valid_plugin_category(&entry.category)
                {
                    continue;
                }
                let display_name = entry
                    .display_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&entry.name)
                    .to_string();
                let prefix = entry.effective_session_prefix();
                let session_prefixes = entry.effective_session_prefixes();
                by_id.insert(
                    entry.id.clone(),
                    PluginView {
                        id: entry.id,
                        name: entry.name,
                        display_name,
                        category: entry.category,
                        description: entry.description,
                        version: entry.version,
                        installed_version: None,
                        installed: false,
                        enabled: false,
                        runtime_status: "not_installed".to_string(),
                        error: None,
                        session_prefix: prefix,
                        session_prefixes,
                        aliases: entry.aliases,
                        icon: entry.icon,
                        capabilities: entry.capabilities,
                        available: None,
                        binary_path: None,
                        source_url: catalog_source_url.clone(),
                        min_runner_version: clean_opt_string(entry.min_runner_version),
                        author: clean_opt_string(entry.author),
                        license: clean_opt_string(entry.license),
                        homepage: clean_opt_string(entry.homepage),
                        updated_at: now.clone(),
                    },
                );
            }
        }

        let mut live_meta: HashMap<String, runtime::PluginMetadataSnapshot> = if probe_live {
            let live_targets: Vec<InstalledPluginRecord> = state
                .installed
                .values()
                .filter(|rec| rec.enabled && is_valid_plugin_category(&rec.manifest.category))
                .cloned()
                .collect();
            let snapshots = query_plugins_metadata_batch(&live_targets);
            live_targets
                .into_iter()
                .zip(snapshots)
                .map(|(rec, snap)| (rec.id, snap))
                .collect()
        } else {
            HashMap::new()
        };

        for (id, rec) in state.installed {
            if !is_valid_plugin_category(&rec.manifest.category) {
                by_id.remove(&id);
                continue;
            }
            let meta = if rec.enabled {
                if probe_live {
                    live_meta.remove(&id)
                } else {
                    cached_plugin_metadata(&rec)
                }
            } else {
                None
            };
            let (status, err, available, binary_path) = if !rec.enabled {
                ("disabled".to_string(), None, None, None)
            } else if let Some(ref m) = meta {
                (
                    "ready".to_string(),
                    m.error.clone(),
                    m.available,
                    m.binary_path.clone(),
                )
            } else {
                (
                    if rec.runtime_status.is_empty() {
                        "ready".to_string()
                    } else {
                        rec.runtime_status.clone()
                    },
                    rec.error.clone(),
                    None,
                    None,
                )
            };

            let remote_version = by_id
                .get(&id)
                .map(|v| v.version.clone())
                .unwrap_or_else(|| rec.version.clone());

            by_id.insert(
                id.clone(),
                PluginView {
                    id: rec.id.clone(),
                    name: rec.manifest.name.clone(),
                    display_name: rec.manifest.effective_display_name(),
                    category: rec.manifest.category.clone(),
                    description: rec.manifest.description.clone(),
                    version: remote_version,
                    installed_version: Some(rec.version.clone()),
                    installed: true,
                    enabled: rec.enabled,
                    runtime_status: status,
                    error: err,
                    session_prefix: rec.manifest.effective_session_prefix(),
                    session_prefixes: rec.manifest.effective_session_prefixes(),
                    aliases: rec.manifest.aliases.clone(),
                    icon: rec.manifest.icon.clone(),
                    capabilities: rec.manifest.capabilities.clone(),
                    available,
                    binary_path,
                    source_url: rec.source_url.clone(),
                    min_runner_version: clean_opt_string(rec.manifest.min_runner_version.clone()),
                    author: clean_opt_string(rec.manifest.author.clone()),
                    license: clean_opt_string(rec.manifest.license.clone()),
                    homepage: clean_opt_string(rec.manifest.homepage.clone()),
                    updated_at: rec.installed_at.clone(),
                },
            );
        }

        by_id.into_values().collect()
    }
}
