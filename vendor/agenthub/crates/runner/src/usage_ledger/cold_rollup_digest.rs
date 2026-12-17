//! Sub-millisecond digest aggregation merging hot RAM records with
//! pre-aggregated [`ColdRollupSnapshot`] buckets and session slices.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use super::cold_rollup::{ColdRollupSnapshot, ColdSessionSlice};
use super::digest::{
    Breakdown, DayPoint, LedgerDigest, RankRow, SeriesBy, SeriesPoint, SessionRow, Timing,
    bucket_of, bucket_start_with_offset, heat_window_start, local_day, round_money,
};
use super::digest_agg::{BucketRankAcc, FastMap, FxBuildHasher, LocalTzCache, merge_rank_acc};
use super::*;

const DAY_MS: i64 = 86_400_000;
const SESSION_ROW_LIMIT: usize = 300;

#[derive(Default)]
struct RollupPointAgg<'a> {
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

#[derive(Debug, Default)]
struct RollupSessionAgg<'a> {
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

impl<'a> RollupSessionAgg<'a> {
    fn observe_hot(&mut self, record: &'a LedgerRecord, failed: bool) {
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

    fn observe_cold(&mut self, slice: &'a ColdSessionSlice) {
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

/// Computes a full [`LedgerDigest`] by merging hot RAM records with the
/// pre-aggregated [`ColdRollupSnapshot`] in a single O(|hot| + |cold_buckets|) pass.
pub(crate) fn digest_with_cold_rollup(
    hot_records: &[LedgerRecord],
    cold: Option<&ColdRollupSnapshot>,
    cold_recent: Vec<LedgerRecord>,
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
    let mut points: FastMap<i64, RollupPointAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
    let mut sessions: FastMap<&str, RollupSessionAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
    let empty_routed: HashMap<String, String> = HashMap::new();
    let mut latest_selected_t = now;
    let mut recent: Vec<LedgerRecord> =
        Vec::with_capacity(recent_limit.min(hot_records.len() + cold_recent.len()));

    // 1. Fold hot records
    for record in hot_records {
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
        let point = points.entry(at).or_insert_with(|| RollupPointAgg {
            t: at,
            ..RollupPointAgg::default()
        });
        point.calls = point.calls.saturating_add(1);
        point.input = point.input.saturating_add(record.input);
        point.output = point.output.saturating_add(record.output);
        point.cache_read = point.cache_read.saturating_add(record.cache_read);
        point.cache_write = point.cache_write.saturating_add(record.cache_write);
        point.tokens = point.tokens.saturating_add(record.total_tokens());
        point.cost += record.cost;
        if failed {
            point.errors = point.errors.saturating_add(1);
        }
        point.timing.observe(record);
        if record.error.is_none() {
            let m = record.model.as_ref();
            point.by_model.entry(m).or_default().observe(record);
            point
                .by_model_at
                .entry((m, record.agent))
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
        sessions
            .entry(record.session.as_ref())
            .or_insert_with(|| RollupSessionAgg {
                id: record.session.as_ref(),
                first: record.t,
                latest_t: i64::MIN,
                ..RollupSessionAgg::default()
            })
            .observe_hot(record, failed);
    }

    // 2. Fold pre-aggregated cold buckets & session slices
    if let Some(snap) = cold {
        for b in &snap.buckets {
            if b.half_hour_ms < since {
                continue;
            }
            if b.max_t > latest_selected_t {
                latest_selected_t = b.max_t;
            }
            digest.calls = digest.calls.saturating_add(b.calls);
            digest.input = digest.input.saturating_add(b.input);
            digest.output = digest.output.saturating_add(b.output);
            digest.cache_read = digest.cache_read.saturating_add(b.cache_read);
            digest.cache_write = digest.cache_write.saturating_add(b.cache_write);
            digest.cost += b.cost;
            digest.errors = digest.errors.saturating_add(b.errors);
            digest.recovered = digest.recovered.saturating_add(b.recovered);
            digest.retried = digest.retried.saturating_add(b.retried);
            digest.timing.merge(&b.timing);

            let at = bucket_start_with_offset(b.half_hour_ms, bucket, tz.offset_ms(b.half_hour_ms));
            let point = points.entry(at).or_insert_with(|| RollupPointAgg {
                t: at,
                ..RollupPointAgg::default()
            });
            point.calls = point.calls.saturating_add(b.calls);
            point.input = point.input.saturating_add(b.input);
            point.output = point.output.saturating_add(b.output);
            point.cache_read = point.cache_read.saturating_add(b.cache_read);
            point.cache_write = point.cache_write.saturating_add(b.cache_write);
            point.tokens = point.tokens.saturating_add(b.total_tokens());
            point.cost += b.cost;
            point.errors = point.errors.saturating_add(b.errors);
            point.timing.merge(&b.timing);

            if !b.has_error {
                let prov_fallback = if b.provider.is_empty() {
                    Some(resolve_provider_label(b.agent, &b.model, &empty_routed))
                } else {
                    None
                };
                let prov_str: &str = match &prov_fallback {
                    Some(arc) => arc.as_ref(),
                    None => b.provider.as_ref(),
                };
                let m = b.model.as_ref();
                b.observe_acc(point.by_model.entry(m).or_default());
                b.observe_acc(point.by_model_at.entry((m, b.agent)).or_default());
                b.observe_acc(point.by_agent.entry(b.agent).or_default());
                if let Some(p) = point.by_provider.get_mut(prov_str) {
                    b.observe_acc(p);
                } else {
                    let mut p = BucketRankAcc::default();
                    b.observe_acc(&mut p);
                    point.by_provider.insert(prov_str.to_owned(), p);
                }
            }
        }
        for s in &snap.sessions {
            if s.half_hour_ms < since {
                continue;
            }
            sessions
                .entry(s.session.as_ref())
                .or_insert_with(|| RollupSessionAgg {
                    id: s.session.as_ref(),
                    first: s.first_t,
                    latest_t: i64::MIN,
                    ..RollupSessionAgg::default()
                })
                .observe_cold(s);
        }
    }

    if recent_limit > 0 && !cold_recent.is_empty() {
        recent.extend(cold_recent);
        recent.sort_by_key(|r| std::cmp::Reverse(r.t));
        recent.truncate(recent_limit);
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

    let mut models: FastMap<&str, RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut model_at: FastMap<(&str, &'static str), RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut agents: FastMap<&'static str, RankRow> = FastMap::with_hasher(FxBuildHasher);
    let mut providers: FastMap<String, RankRow> = FastMap::with_hasher(FxBuildHasher);

    let mut point_list: Vec<RollupPointAgg<'_>> = points.into_values().collect();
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
        series_out.push(SeriesPoint {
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
        });
    }
    digest.series = series_out;
    digest.heat =
        precomputed_heat.unwrap_or_else(|| build_heat_with_cold(hot_records, cold, now, &mut tz));

    let sorted = |mut rows: Vec<RankRow>| {
        rows.sort_by(|a, b| {
            b.tokens
                .cmp(&a.tokens)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.agent.cmp(&b.agent))
        });
        rows
    };
    digest.by = Breakdown {
        model: sorted(models.into_values().collect()),
        model_at: sorted(model_at.into_values().collect()),
        agent: sorted(agents.into_values().collect()),
        provider: sorted(providers.into_values().collect()),
    };

    let mut session_rows: Vec<SessionRow> = sessions
        .into_values()
        .map(|mut agg| {
            agg.models
                .sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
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
                models: agg
                    .models
                    .iter()
                    .take(3)
                    .map(|(m, _)| (*m).to_owned())
                    .collect(),
                model: agg.model.to_owned(),
                context: agg.context,
            }
        })
        .collect();
    session_rows.sort_by(|a, b| b.last.cmp(&a.last).then_with(|| a.id.cmp(&b.id)));
    session_rows.truncate(SESSION_ROW_LIMIT);
    digest.session_rows = session_rows;
    digest.recent = recent;
    digest
}

fn build_heat_with_cold(
    hot_records: &[LedgerRecord],
    cold: Option<&ColdRollupSnapshot>,
    now: i64,
    tz: &mut LocalTzCache,
) -> Vec<DayPoint> {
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

    let mut fast_days = vec![DayBucket::default(); 400];
    let mut overflow: BTreeMap<i64, DayBucket> = BTreeMap::new();

    for r in hot_records {
        if r.t < rough_floor {
            continue;
        }
        let day_idx = (r.t + tz.offset_ms(r.t)).div_euclid(DAY_MS);
        if day_idx < heat_since_day_idx {
            continue;
        }
        let offset = (day_idx - heat_since_day_idx) as usize;
        let bucket = if offset < fast_days.len() {
            &mut fast_days[offset]
        } else {
            overflow.entry(day_idx).or_default()
        };
        bucket.calls = bucket.calls.saturating_add(1);
        bucket.tokens = bucket.tokens.saturating_add(r.total_tokens());
        bucket.cost += r.cost;
        if r.error.is_some() && !r.recovered {
            bucket.errors = bucket.errors.saturating_add(1);
        }
    }

    if let Some(snap) = cold {
        for b in &snap.buckets {
            if b.half_hour_ms < rough_floor {
                continue;
            }
            let day_idx = (b.half_hour_ms + tz.offset_ms(b.half_hour_ms)).div_euclid(DAY_MS);
            if day_idx < heat_since_day_idx {
                continue;
            }
            let offset = (day_idx - heat_since_day_idx) as usize;
            let bucket = if offset < fast_days.len() {
                &mut fast_days[offset]
            } else {
                overflow.entry(day_idx).or_default()
            };
            bucket.calls = bucket.calls.saturating_add(b.calls);
            bucket.tokens = bucket.tokens.saturating_add(b.total_tokens());
            bucket.cost += b.cost;
            bucket.errors = bucket.errors.saturating_add(b.errors);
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

pub(crate) fn collect_hot_only_records() -> (Vec<LedgerRecord>, HashSet<PathBuf>, bool) {
    let mut records = Vec::new();
    let mut gateway_candidates = Vec::new();
    let mut exclude_hot = HashSet::new();
    let mut dirty_empty = true;
    if let Ok(guard) = ledger_cache().read() {
        dirty_empty = guard.dirty_db_removals.is_empty();
        exclude_hot.extend(guard.dirty_db_removals.iter().cloned());
        for (path, state) in &guard.files {
            if state.cold_archived {
                continue;
            }
            exclude_hot.insert(path.clone());
            records.extend(state.calls.iter().cloned());
        }
        for (path, (_, history)) in &guard.codex {
            let recs = &history.calls;
            if recs.is_empty() && guard.cold_manifest.contains_key(path) {
                continue;
            }
            exclude_hot.insert(path.clone());
            records.extend(recs.iter().cloned());
        }
        for (path, (_, recs)) in &guard.other_files {
            if recs.is_empty() && guard.cold_manifest.contains_key(path) {
                continue;
            }
            exclude_hot.insert(path.clone());
            records.extend(recs.iter().cloned());
        }
        for (_, recs) in guard.magpie_gateway.values() {
            gateway_candidates.extend(recs.iter().cloned());
        }
    }
    if !gateway_candidates.is_empty() {
        let mut local_index: HashMap<(&'static str, u64, u64, u64), Vec<(Arc<str>, i64)>> =
            HashMap::with_capacity(records.len());
        for local in &records {
            local_index
                .entry((local.agent, local.input, local.output, local.cache_read))
                .or_default()
                .push((Arc::clone(&local.session), local.t));
        }
        for gw in gateway_candidates {
            let matched = local_index
                .get(&(gw.agent, gw.input, gw.output, gw.cache_read))
                .is_some_and(|entries| {
                    entries.iter().any(|(sess, t)| {
                        (!gw.session.is_empty() && sess.as_ref() == gw.session.as_ref())
                            || (t - gw.t).abs() <= 15_000
                    })
                });
            if !matched {
                local_index
                    .entry((gw.agent, gw.input, gw.output, gw.cache_read))
                    .or_default()
                    .push((Arc::clone(&gw.session), gw.t));
                records.push(gw);
            }
        }
    }
    records.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut records);
    mark_retries(&mut records);
    (records, exclude_hot, dirty_empty)
}

pub(crate) fn load_or_use_cold_rollup(
    cached: Option<Arc<ColdRollupSnapshot>>,
    exclude_hot: &HashSet<PathBuf>,
    dirty_empty: bool,
) -> (Option<Arc<ColdRollupSnapshot>>, bool) {
    if dirty_empty && let Some(hit) = cached {
        return (Some(hit), true);
    }
    let Some(db_path) = active_index_db_path().filter(|p| p.is_file()) else {
        return (None, false);
    };
    let loaded = match UsageIndexDb::open_read_only(&db_path) {
        Ok(db) if db.has_rollups() => db.load_cold_rollup(exclude_hot).ok().flatten(),
        Ok(_) => {
            // One-time lossless v3 -> v4 rollup backfill.
            UsageIndexDb::open(&db_path)
                .ok()
                .and_then(|db| db.load_cold_rollup(exclude_hot).ok().flatten())
        }
        Err(_) => None,
    };
    let Some(snap) = loaded else {
        return (None, false);
    };
    let arc = Arc::new(snap);
    if dirty_empty
        && let Ok(mut guard) = ledger_cache().write()
        && guard.dirty_db_removals.is_empty()
    {
        guard.cold_rollup = Some(Arc::clone(&arc));
    }
    (Some(arc), true)
}

pub(crate) fn dedupe(records: &mut Vec<LedgerRecord>) {
    // Records carry `t` to the millisecond; a resumed transcript can replay a
    // message with a later timestamp, so identity is the message itself.
    // `read_transcript` already keys a file's messages; across files, the
    // same call is the same session, model and four token counts at the same
    // moment, which is the closest thing to a portable identity.
    let mut seen: std::collections::HashSet<(i64, &'static str, u64, u64, u64, u64)> =
        std::collections::HashSet::new();
    records.retain(|r| seen.insert((r.t, r.agent, r.input, r.output, r.cache_read, r.cache_write)));
}

/// How soon after a failure the next successful call counts as its retry.
/// The CLI retries a rate limit or a server error within seconds to a few
/// minutes; a call a day later is a new question, not a second try.
pub(crate) const RETRY_WINDOW_MS: i64 = 10 * 60 * 1000;

/// Marks the pairs a failed request and the call that answered it form: the
/// failure reads as answered on a retry, and the success reads as a retry.
/// Both keep their own record; the page's status filter tells them apart.
pub(crate) fn mark_retries(records: &mut [LedgerRecord]) {
    // oldest first, so the first success after a failure is the one that
    // answers it
    let mut order: Vec<usize> = (0..records.len()).collect();
    order.sort_by_key(|&i| records[i].t);
    let mut last_failure: HashMap<Arc<str>, usize> = HashMap::new();
    for i in order {
        let session = Arc::clone(&records[i].session);
        if records[i].error.is_some() {
            // a later failure replaces an earlier one: only the latest failure
            // before a success is the one that success answers
            last_failure.insert(session, i);
            continue;
        }
        if let Some(failed_at) = last_failure.remove(&session) {
            let gap = records[i].t.saturating_sub(records[failed_at].t);
            if (0..=RETRY_WINDOW_MS).contains(&gap) {
                records[failed_at].recovered = true;
                records[i].retried = true;
            }
        }
    }
}
