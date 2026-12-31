use super::*;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

/// Single-owner source selector for Magpie gateway usage ingestion.
///
/// Built-in [`collector_magpie`] stays active by default until A1, A3, and P3
/// merge to `main` and pass offline parity verification. Switching to
/// [`MagpieUsageSource::Plugin`] atomically disables built-in collection and
/// clears cached `magpie_gateway` records so both collectors never run
/// concurrently.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum MagpieUsageSource {
    /// Built-in `collector_magpie.rs` ingests local Magpie gateway logs.
    Builtin = 0,
    /// External P3 Magpie plugin owns Magpie usage ingestion; built-in
    /// collection and `magpie_gateway` cache aggregation are disabled.
    Plugin = 1,
}

static MAGPIE_USAGE_SOURCE: AtomicU8 = AtomicU8::new(MagpieUsageSource::Builtin as u8);

/// Returns the active single-owner source for Magpie usage ingestion.
pub fn magpie_usage_source() -> MagpieUsageSource {
    match MAGPIE_USAGE_SOURCE.load(Ordering::Acquire) {
        1 => MagpieUsageSource::Plugin,
        _ => MagpieUsageSource::Builtin,
    }
}

/// Reports whether the built-in `collector_magpie` path is currently active.
pub(crate) fn is_builtin_magpie_enabled() -> bool {
    !is_magpie_ledger_disabled()
}

/// Atomically switches the single-owner Magpie usage source and returns the
/// previous mode.
///
/// Acquires `LEDGER_WALK` so the transition cannot overlap an active store walk.
/// Enabling [`MagpieUsageSource::Plugin`] synchronously clears local Magpie
/// price overrides and evicts cached `magpie_gateway` records. Returning to
/// [`MagpieUsageSource::Builtin`] evicts cached `plugin_usage` records and
/// invalidates `walked_at` so the next ordinary query resumes built-in scanning.
pub fn set_magpie_usage_source(source: MagpieUsageSource) -> MagpieUsageSource {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    let prev_raw = MAGPIE_USAGE_SOURCE.swap(source as u8, Ordering::AcqRel);
    let prev = match prev_raw {
        1 => MagpieUsageSource::Plugin,
        _ => MagpieUsageSource::Builtin,
    };
    if source == MagpieUsageSource::Plugin {
        clear_local_magpie_price_cache();
    }
    if let Ok(mut guard) = ledger_cache().write() {
        match source {
            MagpieUsageSource::Plugin => {
                if !guard.magpie_gateway.is_empty() {
                    guard.magpie_gateway.clear();
                    guard.generation = guard.generation.wrapping_add(1).max(1);
                    guard.heat_cache = None;
                    guard.digests.clear();
                    guard.records_weak = std::sync::Weak::new();
                }
            }
            MagpieUsageSource::Builtin => {
                if !guard.plugin_usage.is_empty() {
                    guard.plugin_usage.clear();
                    guard.generation = guard.generation.wrapping_add(1).max(1);
                    guard.heat_cache = None;
                    guard.digests.clear();
                    guard.records_weak = std::sync::Weak::new();
                }
                if prev != MagpieUsageSource::Builtin {
                    guard.walked_at = None;
                }
            }
        }
    }
    prev
}

fn is_enabled_magpie_gateway_plugin(rec: &crate::plugins::InstalledPluginRecord) -> bool {
    rec.enabled
        && crate::plugins::is_gateway_category(&rec.manifest.category)
        && rec.id == "magpie"
        && rec.manifest.id == rec.id
}

/// Pure owner selection helper inspecting installed plugin records.
///
/// Returns [`MagpieUsageSource::Plugin`] when an enabled Magpie `gateway`
/// plugin is present, or [`MagpieUsageSource::Builtin`] otherwise.
pub fn select_magpie_usage_source_from_plugins(
    records: &[crate::plugins::InstalledPluginRecord],
) -> MagpieUsageSource {
    if records.iter().any(is_enabled_magpie_gateway_plugin) {
        MagpieUsageSource::Plugin
    } else {
        MagpieUsageSource::Builtin
    }
}

/// Derives the active [`MagpieUsageSource`] owner from installed/enabled
/// plugins and applies it atomically via [`set_magpie_usage_source`].
pub fn sync_magpie_usage_source_from_plugins(
    records: &[crate::plugins::InstalledPluginRecord],
) -> MagpieUsageSource {
    let target = select_magpie_usage_source_from_plugins(records);
    let _ = set_magpie_usage_source(target);
    target
}

/// Environment variable that disables built-in Magpie ledger scanning
/// (`usage.jsonl`) and local Magpie `settings.json` price overrides when set
/// to a truthy value (`1`, `true`, `yes`, `on`).
pub const MAGPIE_LEDGER_DISABLE_ENV: &str = "AGENTHUB_DISABLE_MAGPIE_LEDGER";

static MAGPIE_LEDGER_DISABLED: AtomicBool = AtomicBool::new(false);

fn env_disables_magpie_ledger() -> bool {
    std::env::var(MAGPIE_LEDGER_DISABLE_ENV)
        .ok()
        .is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

/// Returns `true` when built-in Magpie ledger collection and local price
/// overrides are disabled via either the in-process toggle or
/// `AGENTHUB_DISABLE_MAGPIE_LEDGER`. Default-enabled (`false`) when unset.
pub fn is_magpie_ledger_disabled() -> bool {
    magpie_usage_source() == MagpieUsageSource::Plugin
        || MAGPIE_LEDGER_DISABLED.load(Ordering::Acquire)
        || env_disables_magpie_ledger()
}

/// Sets the in-process host disable gate for built-in Magpie ledger collection
/// and local price overrides.
///
/// Disabling synchronously clears local price overrides and evicts cached
/// Magpie gateway records along with derived digests and heatmaps so ordinary
/// `digest_cached` queries within `LEDGER_TTL` immediately drop stale gateway
/// entries. Re-enabling clears `walked_at` so the next ordinary query re-scans
/// Magpie without requiring a forced refresh.
pub fn set_magpie_ledger_disabled(disabled: bool) {
    let prev = MAGPIE_LEDGER_DISABLED.swap(disabled, Ordering::AcqRel);
    if disabled {
        clear_local_magpie_price_cache();
        evict_magpie_ledger_cache();
    } else if prev {
        invalidate_ledger_walk_ttl();
    }
}

fn evict_magpie_ledger_cache() {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    if let Ok(mut guard) = ledger_cache().write()
        && !guard.magpie_gateway.is_empty()
    {
        guard.magpie_gateway.clear();
        guard.generation = guard.generation.wrapping_add(1).max(1);
        guard.heat_cache = None;
        guard.digests.clear();
        guard.records_weak = std::sync::Weak::new();
    }
}

fn invalidate_ledger_walk_ttl() {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    if let Ok(mut guard) = ledger_cache().write() {
        guard.walked_at = None;
    }
}

type PriceMap = HashMap<String, ModelPrice>;

#[derive(Default)]
pub(crate) struct LocalMagpiePriceCache {
    inner: RwLock<(Option<Instant>, PriceMap)>,
}

impl LocalMagpiePriceCache {
    pub(crate) fn clear(&self) {
        if let Ok(mut guard) = self.inner.write() {
            *guard = (None, HashMap::new());
        }
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.inner
            .read()
            .ok()
            .is_none_or(|g| g.0.is_none() && g.1.is_empty())
    }

    #[cfg(test)]
    pub(crate) fn lookup_in_home(&self, model_name: &str, home: &Path) -> Option<ModelPrice> {
        self.lookup_with_candidates(model_name, || {
            vec![home.join(".config").join("magpie").join("settings.json")]
        })
    }

    pub(crate) fn lookup_with_candidates(
        &self,
        model_name: &str,
        candidates: impl FnOnce() -> Vec<PathBuf>,
    ) -> Option<ModelPrice> {
        if is_magpie_ledger_disabled() {
            let has_cached = self
                .inner
                .read()
                .ok()
                .is_some_and(|g| g.0.is_some() || !g.1.is_empty());
            if has_cached {
                self.clear();
            }
            return None;
        }
        let stale = self
            .inner
            .read()
            .ok()
            .is_none_or(|g| g.0.is_none_or(|ts| ts.elapsed().as_secs() >= 60));
        if stale && let Ok(mut guard) = self.inner.write() {
            if is_magpie_ledger_disabled() {
                *guard = (None, HashMap::new());
                return None;
            }
            let map = load_local_magpie_prices(&candidates());
            *guard = (Some(Instant::now()), map);
        }
        let guard = self.inner.read().ok()?;
        if guard.1.is_empty() {
            return None;
        }
        let full = normalize_usage_model_name(model_name).to_ascii_lowercase();
        let bare = bare_model_key(model_name);
        guard.1.get(&full).or_else(|| guard.1.get(&bare)).copied()
    }
}

pub(crate) fn local_magpie_price_cache() -> &'static LocalMagpiePriceCache {
    static CACHE: OnceLock<LocalMagpiePriceCache> = OnceLock::new();
    CACHE.get_or_init(LocalMagpiePriceCache::default)
}

pub(crate) fn clear_local_magpie_price_cache() {
    local_magpie_price_cache().clear();
}

pub(crate) fn bare_model_key(raw: &str) -> String {
    let norm = normalize_usage_model_name(raw).to_ascii_lowercase();
    norm.rsplit('/').next().unwrap_or(&norm).trim().to_owned()
}

fn load_local_magpie_prices(candidates: &[PathBuf]) -> PriceMap {
    let mut map = HashMap::new();
    for p in candidates {
        if let Ok(raw) = fs::read_to_string(p)
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
            && let Some(prices) = val.get("modelPrices").and_then(|v| v.as_object())
        {
            for (k, v) in prices {
                let Some(input) = v.get("input").and_then(|x| x.as_f64()) else {
                    continue;
                };
                let Some(output) = v.get("output").and_then(|x| x.as_f64()) else {
                    continue;
                };
                let cache_read = v.get("cache_read").and_then(|x| x.as_f64()).unwrap_or(0.0);
                let cache_write = v.get("cache_write").and_then(|x| x.as_f64()).unwrap_or(0.0);
                let tier = v
                    .get("tiers")
                    .and_then(|x| x.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|t| {
                        let above = t.get("above").and_then(|x| x.as_u64())?;
                        Some(RateTier {
                            above,
                            input: t.get("input").and_then(|x| x.as_f64()).unwrap_or(input),
                            output: t.get("output").and_then(|x| x.as_f64()).unwrap_or(output),
                            cache_read: t
                                .get("cache_read")
                                .and_then(|x| x.as_f64())
                                .unwrap_or(cache_read),
                            cache_write: t
                                .get("cache_write")
                                .and_then(|x| x.as_f64())
                                .unwrap_or(cache_write),
                        })
                    });
                let mp = ModelPrice {
                    input,
                    output,
                    cache_read,
                    cache_write,
                    tier,
                };
                let key_norm = k.trim().to_ascii_lowercase();
                map.insert(key_norm.clone(), mp);
                if let Some(stripped) = key_norm.strip_prefix("*/") {
                    map.insert(stripped.to_owned(), mp);
                }
            }
            break;
        }
    }
    map
}

/// Optional local Magpie `settings.json` `modelPrices` override cache so when
/// Magpie runs on the same machine, custom user rates take precedence.
pub(crate) fn lookup_local_magpie_price(model_name: &str) -> Option<ModelPrice> {
    local_magpie_price_cache().lookup_with_candidates(model_name, || {
        let Some(home) = home_dir() else {
            return Vec::new();
        };
        #[cfg_attr(not(windows), allow(unused_mut))]
        let mut candidates = vec![home.join(".config").join("magpie").join("settings.json")];
        #[cfg(windows)]
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            candidates.push(PathBuf::from(appdata).join("magpie").join("settings.json"));
        }
        candidates
    })
}

/// Reads Magpie's own gateway request log (`~/.config/magpie/usage.jsonl` or
/// `%APPDATA%/magpie/usage.jsonl`) so requests proxied through Magpie (including
/// SSH remote sessions, custom Gemini 4 routes, or Antigravity) are captured
/// with the exact model that answered (port of Magpie's `internal/usage/usage.go`).
pub(crate) fn update_magpie_gateway_calls(home: &Path, routed: &HashMap<String, String>) -> bool {
    if is_magpie_ledger_disabled() {
        let had_cached = ledger_cache()
            .read()
            .is_ok_and(|g| !g.magpie_gateway.is_empty());
        if !had_cached {
            return false;
        }
        if let Ok(mut guard) = ledger_cache().write() {
            let evicted = !guard.magpie_gateway.is_empty();
            guard.magpie_gateway.clear();
            return evicted;
        }
        return false;
    }

    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        if p.is_file() {
            let canon = dunce::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if seen.insert(canon) {
                paths.push(p);
            }
        }
    };
    push(home.join(".config").join("magpie").join("usage.jsonl"));
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        push(PathBuf::from(xdg).join("magpie").join("usage.jsonl"));
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            push(PathBuf::from(appdata).join("magpie").join("usage.jsonl"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            push(PathBuf::from(local).join("magpie").join("usage.jsonl"));
        }
    }

    if paths.is_empty()
        && ledger_cache()
            .read()
            .is_ok_and(|g| g.magpie_gateway.is_empty())
    {
        return false;
    }

    let mut file_marks = Vec::with_capacity(paths.len());
    for path in paths {
        if let Some((len, modified_ms)) = live_file_mark(&path) {
            file_marks.push((path, FileMark { len, modified_ms }));
        }
    }

    if let Ok(guard) = ledger_cache().read()
        && guard.walked_at.is_some()
        && guard.magpie_gateway.len() == file_marks.len()
        && file_marks.iter().all(|(p, mark)| {
            guard
                .magpie_gateway
                .get(p)
                .is_some_and(|(old, _)| old == mark)
        })
    {
        return false;
    }

    let Ok(mut guard) = ledger_cache().write() else {
        return false;
    };
    let mark_set: HashSet<&Path> = file_marks.iter().map(|(p, _)| p.as_path()).collect();
    let mut any_changed = guard.magpie_gateway.len() != file_marks.len();
    guard
        .magpie_gateway
        .retain(|p, _| mark_set.contains(p.as_path()));

    for (path, mark) in file_marks {
        if let Some((old_mark, _)) = guard.magpie_gateway.get(&path) {
            if *old_mark == mark {
                continue;
            }
        }
        let records = read_magpie_usage_log(&path, routed);
        guard.magpie_gateway.insert(path, (mark, records));
        any_changed = true;
    }
    any_changed
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct MagpieUsageLine<'a> {
    rejected: crate::collectors::JsonOptBool,
    handed_on: crate::collectors::JsonOptBool,
    #[serde(borrow)]
    t: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    agent: crate::collectors::JsonOptStr<'a>,
    status: crate::collectors::JsonOptI64,
    #[serde(borrow)]
    err_type: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    err: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    served: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    model: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    req: crate::collectors::JsonOptStr<'a>,
    #[serde(rename = "in")]
    input: crate::collectors::JsonOptU64,
    out: crate::collectors::JsonOptU64,
    cache_read: crate::collectors::JsonOptU64,
    cache_write: crate::collectors::JsonOptU64,
    ms: crate::collectors::JsonOptU64,
    ttft_ms: crate::collectors::JsonOptU64,
    #[serde(borrow)]
    session: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    native_session: crate::collectors::JsonOptStr<'a>,
    #[serde(borrow)]
    provider: crate::collectors::JsonOptStr<'a>,
}

pub(crate) fn normalize_magpie_agent_id(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude_code" | "claude-code" => "claude_code",
        "claude-desktop" | "claude_desktop" => "claude_desktop",
        "codex" => "codex",
        "gemini" | "gemini-cli" | "gemini_cli" => "gemini_cli",
        "agy" | "antigravity" => "antigravity",
        "grok" | "grok_build" => "grok_build",
        "zcode" | "opencode" => "zcode",
        _ => "claude_code",
    }
}

pub(crate) fn read_magpie_usage_log(
    path: &Path,
    routed: &HashMap<String, String>,
) -> Vec<LedgerRecord> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut out = Vec::new();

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
        let Ok(val) = serde_json::from_slice::<MagpieUsageLine>(&line) else {
            continue;
        };
        if val.rejected.0 == Some(true) || val.handed_on.0 == Some(true) {
            continue;
        }
        let Some(t) = val
            .t
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp_millis())
        else {
            continue;
        };
        let agent = normalize_magpie_agent_id(val.agent.as_deref().unwrap_or(""));
        let status = val.status.0.unwrap_or(200);
        let err_str = val
            .err_type
            .as_deref()
            .or(val.err.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let failed = status >= 400 || err_str.is_some();

        let model = normalize_usage_model_name(
            val.served
                .as_deref()
                .or(val.model.as_deref())
                .or(val.req.as_deref())
                .unwrap_or_default(),
        )
        .to_owned();
        if model.is_empty() && !failed {
            continue;
        }
        let input = val.input.0.unwrap_or(0);
        let output = val.out.0.unwrap_or(0);
        let cache_read = val.cache_read.0.unwrap_or(0);
        let cache_write = val.cache_write.0.unwrap_or(0);
        if !failed && input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
            continue;
        }
        let ms = val.ms.0.filter(|&m| m > 0);
        let ttft_ms = val.ttft_ms.0.filter(|&v| v > 0);
        let asked = ms.map(|d| t.saturating_sub(d as i64)).unwrap_or(t);
        let session = val
            .session
            .as_deref()
            .or(val.native_session.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or("gateway")
            .to_owned();
        let provider = val
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "session-unknown")
            .map(intern)
            .unwrap_or_else(|| resolve_provider_label(agent, &model, routed));
        let error = if failed {
            Some(intern(err_str.unwrap_or("http_error")))
        } else {
            None
        };
        out.push(LedgerRecord {
            t,
            asked,
            agent,
            provider,
            model: if failed { intern("") } else { intern(&model) },
            session: intern(&session),
            cwd: intern(""),
            input,
            output,
            cache_read,
            cache_write,
            duration_ms: ms,
            ttft_ms,
            error,
            cost: if failed {
                0.0
            } else {
                calc_cost_split(&model, input, output, cache_read, cache_write)
            },
            retried: false,
            recovered: false,
        });
    }
    out
}

pub(crate) const GATEWAY_DEDUP_WINDOW_MS: i64 = 15_000;

/// Filters Magpie gateway candidates against in-memory `local_records` by
/// `(agent, input, output, cache_read)` and either matching non-empty session
/// or timestamp within [`GATEWAY_DEDUP_WINDOW_MS`] (port of Magpie's `gatewayMatches`).
///
/// When `dedupe_survivors` is `true`, accepted gateway records are also indexed
/// so duplicate gateway entries suppress subsequent copies in input order.
pub(crate) fn filter_unmatched_gateway_records(
    local_records: &[LedgerRecord],
    gateway_candidates: Vec<LedgerRecord>,
    dedupe_survivors: bool,
) -> Vec<LedgerRecord> {
    if gateway_candidates.is_empty() {
        return Vec::new();
    }
    let mut local_index: HashMap<(&'static str, u64, u64, u64), Vec<(Arc<str>, i64)>> =
        HashMap::with_capacity(local_records.len());
    for local in local_records {
        local_index
            .entry((local.agent, local.input, local.output, local.cache_read))
            .or_default()
            .push((Arc::clone(&local.session), local.t));
    }
    let mut unmatched = Vec::new();
    for gw in gateway_candidates {
        let matched = local_index
            .get(&(gw.agent, gw.input, gw.output, gw.cache_read))
            .is_some_and(|entries| {
                entries.iter().any(|(sess, t)| {
                    (!gw.session.is_empty() && sess.as_ref() == gw.session.as_ref())
                        || t.abs_diff(gw.t) <= GATEWAY_DEDUP_WINDOW_MS as u64
                })
            });
        if !matched {
            if dedupe_survivors {
                local_index
                    .entry((gw.agent, gw.input, gw.output, gw.cache_read))
                    .or_default()
                    .push((Arc::clone(&gw.session), gw.t));
            }
            unmatched.push(gw);
        }
    }
    unmatched
}

/// Removes gateway candidates that match any cold `usage_records` row whose
/// `file_path` is not in `exclude_hot` (which includes hot RAM files and
/// `dirty_db_removals`). Mutates `candidates` only after all queries succeed.
pub(crate) fn filter_gateway_against_cold_db(
    conn: &rusqlite::Connection,
    candidates: &mut Vec<LedgerRecord>,
    exclude_hot: &HashSet<PathBuf>,
) -> rusqlite::Result<()> {
    if candidates.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "SELECT file_path
           FROM usage_records
          WHERE agent = ?1
            AND input = ?2
            AND output = ?3
            AND cache_read = ?4
            AND ((?5 != '' AND session = ?5) OR (t BETWEEN ?6 AND ?7))",
    )?;
    let mut keep = Vec::with_capacity(candidates.len());
    for gw in candidates.iter() {
        let min_t = gw.t.saturating_sub(GATEWAY_DEDUP_WINDOW_MS);
        let max_t = gw.t.saturating_add(GATEWAY_DEDUP_WINDOW_MS);
        let mut rows = stmt.query(rusqlite::params![
            gw.agent,
            gw.input as i64,
            gw.output as i64,
            gw.cache_read as i64,
            gw.session.as_ref(),
            min_t,
            max_t,
        ])?;
        let mut matched = false;
        while let Some(row) = rows.next()? {
            let file_path = row.get::<_, String>(0)?;
            if !exclude_hot.is_empty() && exclude_hot.contains(Path::new(&file_path)) {
                continue;
            }
            matched = true;
            break;
        }
        keep.push(!matched);
    }
    let mut keep_iter = keep.into_iter();
    candidates.retain(|_| keep_iter.next().unwrap_or(false));
    Ok(())
}
