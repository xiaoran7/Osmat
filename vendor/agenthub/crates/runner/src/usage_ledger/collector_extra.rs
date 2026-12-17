use super::*;

enum ExtraSource {
    AntigravityDb {
        session_id: String,
        fallback_transcript: Option<PathBuf>,
    },
    AntigravityTranscript,
}

fn is_safe_conv_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Incrementally reads Antigravity call records: prefers per-conversation SQLite
/// databases (`~/.gemini/antigravity(-insiders|-cli)/conversations/<id>.db`,
/// carrying exact `created_at` / `viewable_at` / `finished_generating_at` and
/// `cache_write` protobuf fields) and falls back to
/// `brain/<id>/.system_generated/logs/transcript*.jsonl` when no `.db` exists.
pub(crate) fn update_extra_client_calls(home: &Path, routed: &HashMap<String, String>) -> bool {
    let mut candidates: Vec<(PathBuf, ExtraSource)> = Vec::new();
    let ag_roots = [
        (home.join(".gemini").join("antigravity"), ""),
        (
            home.join(".gemini").join("antigravity-insiders"),
            "insiders-",
        ),
        (home.join(".gemini").join("antigravity-cli"), ""),
        (home.join(".antigravity"), ""),
    ];

    for (ag_root, id_prefix) in ag_roots {
        let mut db_ids: HashSet<String> = HashSet::new();
        let conv_dir = ag_root.join("conversations");
        if let Ok(entries) = fs::read_dir(&conv_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                let Some(raw_id) = name.strip_suffix(".db") else {
                    continue;
                };
                if !is_safe_conv_id(raw_id) || !path.is_file() {
                    continue;
                }
                db_ids.insert(raw_id.to_owned());
                let logs = ag_root
                    .join("brain")
                    .join(raw_id)
                    .join(".system_generated")
                    .join("logs");
                let full = logs.join("transcript_full.jsonl");
                let plain = logs.join("transcript.jsonl");
                let fallback_transcript = if full.is_file() {
                    Some(full)
                } else if plain.is_file() {
                    Some(plain)
                } else {
                    None
                };
                let session_id = format!("{id_prefix}{raw_id}");
                candidates.push((
                    path,
                    ExtraSource::AntigravityDb {
                        session_id,
                        fallback_transcript,
                    },
                ));
            }
        }

        let brain = ag_root.join("brain");
        if let Ok(conv_dirs) = fs::read_dir(&brain) {
            for conv in conv_dirs.flatten() {
                if let Some(dir_name) = conv.file_name().to_str()
                    && db_ids.contains(dir_name)
                {
                    continue;
                }
                let logs_dir = conv.path().join(".system_generated").join("logs");
                let full = logs_dir.join("transcript_full.jsonl");
                let plain = logs_dir.join("transcript.jsonl");
                if full.is_file() {
                    candidates.push((full, ExtraSource::AntigravityTranscript));
                } else if plain.is_file() {
                    candidates.push((plain, ExtraSource::AntigravityTranscript));
                }
            }
        }
    }

    let mut file_marks = Vec::with_capacity(candidates.len());
    for (path, source) in candidates {
        let mark = match &source {
            ExtraSource::AntigravityDb { .. } => live_sqlite_file_mark(&path),
            ExtraSource::AntigravityTranscript => {
                live_file_mark(&path).map(|(len, modified_ms)| FileMark { len, modified_ms })
            }
        };
        if let Some(mark) = mark {
            file_marks.push((path, source, mark));
        }
    }

    if let Ok(guard) = ledger_cache().read()
        && guard.walked_at.is_some()
        && guard.other_files.len() == file_marks.len()
        && file_marks
            .iter()
            .all(|(p, _, mark)| guard.other_files.get(p).is_some_and(|(old, _)| old == mark))
    {
        return false;
    }

    let Ok(mut guard) = ledger_cache().write() else {
        return false;
    };
    let mark_set: HashSet<&Path> = file_marks.iter().map(|(p, ..)| p.as_path()).collect();
    let mut any_changed = guard.other_files.len() != file_marks.len();
    guard
        .other_files
        .retain(|p, _| mark_set.contains(p.as_path()));
    any_changed |= guard.remove_missing_cold_paths("other", &mark_set);

    let mut ag_db_cwds: Option<HashMap<String, String>> = None;
    for (path, source, mark) in file_marks {
        if let Some((old_mark, _)) = guard.other_files.get(&path)
            && *old_mark == mark
        {
            continue;
        }
        if !guard.other_files.contains_key(&path)
            && guard.cold_manifest.get(&path).is_some_and(|m| {
                m.source == "other" && m.file_len == mark.len && m.modified_ms == mark.modified_ms
            })
        {
            guard.other_files.insert(path, (mark, Vec::new()));
            any_changed = true;
            continue;
        }
        guard.mark_cold_path_dirty(&path);
        let cwds = ag_db_cwds.get_or_insert_with(|| load_antigravity_workspace_cwds(home));
        let records = match source {
            ExtraSource::AntigravityDb {
                session_id,
                fallback_transcript,
            } => read_antigravity_db_calls(&path, &session_id, home, routed, Some(cwds))
                .unwrap_or_else(|| match fallback_transcript {
                    Some(tr) => read_antigravity_calls_with_db(&tr, home, routed, Some(cwds)),
                    None => Vec::new(),
                }),
            ExtraSource::AntigravityTranscript => {
                read_antigravity_calls_with_db(&path, home, routed, Some(cwds))
            }
        };
        guard.other_files.insert(path, (mark, records));
        any_changed = true;
    }
    any_changed
}

fn load_antigravity_workspace_cwds(home: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let projects_map = crate::collectors::antigravity::discover_antigravity_projects_map(home);
    for (ag_root, id_prefix) in [
        (home.join(".gemini").join("antigravity"), ""),
        (
            home.join(".gemini").join("antigravity-insiders"),
            "insiders-",
        ),
        (home.join(".gemini").join("antigravity-cli"), ""),
        (home.join(".antigravity"), ""),
    ] {
        for (id, rec) in
            crate::collectors::antigravity::read_antigravity_db(&ag_root, &projects_map)
        {
            if let Some(ws) = rec.workspace_uri.filter(|s| !s.trim().is_empty()) {
                if !id_prefix.is_empty() {
                    map.entry(format!("{id_prefix}{id}"))
                        .or_insert_with(|| ws.clone());
                }
                map.entry(id).or_insert(ws);
            }
        }
    }
    map
}

#[cfg(test)]
pub(crate) fn read_antigravity_calls(
    path: &Path,
    home: &Path,
    routed: &HashMap<String, String>,
) -> Vec<LedgerRecord> {
    read_antigravity_calls_with_db(path, home, routed, None)
}

pub(crate) fn read_antigravity_calls_with_db(
    path: &Path,
    home: &Path,
    routed: &HashMap<String, String>,
    db_cwds: Option<&HashMap<String, String>>,
) -> Vec<LedgerRecord> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let ag_home = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.parent());
    let session = path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("agy")
        .to_owned();
    #[cfg(not(test))]
    let default_model = crate::collectors::antigravity::query_trajectory_model(&session, 0)
        .unwrap_or_else(|| {
            crate::collectors::antigravity::resolve_antigravity_model_for_home(home, ag_home)
        });
    #[cfg(test)]
    let default_model =
        crate::collectors::antigravity::resolve_antigravity_model_for_home(home, ag_home);

    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut session_cwd = db_cwds
        .and_then(|map| map.get(&session))
        .cloned()
        .unwrap_or_default();
    let mut active_settings_model: Option<String> = None;
    let mut by_step: std::collections::BTreeMap<i64, LedgerRecord> = Default::default();
    loop {
        line.clear();
        if line.capacity() > 512 * 1024 {
            line = Vec::new();
        }
        match read_bounded_ledger_line(&mut reader, &mut line, LEDGER_LINE_LIMIT) {
            Ok((0, _, _)) => break,
            Ok((_, _, true)) => continue,
            Ok(_) => {}
            Err(_) => break,
        }
        if line.is_empty() {
            continue;
        }
        let need_cwd = session_cwd.is_empty();
        let has_model_switch = contains(&line, b"Model Selection");
        let maybe_model_call =
            contains(&line, b"\"output_tokens\"") && contains(&line, b"\"MODEL\"");
        if !need_cwd && !has_model_switch && !maybe_model_call {
            continue;
        }
        let seed = crate::collectors::antigravity::AntigravityLineSeed {
            need_cwd,
            need_title: false,
        };
        let mut de = serde_json::Deserializer::from_slice(&line);
        let Ok(parsed) = serde::de::DeserializeSeed::deserialize(seed, &mut de) else {
            continue;
        };
        if let Some(sm) = parsed.settings_model {
            active_settings_model = Some(sm);
        }
        if session_cwd.is_empty()
            && let Some(found) = parsed.cwd_from_tools.or(parsed.cwd_from_content)
        {
            session_cwd = found;
        }
        if !maybe_model_call || parsed.source.as_deref() != Some("MODEL") {
            continue;
        }
        let Some(step) = parsed.step_index else {
            continue;
        };
        let Some(ts) = parsed
            .created_at
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp_millis())
        else {
            continue;
        };
        let input = parsed.input_tokens;
        let output = parsed.output_tokens;
        let cache_read = parsed.cache_read_tokens;
        if input == 0 && output == 0 && cache_read == 0 {
            continue;
        }
        let model = parsed
            .model
            .as_deref()
            .or(parsed.model_version.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(active_settings_model.as_deref())
            .unwrap_or(&default_model)
            .to_owned();
        let provider = resolve_provider_label("antigravity", &model, routed);
        by_step.insert(
            step,
            LedgerRecord {
                t: ts,
                asked: ts,
                agent: "antigravity",
                provider,
                model: intern(&model),
                session: intern(&session),
                cwd: intern(&session_cwd),
                input,
                output,
                cache_read,
                cache_write: 0,
                duration_ms: None,
                ttft_ms: None,
                error: None,
                cost: calc_cost_split(&model, input, output, cache_read, 0),
                retried: false,
                recovered: false,
            },
        );
    }
    by_step.into_values().collect()
}
