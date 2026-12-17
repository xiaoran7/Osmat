use super::digest_agg::{BucketRankAcc, FastMap, FxBuildHasher, LocalTzCache, merge_rank_acc};
use super::*;

/// What the page's overview needs from the calls of one period: the totals,
/// the series the trend is drawn from, the ranking dimensions, the heatmap's
/// days, the sessions' rows and the request list.
#[derive(Debug, Default, Serialize)]
pub struct LedgerDigest {
    pub period: &'static str,
    /// The first and last days the period covers, as `YYYY-MM-DD` in local
    /// time.
    pub from: String,
    pub to: String,
    /// The heatmap's window: 53 weeks ending today, whatever the period is —
    /// the calendar is about the year, the totals are about the period.
    pub heat_from: String,
    pub heat_to: String,
    pub calls: u64,
    pub sessions: u64,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub tokens: u64,
    pub cost: f64,
    /// Calls that failed and nothing answered.
    pub errors: u64,
    /// Failed calls a later try answered.
    pub recovered: u64,
    /// Calls that answered an earlier failure.
    pub retried: u64,
    /// The period's measured speed and whole-turn floor, summed over every
    /// reply the same way the rankings are (see [`Timing`]).
    #[serde(flatten)]
    pub timing: Timing,
    /// Calls grouped into the period's buckets: hours for a day, days for a
    /// week, weeks for longer spans.
    pub series: Vec<SeriesPoint>,
    /// One entry per ranking dimension: model, model at its agent, agent.
    pub by: Breakdown,
    /// One row per local day with activity, for the heatmap.
    pub heat: Vec<DayPoint>,
    /// One row per session, newest first.
    pub session_rows: Vec<SessionRow>,
    /// The most recent calls, newest first, for the request table.
    pub recent: Vec<LedgerRecord>,
}

#[derive(Debug, Default, Serialize)]
pub struct SeriesPoint {
    /// The bucket's start, in milliseconds since the epoch.
    pub t: i64,
    pub calls: u64,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub tokens: u64,
    pub cost: f64,
    pub errors: u64,
    /// The bucket's own floor, over every reply in it (see [`Timing`]). A
    /// speed is not a share of anything, so the chart draws it as a track
    /// with each model's mark on it.
    #[serde(flatten)]
    pub timing: Timing,
    /// The bucket's calls by each ranking dimension, so the chart can stack
    /// them in the ranking's colours. Only the ids that were active in the
    /// bucket are here; the chart fills the rest with zero.
    pub by: SeriesBy,
}

#[derive(Debug, Default, Serialize)]
pub struct SeriesBy {
    pub model: HashMap<String, Part>,
    pub model_at: HashMap<String, Part>,
    pub agent: HashMap<String, Part>,
    pub provider: HashMap<String, Part>,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct Part {
    pub calls: u64,
    pub tokens: u64,
    pub output: u64,
    pub cost: f64,
    /// The floor of the replies of this part: their output over the whole
    /// turn each was asked in (see [`Timing`]).
    #[serde(flatten)]
    pub timing: Timing,
}

/// The speed a group of replies reads at, as magpie tells it for a file
/// source: one figure, a floor.
///
/// A transcript file never says when an answer began — its first line is the
/// first content block, not the first token — so a reply's speed after its
/// first token cannot be measured from it. What the file does say is when the
/// reply was asked for and when it ended, and the tokens over that whole turn
/// are the least the reply wrote at. A speed is summed, not averaged: the
/// group's output over the group's time. An average of per-reply rates lets
/// one short, fast reply stand for a long, slow one.
#[derive(Debug, Default, Clone, Serialize)]
pub struct Timing {
    pub decode_out: u64,
    pub decode_ms: u64,
    pub decode_n: u64,
    pub ttft_ms: u64,
    pub ttft_n: u64,
    pub floor_out: u64,
    pub floor_ms: u64,
    pub floor_n: u64,
}

impl Timing {
    pub(crate) fn observe(&mut self, record: &LedgerRecord) {
        if let Some(ttft) = record.measured_ttft_ms() {
            self.ttft_ms = self.ttft_ms.saturating_add(ttft);
            self.ttft_n = self.ttft_n.saturating_add(1);
        }
        if let Some(w) = record.decode_window_ms() {
            self.decode_out = self.decode_out.saturating_add(record.output);
            self.decode_ms = self.decode_ms.saturating_add(w);
            self.decode_n = self.decode_n.saturating_add(1);
        } else if let Some(ms) = record.floor_ms() {
            self.floor_out = self.floor_out.saturating_add(record.output);
            self.floor_ms = self.floor_ms.saturating_add(ms);
            self.floor_n = self.floor_n.saturating_add(1);
        }
    }

    #[inline]
    pub(crate) fn merge(&mut self, other: &Timing) {
        self.decode_out = self.decode_out.saturating_add(other.decode_out);
        self.decode_ms = self.decode_ms.saturating_add(other.decode_ms);
        self.decode_n = self.decode_n.saturating_add(other.decode_n);
        self.ttft_ms = self.ttft_ms.saturating_add(other.ttft_ms);
        self.ttft_n = self.ttft_n.saturating_add(other.ttft_n);
        self.floor_out = self.floor_out.saturating_add(other.floor_out);
        self.floor_ms = self.floor_ms.saturating_add(other.floor_ms);
        self.floor_n = self.floor_n.saturating_add(other.floor_n);
    }

    /// Measured decode speed in tokens per second; 0 when none measured.
    pub fn decode_speed(&self) -> f64 {
        if self.decode_ms == 0 {
            0.0
        } else {
            self.decode_out as f64 / (self.decode_ms as f64 / 1000.0)
        }
    }

    /// The least the replies wrote at, in tokens a second; 0 for none timed.
    pub fn floor(&self) -> f64 {
        if self.floor_ms == 0 {
            0.0
        } else {
            self.floor_out as f64 / (self.floor_ms as f64 / 1000.0)
        }
    }
}

#[derive(Debug, Default, Serialize)]
pub struct Breakdown {
    pub model: Vec<RankRow>,
    pub model_at: Vec<RankRow>,
    pub agent: Vec<RankRow>,
    pub provider: Vec<RankRow>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct RankRow {
    pub id: String,
    pub name: String,
    /// The agent of a `model_at` row (`claude_code` and so on).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub agent: String,
    pub calls: u64,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub tokens: u64,
    pub cost: f64,
    pub errors: u64,
    /// The row's speed and floor (see [`Timing`]).
    #[serde(flatten)]
    pub timing: Timing,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct DayPoint {
    /// `YYYY-MM-DD`, local.
    pub date: String,
    pub calls: u64,
    pub tokens: u64,
    pub cost: f64,
    pub errors: u64,
}

/// One session of the period, as the 会话 and 上下文 tabs read it.
#[derive(Debug, Default, Serialize)]
pub struct SessionRow {
    pub id: String,
    /// The agent the session's calls belong to; a session that changed agent
    /// (a transcript resumed in another entrypoint) says so by its latest.
    pub agent: &'static str,
    pub agent_name: &'static str,
    pub cwd: String,
    pub calls: u64,
    pub tokens: u64,
    pub cost: f64,
    pub errors: u64,
    /// The first and last call of the session within the period.
    pub first: i64,
    pub last: i64,
    /// The models the session used, most tokens first.
    pub models: Vec<String>,
    /// The model of the session's latest call.
    pub model: String,
    /// The prompt size of the session's latest successful call: what the
    /// model was handed at the end, i.e. how full the context had grown.
    pub context: u64,
}

/// Aggregates the records of a period.
///
/// `recent_limit` bounds the request table's rows; the series, rankings and
/// heatmap are always computed from every call in the period.
pub fn digest(records: &[LedgerRecord], period: Period, recent_limit: usize) -> LedgerDigest {
    digest_with_heat(records, period, recent_limit, None)
}

pub(crate) fn digest_with_heat(
    records: &[LedgerRecord],
    period: Period,
    recent_limit: usize,
    precomputed_heat: Option<Vec<DayPoint>>,
) -> LedgerDigest {
    let now = chrono::Local::now().timestamp_millis();
    let since = period.since_ms(now);
    let mut tz = LocalTzCache::new(now);

    let mut digest = LedgerDigest {
        period: period.key(),
        ..LedgerDigest::default()
    };
    digest.heat_from = local_day(heat_window_start(now));
    digest.heat_to = local_day(now);

    let bucket = bucket_of(period);
    let mut points: FastMap<i64, SeriesPointAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
    let mut sessions: FastMap<&str, SessionAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
    let empty_routed: HashMap<String, String> = HashMap::new();
    let mut latest_selected_t = now;
    let mut recent: Vec<LedgerRecord> = Vec::with_capacity(recent_limit.min(records.len()));

    for record in records {
        if record.t < since {
            continue;
        }
        if record.t > latest_selected_t {
            latest_selected_t = record.t;
        }
        if recent.len() < recent_limit {
            recent.push(record.clone());
        }
        let failed = record.error.is_some() && !record.recovered;
        digest.calls = digest.calls.saturating_add(1);
        digest.input = digest.input.saturating_add(record.input);
        digest.output = digest.output.saturating_add(record.output);
        digest.cache_read = digest.cache_read.saturating_add(record.cache_read);
        digest.cache_write = digest.cache_write.saturating_add(record.cache_write);
        digest.cost += record.cost;
        if failed {
            digest.errors = digest.errors.saturating_add(1);
        }
        if record.recovered {
            digest.recovered = digest.recovered.saturating_add(1);
        }
        if record.retried {
            digest.retried = digest.retried.saturating_add(1);
        }
        digest.timing.observe(record);

        let prov_fallback = if record.error.is_none() && record.provider.is_empty() {
            Some(resolve_provider_label(
                record.agent,
                &record.model,
                &empty_routed,
            ))
        } else {
            None
        };
        let prov_str: &str = match &prov_fallback {
            Some(arc) => arc.as_ref(),
            None => record.provider.as_ref(),
        };

        let at = bucket_start_with_offset(record.t, bucket, tz.offset_ms(record.t));
        let point = points.entry(at).or_insert_with(|| SeriesPointAgg {
            t: at,
            ..SeriesPointAgg::default()
        });
        accumulate_agg(point, record, prov_str);

        sessions
            .entry(record.session.as_ref())
            .or_insert_with(|| SessionAgg {
                id: record.session.as_ref(),
                first: record.t,
                ..SessionAgg::default()
            })
            .observe(record, failed);
    }

    digest.from = local_day(since.max(0));
    digest.to = local_day(latest_selected_t);
    digest.sessions = sessions.len() as u64;
    digest.tokens = digest
        .input
        .saturating_add(digest.output)
        .saturating_add(digest.cache_read)
        .saturating_add(digest.cache_write);
    digest.cost = round_money(digest.cost);

    // Roll up global rankings from the ~10-60 series buckets instead of hashing
    // every single record a second time inside the hot loop.
    let mut models: FastMap<&str, RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut model_at: FastMap<(&str, &'static str), RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut agents: FastMap<&'static str, RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut providers: FastMap<String, RankRow> = FastMap::with_hasher(FxBuildHasher);

    let mut point_list: Vec<SeriesPointAgg<'_>> = points.into_values().collect();
    point_list.sort_unstable_by_key(|p| p.t);
    let mut series_out = Vec::with_capacity(point_list.len());
    for agg in point_list {
        for (m, acc) in &agg.by_model {
            merge_rank_acc(
                models.entry(*m).or_insert_with(|| RankRow {
                    id: (*m).to_owned(),
                    name: (*m).to_owned(),
                    ..RankRow::default()
                }),
                acc,
            );
        }
        for ((m, a), acc) in &agg.by_model_at {
            merge_rank_acc(
                model_at.entry((*m, *a)).or_insert_with(|| RankRow {
                    id: format!("{m}@{a}"),
                    name: (*m).to_owned(),
                    agent: (*a).to_owned(),
                    ..RankRow::default()
                }),
                acc,
            );
        }
        for (a, acc) in &agg.by_agent {
            merge_rank_acc(
                agents.entry(*a).or_insert_with(|| RankRow {
                    id: (*a).to_owned(),
                    name: agent_label(a).to_owned(),
                    agent: (*a).to_owned(),
                    ..RankRow::default()
                }),
                acc,
            );
        }
        for (p, acc) in &agg.by_provider {
            if let Some(row) = providers.get_mut(p.as_str()) {
                merge_rank_acc(row, acc);
            } else {
                let mut row = RankRow {
                    id: p.clone(),
                    name: p.clone(),
                    ..RankRow::default()
                };
                merge_rank_acc(&mut row, acc);
                providers.insert(p.clone(), row);
            }
        }
        series_out.push(SeriesPoint::from(agg));
    }
    digest.series = series_out;
    digest.heat =
        precomputed_heat.unwrap_or_else(|| build_heat_days_with_tz(records, now, &mut tz));

    let sorted = |mut rows: Vec<RankRow>| {
        rows.sort_by(|a, b| {
            b.tokens
                .cmp(&a.tokens)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.agent.cmp(&b.agent))
        });
        rows
    };
    digest.by.model = sorted(models.into_values().collect());
    digest.by.model_at = sorted(model_at.into_values().collect());
    digest.by.agent = sorted(agents.into_values().collect());
    digest.by.provider = sorted(providers.into_values().collect());

    let mut session_rows: Vec<SessionRow> = sessions.into_values().map(SessionRow::from).collect();
    session_rows.sort_by(|a, b| b.last.cmp(&a.last).then_with(|| a.id.cmp(&b.id)));
    session_rows.truncate(SESSION_ROW_LIMIT);
    digest.session_rows = session_rows;

    digest.recent = recent;
    digest
}

/// The most session rows the page is given; the list is a reading list, not
/// the store's index.
const SESSION_ROW_LIMIT: usize = 300;

#[derive(Debug, Default)]
struct SessionAgg<'a> {
    id: &'a str,
    agent: &'static str,
    cwd: &'a str,
    calls: u64,
    tokens: u64,
    cost: f64,
    errors: u64,
    first: i64,
    last: i64,
    latest_t: i64,
    model: &'a str,
    context: u64,
    models: Vec<(&'a str, u64)>,
}

impl<'a> SessionAgg<'a> {
    fn observe(&mut self, record: &'a LedgerRecord, failed: bool) {
        if self.agent.is_empty() {
            self.agent = record.agent;
        }
        if self.cwd.is_empty() && !record.cwd.is_empty() {
            self.cwd = record.cwd.as_ref();
        }
        self.calls = self.calls.saturating_add(1);
        let total = record.total_tokens();
        self.tokens = self.tokens.saturating_add(total);
        self.cost += record.cost;
        if failed {
            self.errors = self.errors.saturating_add(1);
        }
        self.first = self.first.min(record.t);
        self.last = self.last.max(record.t);
        if record.error.is_none() && record.t >= self.latest_t {
            self.latest_t = record.t;
            self.agent = record.agent;
            self.model = record.model.as_ref();
            self.context = record.prompt_tokens();
        }
        if record.error.is_none() && !record.model.is_empty() {
            let m = record.model.as_ref();
            if let Some(entry) = self.models.iter_mut().find(|(k, _)| *k == m) {
                entry.1 = entry.1.saturating_add(total);
            } else {
                self.models.push((m, total));
            }
        }
    }
}

impl From<SessionAgg<'_>> for SessionRow {
    fn from(mut agg: SessionAgg<'_>) -> Self {
        let models = &mut agg.models;
        models.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
        SessionRow {
            id: agg.id.to_owned(),
            agent: agg.agent,
            agent_name: agent_label(agg.agent),
            cwd: agg.cwd.to_owned(),
            calls: agg.calls,
            tokens: agg.tokens,
            cost: round_money(agg.cost),
            errors: agg.errors,
            first: agg.first,
            last: agg.last,
            models: models
                .iter()
                .take(3)
                .map(|(m, _)| (*m).to_owned())
                .collect(),
            model: agg.model.to_owned(),
            context: agg.context,
        }
    }
}

#[derive(Default)]
struct SeriesPointAgg<'a> {
    t: i64,
    calls: u64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    tokens: u64,
    cost: f64,
    errors: u64,
    timing: Timing,
    by_model: FastMap<&'a str, BucketRankAcc>,
    by_model_at: FastMap<(&'a str, &'static str), BucketRankAcc>,
    by_agent: FastMap<&'static str, BucketRankAcc>,
    by_provider: FastMap<String, BucketRankAcc>,
}

impl From<SeriesPointAgg<'_>> for SeriesPoint {
    fn from(agg: SeriesPointAgg<'_>) -> Self {
        SeriesPoint {
            t: agg.t,
            calls: agg.calls,
            input: agg.input,
            output: agg.output,
            cache_read: agg.cache_read,
            cache_write: agg.cache_write,
            tokens: agg.tokens,
            cost: agg.cost,
            errors: agg.errors,
            timing: agg.timing,
            by: SeriesBy {
                model: agg
                    .by_model
                    .into_iter()
                    .map(|(k, v)| (k.to_owned(), v.to_part()))
                    .collect(),
                model_at: agg
                    .by_model_at
                    .into_iter()
                    .map(|((m, a), v)| (format!("{m}@{a}"), v.to_part()))
                    .collect(),
                agent: agg
                    .by_agent
                    .into_iter()
                    .map(|(k, v)| (k.to_owned(), v.to_part()))
                    .collect(),
                provider: agg
                    .by_provider
                    .into_iter()
                    .map(|(k, v)| (k, v.to_part()))
                    .collect(),
            },
        }
    }
}

fn accumulate_agg<'a>(point: &mut SeriesPointAgg<'a>, record: &'a LedgerRecord, prov_str: &str) {
    point.calls = point.calls.saturating_add(1);
    point.input = point.input.saturating_add(record.input);
    point.output = point.output.saturating_add(record.output);
    point.cache_read = point.cache_read.saturating_add(record.cache_read);
    point.cache_write = point.cache_write.saturating_add(record.cache_write);
    point.tokens = point.tokens.saturating_add(record.total_tokens());
    point.cost += record.cost;
    if record.error.is_some() && !record.recovered {
        point.errors = point.errors.saturating_add(1);
    }
    point.timing.observe(record);
    if record.error.is_none() {
        let model_str = record.model.as_ref();
        point.by_model.entry(model_str).or_default().observe(record);
        point
            .by_model_at
            .entry((model_str, record.agent))
            .or_default()
            .observe(record);
        point
            .by_agent
            .entry(record.agent)
            .or_default()
            .observe(record);
        if let Some(p) = point.by_provider.get_mut(prov_str) {
            p.observe(record);
        } else {
            let mut p = BucketRankAcc::default();
            p.observe(record);
            point.by_provider.insert(prov_str.to_owned(), p);
        }
    }
}

fn build_heat_days_with_tz(
    records: &[LedgerRecord],
    now: i64,
    tz: &mut LocalTzCache,
) -> Vec<DayPoint> {
    const DAY_MS: i64 = 86_400_000;
    let heat_since = heat_window_start(now);
    let heat_since_day_idx = (heat_since + tz.offset_ms(heat_since)).div_euclid(DAY_MS);
    let rough_floor = heat_since.saturating_sub(DAY_MS);

    #[derive(Default, Clone, Copy)]
    struct DayBucket {
        calls: u64,
        tokens: u64,
        cost: f64,
        errors: u64,
    }

    // 53 weeks = 371 days; keep extra headroom for clock skew / future dates.
    let mut fast_days = vec![DayBucket::default(); 400];
    let mut overflow: std::collections::BTreeMap<i64, DayBucket> = Default::default();
    for record in records {
        if record.t < rough_floor {
            continue;
        }
        let day_idx = (record.t + tz.offset_ms(record.t)).div_euclid(DAY_MS);
        if day_idx < heat_since_day_idx {
            continue;
        }
        let failed = record.error.is_some() && !record.recovered;
        let offset = (day_idx - heat_since_day_idx) as usize;
        let bucket = if offset < fast_days.len() {
            &mut fast_days[offset]
        } else {
            overflow.entry(day_idx).or_default()
        };
        bucket.calls = bucket.calls.saturating_add(1);
        bucket.tokens = bucket.tokens.saturating_add(record.total_tokens());
        bucket.cost += record.cost;
        if failed {
            bucket.errors = bucket.errors.saturating_add(1);
        }
    }

    let format_day_idx = |day_idx: i64| -> String {
        chrono::DateTime::from_timestamp_millis(day_idx * DAY_MS)
            .map(|d| d.format("%Y-%m-%d").to_string())
            .unwrap_or_default()
    };

    let mut out = Vec::new();
    for (offset, b) in fast_days.into_iter().enumerate() {
        if b.calls > 0 {
            out.push(DayPoint {
                date: format_day_idx(heat_since_day_idx + offset as i64),
                calls: b.calls,
                tokens: b.tokens,
                cost: b.cost,
                errors: b.errors,
            });
        }
    }
    for (day_idx, b) in overflow {
        out.push(DayPoint {
            date: format_day_idx(day_idx),
            calls: b.calls,
            tokens: b.tokens,
            cost: b.cost,
            errors: b.errors,
        });
    }
    out
}

/// The heatmap's first day: 53 weeks back, Monday-first, so the grid is whole.
pub(crate) fn heat_window_start(now: i64) -> i64 {
    let day = 86_400_000i64;
    let offset = local_offset_ms(now);
    let local = now + offset;
    let day_index = local.div_euclid(day);
    let monday_index = day_index - (day_index + 3).rem_euclid(7);
    (monday_index - 52 * 7) * day - offset
}

pub(crate) fn round_money(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// The agent ids the console shows, with the names it shows them under.
pub fn agent_label(agent: &str) -> &'static str {
    match agent {
        "claude_code" => "Coding Assistant",
        "claude_desktop" => "Claude Desktop",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "deepseek_harness" => "DeepSeek Harness",
        "zcode" => "ZCode",
        "grok_build" => "Grok",
        "gemini_cli" => "Gemini CLI",
        _ => "Plugin Agent",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Bucket {
    Hour,
    Day,
    Week,
}

pub(crate) fn bucket_of(period: Period) -> Bucket {
    match period {
        Period::Today => Bucket::Hour,
        Period::Days(days) if days <= 31 => Bucket::Day,
        _ => Bucket::Week,
    }
}

#[cfg(test)]
pub(crate) fn bucket_start(t: i64, bucket: Bucket) -> i64 {
    bucket_start_with_offset(t, bucket, local_offset_ms(t))
}

#[inline]
pub(crate) fn bucket_start_with_offset(t: i64, bucket: Bucket, offset: i64) -> i64 {
    let day = 86_400_000i64;
    let local = t + offset;
    match bucket {
        Bucket::Hour => (local / 3_600_000) * 3_600_000 - offset,
        Bucket::Day => (local / day) * day - offset,
        Bucket::Week => {
            // Monday first, as magpie's heatmap and every weekly chart read
            let day_index = local.div_euclid(day);
            let monday_index = day_index - (day_index + 3).rem_euclid(7);
            monday_index * day - offset
        }
    }
}

pub(crate) fn local_day(t: i64) -> String {
    let offset = local_offset_ms(t);
    chrono::DateTime::from_timestamp_millis(t + offset)
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}
