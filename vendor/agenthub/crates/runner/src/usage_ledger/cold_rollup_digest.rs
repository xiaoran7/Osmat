//! Sub-millisecond digest aggregation merging hot RAM records with
//! pre-aggregated [`ColdRollupSnapshot`] buckets and session slices.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use super::cold_rollup::ColdRollupSnapshot;
use super::digest::{
    DayPoint, LedgerDigest, bucket_of, bucket_start_with_offset, heat_window_start, local_day,
    round_money,
};
use super::digest_agg::{
    FastMap, FxBuildHasher, HeatCalendarBuilder, LocalTzCache, SeriesPointAgg, SessionAgg,
    accumulate_agg, finalize_series_and_breakdown, finalize_session_rows,
};
use super::*;

/// Computes a full [`LedgerDigest`] by folding hot RAM records and, when
/// provided, merging pre-aggregated [`ColdRollupSnapshot`] buckets and session
/// slices in a single O(|hot| + |cold_buckets|) pass.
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
    let mut points: FastMap<i64, SeriesPointAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
    let mut sessions: FastMap<&str, SessionAgg<'_>> = FastMap::with_hasher(FxBuildHasher);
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
        let point = points.entry(at).or_insert_with(|| SeriesPointAgg {
            t: at,
            ..SeriesPointAgg::default()
        });
        accumulate_agg(point, record, prov_str);

        sessions
            .entry(record.session.as_ref())
            .or_insert_with(|| SessionAgg::new(record.session.as_ref(), record.t))
            .observe(record, failed);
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
            let point = points.entry(at).or_insert_with(|| SeriesPointAgg {
                t: at,
                ..SeriesPointAgg::default()
            });
            point.observe_cold_bucket(b, &empty_routed);
        }
        for s in &snap.sessions {
            if s.half_hour_ms < since {
                continue;
            }
            sessions
                .entry(s.session.as_ref())
                .or_insert_with(|| SessionAgg::new(s.session.as_ref(), s.first_t))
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

    let (series, by) = finalize_series_and_breakdown(points);
    digest.series = series;
    digest.by = by;
    digest.heat =
        precomputed_heat.unwrap_or_else(|| build_heat_with_cold(hot_records, cold, now, &mut tz));
    digest.session_rows = finalize_session_rows(sessions);
    digest.recent = recent;
    digest
}

fn build_heat_with_cold(
    hot_records: &[LedgerRecord],
    cold: Option<&ColdRollupSnapshot>,
    now: i64,
    tz: &mut LocalTzCache,
) -> Vec<DayPoint> {
    let mut heat = HeatCalendarBuilder::new(now, tz);
    for r in hot_records {
        heat.observe_hot(r, tz);
    }
    if let Some(snap) = cold {
        for b in &snap.buckets {
            heat.observe_cold_bucket(b, tz);
        }
    }
    heat.finish()
}

pub(crate) fn collect_hot_only_records() -> (Vec<LedgerRecord>, HashSet<PathBuf>, bool, bool) {
    let mut records = Vec::new();
    let mut gateway_candidates = Vec::new();
    let mut exclude_hot = HashSet::new();
    let mut dirty_empty = true;
    let mut has_cold = false;
    if let Ok(guard) = ledger_cache().read() {
        dirty_empty = guard.dirty_db_removals.is_empty();
        has_cold = !guard.cold_manifest.is_empty();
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
        if is_builtin_magpie_enabled() {
            for (_, recs) in guard.magpie_gateway.values() {
                gateway_candidates.extend(recs.iter().cloned());
            }
        } else if magpie_usage_source() == MagpieUsageSource::Plugin {
            for recs in guard.plugin_usage.values() {
                gateway_candidates.extend(recs.iter().cloned());
            }
        }
    }
    let mut gateway_cold_ok = true;
    if !gateway_candidates.is_empty() {
        if has_cold {
            let mut remaining =
                filter_unmatched_gateway_records(&records, gateway_candidates, false);
            if !remaining.is_empty() {
                if let Some(db_path) = active_index_db_path().filter(|p| p.is_file()) {
                    if UsageIndexDb::open_read_only(&db_path)
                        .and_then(|db| {
                            db.filter_unmatched_gateway_records(&mut remaining, &exclude_hot)
                        })
                        .is_err()
                    {
                        gateway_cold_ok = false;
                    }
                } else {
                    gateway_cold_ok = false;
                }
            }
            records.extend(filter_unmatched_gateway_records(&[], remaining, true));
        } else {
            records.extend(filter_unmatched_gateway_records(
                &records,
                gateway_candidates,
                true,
            ));
        }
    }
    records.sort_by_key(|r| std::cmp::Reverse(r.t));
    dedupe(&mut records);
    mark_retries(&mut records);
    (records, exclude_hot, dirty_empty, gateway_cold_ok)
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
