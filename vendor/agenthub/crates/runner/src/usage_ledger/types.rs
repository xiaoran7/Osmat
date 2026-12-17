use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Period {
    Today,
    Days(u32),
    All,
}

impl Period {
    /// The period a query string names; anything else reads as "all".
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.unwrap_or("") {
            "today" => Self::Today,
            "7d" => Self::Days(7),
            "30d" => Self::Days(30),
            _ => Self::All,
        }
    }

    /// The first moment of the period, in milliseconds since the epoch. The
    /// day boundaries are local: "today" means the reader's today.
    pub fn since_ms(self, now_ms: i64) -> i64 {
        match self {
            Self::All => i64::MIN,
            Self::Days(days) => {
                let day = 86_400_000i64;
                let local_offset = local_offset_ms(now_ms);
                let local_now = now_ms + local_offset;
                let start_local = (local_now / day - i64::from(days) + 1) * day;
                start_local - local_offset
            }
            Self::Today => {
                let day = 86_400_000i64;
                let local_offset = local_offset_ms(now_ms);
                let local_now = now_ms + local_offset;
                (local_now / day) * day - local_offset
            }
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Today => "today",
            Self::Days(7) => "7d",
            Self::Days(30) => "30d",
            Self::Days(_) => "all",
            Self::All => "all",
        }
    }
}

/// The machine's UTC offset, read from the clock at `now_ms` rather than from
/// a fixed table: a laptop that travels changes its answer between boots.
pub(crate) fn local_offset_ms(now_ms: i64) -> i64 {
    use chrono::Local;
    let Some(utc) = DateTime::from_timestamp_millis(now_ms) else {
        return 0;
    };
    let local = utc.with_timezone(&Local);
    i64::from(local.offset().local_minus_utc()) * 1000
}

/// Global thread-safe string interner for usage ledger records to eliminate duplicate heap allocations.
static INTERNER: OnceLock<RwLock<HashSet<Arc<str>>>> = OnceLock::new();

/// Interns a string slice into a shared `Arc<str>`.
pub fn intern(s: &str) -> Arc<str> {
    if s.is_empty() {
        static EMPTY: OnceLock<Arc<str>> = OnceLock::new();
        return Arc::clone(EMPTY.get_or_init(|| Arc::from("")));
    }
    let pool = INTERNER.get_or_init(|| RwLock::new(HashSet::new()));
    if let Ok(guard) = pool.read() {
        if let Some(existing) = guard.get(s) {
            return Arc::clone(existing);
        }
    }
    if let Ok(mut guard) = pool.write() {
        if let Some(existing) = guard.get(s) {
            return Arc::clone(existing);
        }
        let arc: Arc<str> = Arc::from(s);
        guard.insert(Arc::clone(&arc));
        arc
    } else {
        Arc::from(s)
    }
}

/// Drops interned strings whose sole remaining reference lives in [`INTERNER`]
/// (`Arc::strong_count == 1`) and shrinks excess bucket capacity.
pub(crate) fn prune_interner() -> usize {
    let Some(pool) = INTERNER.get() else {
        return 0;
    };
    let Ok(mut guard) = pool.write() else {
        return 0;
    };
    let before = guard.len();
    guard.retain(|entry| Arc::strong_count(entry) > 1);
    if guard.capacity() > guard.len().saturating_mul(2).max(64) {
        guard.shrink_to_fit();
    }
    before.saturating_sub(guard.len())
}

pub(crate) fn arc_str_is_empty(s: &Arc<str>) -> bool {
    s.is_empty()
}

pub(crate) fn serialize_arc_str<S>(s: &Arc<str>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    serializer.serialize_str(s)
}

pub(crate) fn serialize_opt_arc_str<S>(
    opt: &Option<Arc<str>>,
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    match opt {
        Some(s) => serializer.serialize_some(&**s),
        None => serializer.serialize_none(),
    }
}

/// One model call as an agent's own file records it.
#[derive(Debug, Clone, Serialize)]
pub struct LedgerRecord {
    /// The call's last write, in milliseconds since the epoch.
    pub t: i64,
    /// The moment the reply was asked for: the last prompt or tool result
    /// before its first line, or the end of the previous reply. It is what
    /// [`LedgerRecord::floor_ms`] measures a whole turn from, so it never
    /// enters the wire — the page reads the floor the daemon computed.
    #[serde(skip)]
    pub asked: i64,
    /// `claude_code`, `claude_desktop`, `codex`, `grok_build`, `zcode`,
    /// `gemini_cli`, `antigravity`.
    pub agent: &'static str,
    /// Upstream provider or configured gateway route (`Anthropic`, `OpenAI`,
    /// `Google`, `xAI`, `ZCode`, or the custom gateway label).
    #[serde(
        skip_serializing_if = "arc_str_is_empty",
        serialize_with = "serialize_arc_str"
    )]
    pub provider: Arc<str>,
    /// The model as the provider answered, e.g. `claude-sonnet-5`.
    #[serde(serialize_with = "serialize_arc_str")]
    pub model: Arc<str>,
    /// The session the call belongs to.
    #[serde(serialize_with = "serialize_arc_str")]
    pub session: Arc<str>,
    /// The workspace the call ran in, when the transcript names one.
    #[serde(
        skip_serializing_if = "arc_str_is_empty",
        serialize_with = "serialize_arc_str"
    )]
    pub cwd: Arc<str>,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// Measured turn duration in milliseconds when bounded within a single turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Measured time-to-first-token in milliseconds (gateway or Antigravity DB).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    /// The API error a failed call was written with (`rate_limit`,
    /// `authentication_failed`, …). Such a call has no tokens and no cost; it
    /// exists so the request list can say a request failed.
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_opt_arc_str"
    )]
    pub error: Option<Arc<str>>,
    /// Pre-computed by the daemon: the page never prices a call itself.
    pub cost: f64,
    /// A successful call that answered a failed one in the same session
    /// shortly before it: the retry, not a failure, is what the list says.
    #[serde(skip_serializing_if = "is_false")]
    pub retried: bool,
    /// A failed call a later try answered. It keeps its error kind, but the
    /// digest counts it as answered rather than failed.
    #[serde(skip_serializing_if = "is_false")]
    pub recovered: bool,
}

pub(crate) fn is_false(v: &bool) -> bool {
    !*v
}

pub(crate) const MAX_TURN_DURATION_MS: i64 = 10 * 60 * 1000;

pub(crate) fn turn_duration_ms(asked: i64, t: i64) -> Option<u64> {
    if asked <= 0 || t <= asked {
        return None;
    }
    let gap = t.saturating_sub(asked);
    (gap <= MAX_TURN_DURATION_MS).then_some(gap as u64)
}

/// Resolves the provider label for a model call from active gateway routes
/// (when routed through a non-official gateway) or model/agent vendor identity.
pub fn resolve_provider_label(
    agent: &str,
    model: &str,
    routed_providers: &HashMap<String, String>,
) -> Arc<str> {
    if let Some(routed) = routed_providers.get(agent).filter(|s| !s.is_empty()) {
        return intern(routed);
    }
    let lower = model.to_ascii_lowercase();
    let name = if lower.starts_with("claude")
        || lower.contains("anthropic")
        || lower.contains("fable")
        || lower.contains("mythos")
    {
        "Anthropic"
    } else if lower.starts_with("gpt-")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
        || lower.contains("codex")
    {
        "OpenAI"
    } else if lower.starts_with("gemini")
        || lower.contains("gemini")
        || lower.contains("gemma")
        || lower.contains("argon")
    {
        "Google"
    } else if lower.starts_with("grok") || lower.contains("grok") {
        "xAI"
    } else if lower.starts_with("deepseek") || lower.contains("deepseek") {
        "DeepSeek"
    } else if lower.starts_with("qwen") || lower.contains("qwen") || lower.contains("qwq") {
        "Qwen"
    } else if lower.starts_with("kimi") || lower.contains("moonshot") {
        "Moonshot"
    } else if lower.starts_with("minimax") || lower.contains("abab") {
        "MiniMax"
    } else if lower.starts_with("glm") || lower.contains("zcode") || lower.contains("zhipu") {
        "ZCode"
    } else {
        match agent {
            "claude_code" | "claude_desktop" => "Anthropic",
            "codex" => "OpenAI",
            "gemini_cli" | "antigravity" => "Google",
            "grok_build" => "xAI",
            "zcode" | "opencode" => "ZCode",
            _ => "Other",
        }
    };
    intern(name)
}

pub(crate) fn active_routed_providers() -> HashMap<String, String> {
    let mut map = HashMap::new();
    for summary in crate::claude_gateway::discover_all_client_route_summaries() {
        if summary.is_routed && !summary.provider_name.trim().is_empty() {
            map.insert(summary.agent_id, summary.provider_name);
        }
    }
    map
}

impl LedgerRecord {
    pub fn total_tokens(&self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    /// What the model was handed: every input token, cached or not.
    pub fn prompt_tokens(&self) -> u64 {
        self.input
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    /// The whole turn a reply read from a transcript file can be timed over:
    /// from the moment it was asked for to its last line, the wait for the
    /// first token included.
    ///
    /// A transcript file has no first-token time. Its message lines each carry
    /// the finished usage, and a message's first line is its first *content
    /// block*, not its first token — the blocks land together, so the span
    /// from the first line to the last says nothing about how long the model
    /// wrote. The only honest timing is the whole turn: magpie's `Row.Floor`.
    /// It is the least the reply wrote at, not its speed, and is told only for
    /// a reply of 1,000 tokens or more over a second or more (a shorter one is
    /// mostly wait, and would read far under its real speed) and no faster
    /// than 10,000 tok/s.
    pub fn floor_ms(&self) -> Option<u64> {
        if self.asked <= 0 || self.asked >= self.t {
            return None;
        }
        let ms: u64 = self.t.saturating_sub(self.asked).try_into().ok()?;
        if self.output < FLOOR_MIN_OUTPUT || ms < FLOOR_MIN_MS {
            return None;
        }
        // output * 1000 <= 10_000 * ms, without overflowing on a huge reply
        if self.output.saturating_mul(1000) > MAX_DECODE_SPEED.saturating_mul(ms) {
            return None;
        }
        Some(ms)
    }

    /// Measured decode window (`duration_ms - ttft_ms`) in ms when both TTFT
    /// and total duration were recorded (matching Magpie's `DecodeWindow`).
    pub fn decode_window_ms(&self) -> Option<u64> {
        if self.error.is_some() || self.output == 0 {
            return None;
        }
        let ttft = self.ttft_ms.filter(|&v| v > 0)?;
        let total = self.duration_ms.filter(|&v| v > ttft)?;
        let window = total - ttft;
        if window < MIN_DECODE_MS
            || self.output.saturating_mul(1000) > MAX_DECODE_SPEED.saturating_mul(window)
        {
            return None;
        }
        Some(window)
    }

    /// Measured TTFT in ms for an answered (non-error) call.
    pub fn measured_ttft_ms(&self) -> Option<u64> {
        if self.error.is_some() {
            return None;
        }
        self.ttft_ms.filter(|&v| v > 0)
    }
}

/// The fastest a real stream writes: 10,000 tokens a second (magpie's
/// `usage.MaxDecodeSpeed`) and shortest measured decode window (100 ms).
pub(crate) const MAX_DECODE_SPEED: u64 = 10_000;
pub(crate) const MIN_DECODE_MS: u64 = 100;
/// The least a whole-turn floor is told for (magpie's `Row.Floor`).
pub(crate) const FLOOR_MIN_OUTPUT: u64 = 1_000;
pub(crate) const FLOOR_MIN_MS: u64 = 1_000;

/// Strips proxy/routing prefixes (`cloud/`, `models/`) and `[1m]` tags so the
/// same underlying model does not split across rows in usage rankings.
pub(crate) fn normalize_usage_model_name(raw: &str) -> &str {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("cloud/") {
        s = rest;
    }
    if let Some(rest) = s.strip_prefix("models/") {
        s = rest;
    }
    s.trim_end_matches("[1m]").trim_end_matches("[1M]").trim()
}

fn has_model_segment(model: &str, seg: &str) -> bool {
    model
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part == seg)
}

/// Optional long-context pricing tier (matching Magpie's `catalog.Tier`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RateTier {
    pub above: u64,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

/// Full per-model price entry in USD per million tokens (aligned with Magpie's
/// `catalog.Price` + `models.json` / `settings.json`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub tier: Option<RateTier>,
}

impl ModelPrice {
    const fn flat(input: f64, output: f64, cache_read: f64, cache_write: f64) -> Self {
        Self {
            input,
            output,
            cache_read,
            cache_write,
            tier: None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    const fn with_tier(
        input: f64,
        output: f64,
        cache_read: f64,
        cache_write: f64,
        above: u64,
        t_in: f64,
        t_out: f64,
        t_cr: f64,
        t_cw: f64,
    ) -> Self {
        Self {
            input,
            output,
            cache_read,
            cache_write,
            tier: Some(RateTier {
                above,
                input: t_in,
                output: t_out,
                cache_read: t_cr,
                cache_write: t_cw,
            }),
        }
    }

    pub fn cost_split(
        self,
        uncached_input: u64,
        output: u64,
        cache_read: u64,
        cache_write: u64,
    ) -> f64 {
        let total_prompt = uncached_input
            .saturating_add(cache_read)
            .saturating_add(cache_write);
        let (in_r, out_r, cr_r, cw_r) = match self.tier {
            Some(t) if total_prompt > t.above => (t.input, t.output, t.cache_read, t.cache_write),
            _ => (self.input, self.output, self.cache_read, self.cache_write),
        };
        (uncached_input as f64 * in_r
            + output as f64 * out_r
            + cache_read as f64 * cr_r
            + cache_write as f64 * cw_r)
            / 1_000_000.0
    }
}

#[cfg(not(test))]
fn bare_model_key(raw: &str) -> String {
    let norm = normalize_usage_model_name(raw).to_ascii_lowercase();
    norm.rsplit('/').next().unwrap_or(&norm).trim().to_owned()
}

/// Optional local Magpie `settings.json` `modelPrices` override cache so when
/// Magpie runs on the same machine, custom user rates take precedence.
#[cfg(not(test))]
fn lookup_local_magpie_price(model_name: &str) -> Option<ModelPrice> {
    use std::time::Instant;
    type PriceMap = HashMap<String, ModelPrice>;
    static CACHE: OnceLock<RwLock<(Option<Instant>, PriceMap)>> = OnceLock::new();
    let cell = CACHE.get_or_init(|| RwLock::new((None, HashMap::new())));
    let stale = cell
        .read()
        .ok()
        .is_none_or(|g| g.0.is_none_or(|ts| ts.elapsed().as_secs() >= 60));
    if stale && let Ok(mut guard) = cell.write() {
        let mut map = HashMap::new();
        if let Some(home) = home_dir() {
            #[cfg_attr(not(windows), allow(unused_mut))]
            let mut candidates = vec![home.join(".config").join("magpie").join("settings.json")];
            #[cfg(windows)]
            if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
                candidates.push(PathBuf::from(appdata).join("magpie").join("settings.json"));
            }
            for p in candidates {
                if let Ok(raw) = fs::read_to_string(&p)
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
                        let cache_read =
                            v.get("cache_read").and_then(|x| x.as_f64()).unwrap_or(0.0);
                        let cache_write =
                            v.get("cache_write").and_then(|x| x.as_f64()).unwrap_or(0.0);
                        let tier = v
                            .get("tiers")
                            .and_then(|x| x.as_array())
                            .and_then(|arr| arr.first())
                            .and_then(|t| {
                                let above = t.get("above").and_then(|x| x.as_u64())?;
                                Some(RateTier {
                                    above,
                                    input: t.get("input").and_then(|x| x.as_f64()).unwrap_or(input),
                                    output: t
                                        .get("output")
                                        .and_then(|x| x.as_f64())
                                        .unwrap_or(output),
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
        }
        *guard = (Some(Instant::now()), map);
    }
    let guard = cell.read().ok()?;
    if guard.1.is_empty() {
        return None;
    }
    let full = normalize_usage_model_name(model_name).to_ascii_lowercase();
    let bare = bare_model_key(model_name);
    guard.1.get(&full).or_else(|| guard.1.get(&bare)).copied()
}

/// Authoritative per-model price aligned with Magpie's `models.json` & `settings.json`.
pub fn price_for(model_name: &str) -> ModelPrice {
    #[cfg(not(test))]
    if let Some(mp) = lookup_local_magpie_price(model_name) {
        return mp;
    }
    let norm = normalize_usage_model_name(model_name).to_ascii_lowercase();
    let m = norm.rsplit('/').next().unwrap_or(&norm);
    if m.contains("fable") || m.contains("mythos") {
        if m.contains("5-1") || m.contains("5.1") {
            return ModelPrice::flat(10.0, 50.0, 0.25, 12.5);
        }
        return ModelPrice::flat(10.0, 50.0, 1.0, 12.5);
    }
    if m.contains("opus") {
        if m.contains("5-5") || m.contains("5.5") {
            return ModelPrice::flat(4.0, 20.0, 0.2, 5.0);
        }
        if m.contains("opus-5")
            || m.contains("opus-4-5")
            || m.contains("opus-4.5")
            || m.contains("opus-4-6")
            || m.contains("opus-4.6")
            || m.contains("opus-4-7")
            || m.contains("opus-4.7")
            || m.contains("opus-4-8")
            || m.contains("opus-4.8")
        {
            return ModelPrice::flat(5.0, 25.0, 0.5, 6.25);
        }
        return ModelPrice::flat(15.0, 75.0, 1.5, 18.75);
    }
    if m.contains("sonnet") {
        if m.contains("5-5") || m.contains("5.5") {
            return ModelPrice::flat(2.0, 10.0, 0.1, 2.5);
        }
        if m.contains("sonnet-5") {
            return ModelPrice::flat(2.0, 10.0, 0.2, 2.5);
        }
        return ModelPrice::flat(3.0, 15.0, 0.3, 3.75);
    }
    if m.contains("haiku") {
        if m.contains("5-5") || m.contains("5.5") {
            return ModelPrice::flat(0.1, 0.5, 0.01, 0.125);
        }
        if m.contains("4-5") || m.contains("4.5") {
            return ModelPrice::flat(1.0, 5.0, 0.1, 1.25);
        }
        return ModelPrice::flat(0.8, 4.0, 0.08, 1.0);
    }
    if m.contains("deepseek") {
        if m.contains("v4-pro") || m.contains("v4.pro") {
            return ModelPrice::flat(0.66, 1.98, 0.022, 0.0);
        }
        if has_model_segment(m, "flash") || m.contains("v4") {
            return ModelPrice::flat(0.15, 0.6, 0.003, 0.0);
        }
        if m.contains("v3.1") || m.contains("v3-1") {
            return ModelPrice::flat(0.55, 1.67, 0.055, 0.0);
        }
        if m.contains("v3.2") || m.contains("v3-2") {
            return ModelPrice::flat(0.28, 0.42, 0.028, 0.0);
        }
        return ModelPrice::flat(0.44, 1.32, 0.014, 0.0);
    }
    if m.contains("gemini") || m.contains("argon") || m.contains("neon") || m.contains("hydrogen") {
        if m.contains("neon") {
            return ModelPrice::flat(3.0, 15.0, 0.15, 0.0);
        }
        if m.contains("hydrogen") {
            return ModelPrice::flat(1.5, 7.5, 0.075, 0.0);
        }
        if m.contains("argon") || m.contains("carbon") {
            return ModelPrice::flat(2.0, 10.0, 0.1, 0.0);
        }
        if m.contains("3.5-flash-lite") || m.contains("3-5-flash-lite") {
            return ModelPrice::flat(0.3, 2.5, 0.03, 0.0);
        }
        if m.contains("3.5-flash") || m.contains("3-5-flash") {
            return ModelPrice::flat(1.5, 9.0, 0.15, 0.0);
        }
        if m.contains("3.6-flash") || m.contains("3.7-flash") || m.contains("3.8-flash") {
            return ModelPrice::flat(0.75, 3.75, 0.075, 0.0);
        }
        if has_model_segment(m, "flash") || has_model_segment(m, "lite") {
            return ModelPrice::flat(0.25, 1.5, 0.025, 0.0);
        }
        return ModelPrice::flat(2.0, 12.0, 0.2, 0.0);
    }
    if m.contains("astra") {
        if m.contains("gpt-6-astra") || m.contains("gpt-6.0-astra") {
            return ModelPrice::with_tier(10.0, 50.0, 1.0, 12.5, 272_000, 20.0, 75.0, 2.0, 25.0);
        }
        return ModelPrice::with_tier(8.0, 40.0, 0.4, 10.0, 272_000, 16.0, 60.0, 0.8, 20.0);
    }
    if m.contains("gpt-6.2-sol") || m.contains("gpt-6.1-sol") || m.contains("codex-business") {
        return ModelPrice::with_tier(2.0, 10.0, 0.1, 2.5, 272_000, 4.0, 15.0, 0.2, 5.0);
    }
    if m.contains("gpt-6-sol") || m.contains("gpt-6.0-sol") {
        return ModelPrice::with_tier(2.0, 10.0, 0.2, 2.5, 272_000, 4.0, 15.0, 0.4, 5.0);
    }
    if m.contains("terra") {
        return ModelPrice::with_tier(1.0, 5.0, 0.05, 1.25, 272_000, 2.0, 7.5, 0.1, 2.5);
    }
    if m.contains("luna") {
        return ModelPrice::with_tier(0.1, 0.5, 0.01, 0.125, 272_000, 0.2, 0.75, 0.02, 0.25);
    }
    if m.contains("gpt-5.6-sol") {
        return ModelPrice::flat(4.0, 20.0, 0.4, 5.0);
    }
    if m.contains("gpt-5-nano") {
        return ModelPrice::flat(0.05, 0.4, 0.005, 0.0);
    }
    if m.contains("gpt-5-mini") {
        return ModelPrice::flat(0.25, 2.0, 0.025, 0.0);
    }
    if m.contains("codex-mini") {
        return ModelPrice::flat(0.75, 3.0, 0.025, 0.0);
    }
    if m.contains("gpt-6") {
        return ModelPrice::with_tier(2.0, 10.0, 0.1, 2.5, 272_000, 4.0, 15.0, 0.2, 5.0);
    }
    if m.contains("gpt-5") || m.contains("codex") {
        return ModelPrice::flat(1.25, 10.0, 0.125, 0.0);
    }
    if m.contains("gpt-4.1-nano") {
        return ModelPrice::flat(0.1, 0.4, 0.025, 0.0);
    }
    if m.contains("gpt-4.1-mini") {
        return ModelPrice::flat(0.4, 1.6, 0.1, 0.0);
    }
    if m.contains("gpt-4.1") {
        return ModelPrice::flat(2.0, 8.0, 0.5, 0.0);
    }
    if m.contains("gpt-4o-mini") {
        return ModelPrice::flat(0.15, 0.6, 0.075, 0.0);
    }
    if m.contains("gpt-4")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.contains("grok")
    {
        return ModelPrice::flat(2.5, 10.0, 0.25, 0.0);
    }
    if m.contains("kimi") {
        if m.contains("k3.1-pro-highspeed") || m.contains("k3-1-pro-highspeed") {
            return ModelPrice::flat(4.0, 20.0, 0.2, 4.0);
        }
        if m.contains("k3.1") || m.contains("k3-1") {
            return ModelPrice::flat(2.0, 10.0, 0.2, 2.0);
        }
        if m.contains("k3") {
            return ModelPrice::flat(3.0, 15.0, 0.3, 3.0);
        }
        return ModelPrice::flat(0.55, 2.2, 0.1, 0.0);
    }
    if m.contains("glm") {
        if m.contains("flashx") {
            return ModelPrice::flat(0.37, 1.25, 0.075, 0.0);
        }
        if has_model_segment(m, "flash") {
            return ModelPrice::flat(0.15, 0.5, 0.03, 0.0);
        }
        if m.contains("5.1") || m.contains("5.2") || m.contains("5.3") {
            return ModelPrice::flat(1.4, 4.4, 0.26, 0.0);
        }
        if m.contains("5-turbo") || m.contains("5v-turbo") {
            return ModelPrice::flat(1.2, 4.0, 0.24, 0.0);
        }
        if m.contains("glm-5") {
            return ModelPrice::flat(1.0, 3.2, 0.2, 0.0);
        }
        return ModelPrice::flat(0.6, 2.2, 0.11, 0.0);
    }
    if m.contains("minimax") {
        if has_model_segment(m, "flash") {
            return ModelPrice::flat(0.15, 0.6, 0.015, 0.0);
        }
        return ModelPrice::flat(0.5, 2.0, 0.05, 0.0);
    }
    if m.contains("qwen") {
        if has_model_segment(m, "flash") || has_model_segment(m, "lite") {
            return ModelPrice::flat(0.25, 1.25, 0.025, 0.0);
        }
        return ModelPrice::flat(0.5, 2.0, 0.05, 0.0);
    }
    if has_model_segment(m, "flash")
        || has_model_segment(m, "mini")
        || has_model_segment(m, "nano")
        || has_model_segment(m, "lite")
    {
        return ModelPrice::flat(0.25, 1.25, 0.025, 0.0);
    }
    ModelPrice::flat(3.0, 15.0, 0.3, 0.0)
}

/// The per-model base rate card: `(input, output, cache_read)` in USD per 1M tokens.
pub fn rates(model_name: &str) -> (f64, f64, f64) {
    let p = price_for(model_name);
    (p.input, p.output, p.cache_read)
}

/// Exact cost computation matching Magpie's `Price.CostSplit`, including
/// `cache_write` billing and long-context pricing tiers.
pub fn calc_cost_split(
    model_name: &str,
    uncached_input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
) -> f64 {
    price_for(model_name).cost_split(uncached_input, output, cache_read, cache_write)
}

/// Backwards-compatible cost helper where `prompt` includes `cache_read`.
pub fn calc_cost(model_name: &str, prompt: u64, completion: u64, cache_read: u64) -> f64 {
    let regular_prompt = prompt.saturating_sub(cache_read);
    calc_cost_split(model_name, regular_prompt, completion, cache_read, 0)
}

/// A rollout or transcript file's live size and modification/change timestamp.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileMark {
    pub(crate) len: u64,
    pub(crate) modified_ms: i64,
}

/// Incremental byte-offset reader state for one `.jsonl` transcript file.
///
/// When an active transcript appends new lines, we seek directly to `offset`
/// and parse only the newly completed lines rather than re-reading the whole
/// file from byte 0. If the file was truncated (`meta.len() < offset`), we
/// reset to byte 0 cleanly.
#[derive(Debug, Clone, Default)]
pub(crate) struct TranscriptState {
    pub(crate) offset: u64,
    /// Last observed file length on disk (may exceed `offset` when an
    /// unterminated trailing line was left unread for the next poll).
    pub(crate) seen_len: u64,
    pub(crate) modified_ms: i64,
    pub(crate) last_user_ms: i64,
    pub(crate) last_assistant_ms: i64,
    pub(crate) requested_model: Option<String>,
    pub(crate) default_agent: &'static str,
    pub(crate) index: HashMap<String, usize>,
    pub(crate) calls: Vec<LedgerRecord>,
    /// True once `index` was cleared on an idle transcript to free key strings.
    pub(crate) index_pruned: bool,
    /// True once this file's immutable calls were spilled to `usage_index.db`.
    pub(crate) cold_archived: bool,
}
