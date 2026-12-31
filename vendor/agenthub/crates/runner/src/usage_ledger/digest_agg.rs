use std::collections::BTreeMap;

use super::cold_rollup::{ColdHourBucket, ColdSessionSlice};
use super::digest::{
    Breakdown, DayPoint, Part, RankRow, SeriesBy, SeriesPoint, SessionRow, Timing, agent_label,
    heat_window_start, round_money,
};
use super::*;

const DAY_MS: i64 = 86_400_000;

/// The most session rows the page is given; the list is a reading list, not
/// the store's index.
pub(crate) const SESSION_ROW_LIMIT: usize = 300;

#[derive(Default)]
pub(crate) struct FxHasher(u64);

impl std::hash::Hasher for FxHasher {
    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        const K: u64 = 0x517cc1b727220a95;
        while bytes.len() >= 8 {
            let word = u64::from_ne_bytes(bytes[..8].try_into().unwrap());
            self.0 = (self.0.rotate_left(5) ^ word).wrapping_mul(K);
            bytes = &bytes[8..];
        }
        for &b in bytes {
            self.0 = (self.0.rotate_left(5) ^ u64::from(b)).wrapping_mul(K);
        }
    }

    #[inline]
    fn write_i64(&mut self, i: i64) {
        self.0 = (self.0.rotate_left(5) ^ (i as u64)).wrapping_mul(0x517cc1b727220a95);
    }

    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
}

#[derive(Default, Clone, Copy)]
pub(crate) struct FxBuildHasher;

impl std::hash::BuildHasher for FxBuildHasher {
    type Hasher = FxHasher;
    #[inline]
    fn build_hasher(&self) -> FxHasher {
        FxHasher(0)
    }
}

pub(crate) type FastMap<K, V> = HashMap<K, V, FxBuildHasher>;

pub(crate) struct LocalTzCache {
    fixed_offset: Option<i64>,
    hourly: FastMap<i64, i64>,
}

impl LocalTzCache {
    pub(crate) fn new(now_ms: i64) -> Self {
        let o0 = local_offset_ms(now_ms);
        let day = 86_400_000_i64;
        let same = local_offset_ms(now_ms - 90 * day) == o0
            && local_offset_ms(now_ms - 180 * day) == o0
            && local_offset_ms(now_ms - 270 * day) == o0
            && local_offset_ms(now_ms + 90 * day) == o0;
        Self {
            fixed_offset: same.then_some(o0),
            hourly: FastMap::with_hasher(FxBuildHasher),
        }
    }

    #[inline]
    pub(crate) fn offset_ms(&mut self, t: i64) -> i64 {
        if let Some(fixed) = self.fixed_offset {
            return fixed;
        }
        let hour = t.div_euclid(3_600_000);
        *self
            .hourly
            .entry(hour)
            .or_insert_with(|| local_offset_ms(t))
    }
}

#[derive(Default, Clone)]
pub(crate) struct BucketRankAcc {
    pub(crate) calls: u64,
    pub(crate) input: u64,
    pub(crate) output: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write: u64,
    pub(crate) tokens: u64,
    pub(crate) cost: f64,
    pub(crate) errors: u64,
    pub(crate) timing: Timing,
}

impl BucketRankAcc {
    #[inline]
    pub(crate) fn observe(&mut self, record: &LedgerRecord) {
        self.calls = self.calls.saturating_add(1);
        self.input = self.input.saturating_add(record.input);
        self.output = self.output.saturating_add(record.output);
        self.cache_read = self.cache_read.saturating_add(record.cache_read);
        self.cache_write = self.cache_write.saturating_add(record.cache_write);
        self.tokens = self.tokens.saturating_add(record.total_tokens());
        self.cost += record.cost;
        if record.error.is_some() && !record.recovered {
            self.errors = self.errors.saturating_add(1);
        }
        self.timing.observe(record);
    }

    #[inline]
    pub(crate) fn to_part(&self) -> Part {
        Part {
            calls: self.calls,
            tokens: self.tokens,
            output: self.output,
            cost: self.cost,
            timing: self.timing.clone(),
        }
    }
}

#[inline]
pub(crate) fn merge_rank_acc(row: &mut RankRow, acc: &BucketRankAcc) {
    row.calls = row.calls.saturating_add(acc.calls);
    row.input = row.input.saturating_add(acc.input);
    row.output = row.output.saturating_add(acc.output);
    row.cache_read = row.cache_read.saturating_add(acc.cache_read);
    row.cache_write = row.cache_write.saturating_add(acc.cache_write);
    row.tokens = row.tokens.saturating_add(acc.tokens);
    row.cost += acc.cost;
    row.errors = row.errors.saturating_add(acc.errors);
    row.timing.merge(&acc.timing);
}

#[derive(Debug, Default)]
pub(crate) struct SessionAgg<'a> {
    pub(crate) id: &'a str,
    pub(crate) agent: &'static str,
    pub(crate) cwd: &'a str,
    pub(crate) calls: u64,
    pub(crate) tokens: u64,
    pub(crate) cost: f64,
    pub(crate) errors: u64,
    pub(crate) first: i64,
    pub(crate) last: i64,
    pub(crate) latest_t: i64,
    pub(crate) model: &'a str,
    pub(crate) context: u64,
    pub(crate) models: Vec<(&'a str, u64)>,
}

impl<'a> SessionAgg<'a> {
    /// Initializes a session aggregator for both hot and cold records where `latest_t`
    /// starts at `i64::MIN` so pre-epoch or arbitrarily old timestamps are accepted.
    #[inline]
    pub(crate) fn new(id: &'a str, first: i64) -> Self {
        Self {
            id,
            first,
            last: first,
            latest_t: i64::MIN,
            ..Self::default()
        }
    }

    pub(crate) fn observe(&mut self, record: &'a LedgerRecord, failed: bool) {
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

    pub(crate) fn observe_cold(&mut self, slice: &'a ColdSessionSlice) {
        if self.agent.is_empty() {
            self.agent = slice.agent;
        }
        if self.cwd.is_empty() && !slice.cwd.is_empty() {
            self.cwd = slice.cwd.as_ref();
        }
        self.calls = self.calls.saturating_add(slice.calls);
        self.tokens = self.tokens.saturating_add(slice.tokens);
        self.cost += slice.cost;
        self.errors = self.errors.saturating_add(slice.errors);
        self.first = self.first.min(slice.first_t);
        self.last = self.last.max(slice.last_t);
        if slice.latest_t != i64::MIN && slice.latest_t >= self.latest_t {
            self.latest_t = slice.latest_t;
            if !slice.latest_agent.is_empty() {
                self.agent = slice.latest_agent;
            }
            self.model = slice.latest_model.as_ref();
            self.context = slice.latest_context;
        }
        for (m, tok) in &slice.models {
            let ms = m.as_ref();
            if let Some(entry) = self.models.iter_mut().find(|(k, _)| *k == ms) {
                entry.1 = entry.1.saturating_add(*tok);
            } else {
                self.models.push((ms, *tok));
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
pub(crate) struct SeriesPointAgg<'a> {
    pub(crate) t: i64,
    pub(crate) calls: u64,
    pub(crate) input: u64,
    pub(crate) output: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write: u64,
    pub(crate) tokens: u64,
    pub(crate) cost: f64,
    pub(crate) errors: u64,
    pub(crate) timing: Timing,
    pub(crate) by_model: FastMap<&'a str, BucketRankAcc>,
    pub(crate) by_model_at: FastMap<(&'a str, &'static str), BucketRankAcc>,
    pub(crate) by_agent: FastMap<&'static str, BucketRankAcc>,
    pub(crate) by_provider: FastMap<String, BucketRankAcc>,
}

impl<'a> SeriesPointAgg<'a> {
    pub(crate) fn observe_cold_bucket(
        &mut self,
        b: &'a ColdHourBucket,
        empty_routed: &HashMap<String, String>,
    ) {
        self.calls = self.calls.saturating_add(b.calls);
        self.input = self.input.saturating_add(b.input);
        self.output = self.output.saturating_add(b.output);
        self.cache_read = self.cache_read.saturating_add(b.cache_read);
        self.cache_write = self.cache_write.saturating_add(b.cache_write);
        self.tokens = self.tokens.saturating_add(b.total_tokens());
        self.cost += b.cost;
        self.errors = self.errors.saturating_add(b.errors);
        self.timing.merge(&b.timing);

        if !b.has_error {
            let prov_fallback = if b.provider.is_empty() {
                Some(resolve_provider_label(b.agent, &b.model, empty_routed))
            } else {
                None
            };
            let prov_str: &str = match &prov_fallback {
                Some(arc) => arc.as_ref(),
                None => b.provider.as_ref(),
            };
            let m = b.model.as_ref();
            b.observe_acc(self.by_model.entry(m).or_default());
            b.observe_acc(self.by_model_at.entry((m, b.agent)).or_default());
            b.observe_acc(self.by_agent.entry(b.agent).or_default());
            if let Some(p) = self.by_provider.get_mut(prov_str) {
                b.observe_acc(p);
            } else {
                let mut p = BucketRankAcc::default();
                b.observe_acc(&mut p);
                self.by_provider.insert(prov_str.to_owned(), p);
            }
        }
    }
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

pub(crate) fn accumulate_agg<'a>(
    point: &mut SeriesPointAgg<'a>,
    record: &'a LedgerRecord,
    prov_str: &str,
) {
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

/// Folds bucketed `SeriesPointAgg` entries into chronologically sorted
/// `SeriesPoint` rows and globally ranked `Breakdown` dimensions.
pub(crate) fn finalize_series_and_breakdown<'a>(
    points: FastMap<i64, SeriesPointAgg<'a>>,
) -> (Vec<SeriesPoint>, Breakdown) {
    let mut models: FastMap<&'a str, RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut model_at: FastMap<(&'a str, &'static str), RankRow> =
        FastMap::with_hasher(FxBuildHasher);
    let mut agents: FastMap<&'static str, RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut providers: FastMap<String, RankRow> = FastMap::with_hasher(FxBuildHasher);

    let mut point_list: Vec<SeriesPointAgg<'a>> = points.into_values().collect();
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

    let sorted = |mut rows: Vec<RankRow>| {
        rows.sort_by(|a, b| {
            b.tokens
                .cmp(&a.tokens)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.agent.cmp(&b.agent))
        });
        rows
    };
    let breakdown = Breakdown {
        model: sorted(models.into_values().collect()),
        model_at: sorted(model_at.into_values().collect()),
        agent: sorted(agents.into_values().collect()),
        provider: sorted(providers.into_values().collect()),
    };
    (series_out, breakdown)
}

/// Converts aggregated sessions into newest-first `SessionRow` entries capped
/// at `SESSION_ROW_LIMIT`.
pub(crate) fn finalize_session_rows<'a>(
    sessions: FastMap<&'a str, SessionAgg<'a>>,
) -> Vec<SessionRow> {
    let mut session_rows: Vec<SessionRow> = sessions.into_values().map(SessionRow::from).collect();
    session_rows.sort_by(|a, b| b.last.cmp(&a.last).then_with(|| a.id.cmp(&b.id)));
    session_rows.truncate(SESSION_ROW_LIMIT);
    session_rows
}

#[derive(Default, Clone, Copy)]
struct DayBucket {
    calls: u64,
    tokens: u64,
    cost: f64,
    errors: u64,
}

/// Accumulates 53-week local-calendar heatmap activity from hot records and/or
/// cold half-hour buckets.
pub(crate) struct HeatCalendarBuilder {
    heat_since_day_idx: i64,
    rough_floor: i64,
    fast_days: Vec<DayBucket>,
    overflow: BTreeMap<i64, DayBucket>,
}

impl HeatCalendarBuilder {
    pub(crate) fn new(now: i64, tz: &mut LocalTzCache) -> Self {
        let heat_since = heat_window_start(now);
        let heat_since_day_idx = (heat_since + tz.offset_ms(heat_since)).div_euclid(DAY_MS);
        let rough_floor = heat_since.saturating_sub(DAY_MS);
        Self {
            heat_since_day_idx,
            rough_floor,
            // 53 weeks = 371 days; keep extra headroom for clock skew / future dates.
            fast_days: vec![DayBucket::default(); 400],
            overflow: BTreeMap::new(),
        }
    }

    #[inline]
    fn bucket_for(&mut self, t: i64, tz: &mut LocalTzCache) -> Option<&mut DayBucket> {
        if t < self.rough_floor {
            return None;
        }
        let day_idx = (t + tz.offset_ms(t)).div_euclid(DAY_MS);
        if day_idx < self.heat_since_day_idx {
            return None;
        }
        let offset = (day_idx - self.heat_since_day_idx) as usize;
        if offset < self.fast_days.len() {
            Some(&mut self.fast_days[offset])
        } else {
            Some(self.overflow.entry(day_idx).or_default())
        }
    }

    pub(crate) fn observe_hot(&mut self, record: &LedgerRecord, tz: &mut LocalTzCache) {
        let Some(bucket) = self.bucket_for(record.t, tz) else {
            return;
        };
        bucket.calls = bucket.calls.saturating_add(1);
        bucket.tokens = bucket.tokens.saturating_add(record.total_tokens());
        bucket.cost += record.cost;
        if record.error.is_some() && !record.recovered {
            bucket.errors = bucket.errors.saturating_add(1);
        }
    }

    pub(crate) fn observe_cold_bucket(&mut self, b: &ColdHourBucket, tz: &mut LocalTzCache) {
        let Some(bucket) = self.bucket_for(b.half_hour_ms, tz) else {
            return;
        };
        bucket.calls = bucket.calls.saturating_add(b.calls);
        bucket.tokens = bucket.tokens.saturating_add(b.total_tokens());
        bucket.cost += b.cost;
        bucket.errors = bucket.errors.saturating_add(b.errors);
    }

    pub(crate) fn finish(self) -> Vec<DayPoint> {
        let format_day_idx = |day_idx: i64| -> String {
            chrono::DateTime::from_timestamp_millis(day_idx * DAY_MS)
                .map(|d| d.format("%Y-%m-%d").to_string())
                .unwrap_or_default()
        };

        let mut out = Vec::new();
        for (offset, b) in self.fast_days.into_iter().enumerate() {
            if b.calls > 0 {
                out.push(DayPoint {
                    date: format_day_idx(self.heat_since_day_idx + offset as i64),
                    calls: b.calls,
                    tokens: b.tokens,
                    cost: b.cost,
                    errors: b.errors,
                });
            }
        }
        for (day_idx, b) in self.overflow {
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
}
