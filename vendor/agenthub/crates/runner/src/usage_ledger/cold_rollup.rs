//! Pre-aggregated cold-archive rollups for `usage_index.db`.
//!
//! Collapses hundreds of thousands of immutable cold `usage_records` rows into
//! compact half-hour bucket & session slices so rebuilding `Today` / `7d` /
//! `30d` / `All` digests and the 53-week heatmap after hot transcript appends
//! takes sub-millisecond RAM work instead of multi-second full SQLite scans.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::{Connection, Transaction, params};

use super::digest_agg::BucketRankAcc;
use super::*;

const HALF_HOUR_MS: i64 = 1_800_000;

#[inline]
pub(crate) fn half_hour_start(t: i64) -> i64 {
    t.div_euclid(HALF_HOUR_MS) * HALF_HOUR_MS
}

#[derive(Debug, Clone)]
pub(crate) struct ColdHourBucket {
    pub(crate) half_hour_ms: i64,
    pub(crate) max_t: i64,
    pub(crate) agent: &'static str,
    pub(crate) provider: Arc<str>,
    pub(crate) model: Arc<str>,
    pub(crate) has_error: bool,
    pub(crate) calls: u64,
    pub(crate) input: u64,
    pub(crate) output: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write: u64,
    pub(crate) cost: f64,
    pub(crate) errors: u64,
    pub(crate) recovered: u64,
    pub(crate) retried: u64,
    pub(crate) timing: Timing,
}

impl ColdHourBucket {
    #[inline]
    pub(crate) fn total_tokens(&self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    #[inline]
    pub(crate) fn observe_acc(&self, acc: &mut BucketRankAcc) {
        acc.calls = acc.calls.saturating_add(self.calls);
        acc.input = acc.input.saturating_add(self.input);
        acc.output = acc.output.saturating_add(self.output);
        acc.cache_read = acc.cache_read.saturating_add(self.cache_read);
        acc.cache_write = acc.cache_write.saturating_add(self.cache_write);
        acc.tokens = acc.tokens.saturating_add(self.total_tokens());
        acc.cost += self.cost;
        acc.errors = acc.errors.saturating_add(self.errors);
        acc.timing.merge(&self.timing);
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ColdSessionSlice {
    pub(crate) half_hour_ms: i64,
    pub(crate) session: Arc<str>,
    pub(crate) agent: &'static str,
    pub(crate) cwd: Arc<str>,
    pub(crate) calls: u64,
    pub(crate) tokens: u64,
    pub(crate) cost: f64,
    pub(crate) errors: u64,
    pub(crate) first_t: i64,
    pub(crate) last_t: i64,
    pub(crate) latest_t: i64,
    pub(crate) latest_agent: &'static str,
    pub(crate) latest_model: Arc<str>,
    pub(crate) latest_context: u64,
    pub(crate) models: Vec<(Arc<str>, u64)>,
}

/// Immutable RAM rollup of all cold-archived files currently in `usage_index.db`.
#[derive(Debug, Default)]
pub(crate) struct ColdRollupSnapshot {
    pub(crate) buckets: Vec<ColdHourBucket>,
    pub(crate) sessions: Vec<ColdSessionSlice>,
}

pub(crate) const ROLLUP_SCHEMA_SQL: &str = "
    CREATE TABLE IF NOT EXISTS cold_hour_rollups (
        file_path TEXT NOT NULL,
        half_hour_ms INTEGER NOT NULL,
        max_t INTEGER NOT NULL,
        agent TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        has_error INTEGER NOT NULL,
        calls INTEGER NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        cost REAL NOT NULL,
        errors INTEGER NOT NULL,
        recovered INTEGER NOT NULL,
        retried INTEGER NOT NULL,
        floor_out INTEGER NOT NULL,
        floor_ms INTEGER NOT NULL,
        floor_n INTEGER NOT NULL,
        decode_out INTEGER NOT NULL DEFAULT 0,
        decode_ms INTEGER NOT NULL DEFAULT 0,
        decode_n INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER NOT NULL DEFAULT 0,
        ttft_n INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cold_hour_file ON cold_hour_rollups(file_path);
    CREATE INDEX IF NOT EXISTS idx_cold_hour_t ON cold_hour_rollups(half_hour_ms);
    CREATE TABLE IF NOT EXISTS cold_session_rollups (
        file_path TEXT NOT NULL,
        half_hour_ms INTEGER NOT NULL,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        cwd TEXT NOT NULL,
        calls INTEGER NOT NULL,
        tokens INTEGER NOT NULL,
        cost REAL NOT NULL,
        errors INTEGER NOT NULL,
        first_t INTEGER NOT NULL,
        last_t INTEGER NOT NULL,
        latest_t INTEGER NOT NULL,
        latest_agent TEXT NOT NULL,
        latest_model TEXT NOT NULL,
        latest_context INTEGER NOT NULL,
        models_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cold_session_file ON cold_session_rollups(file_path);
    CREATE INDEX IF NOT EXISTS idx_cold_session_t ON cold_session_rollups(half_hour_ms);
";

/// Upserts pre-aggregated rollups for a single cold file inside an active transaction.
pub(crate) fn upsert_file_rollups(
    tx: &Transaction<'_>,
    path_key: &str,
    records: &[LedgerRecord],
) -> rusqlite::Result<()> {
    delete_file_rollups(tx, path_key)?;
    if records.is_empty() {
        return Ok(());
    }
    #[derive(Default)]
    struct HourAcc {
        max_t: i64,
        calls: u64,
        input: u64,
        output: u64,
        cache_read: u64,
        cache_write: u64,
        cost: f64,
        errors: u64,
        recovered: u64,
        retried: u64,
        timing: Timing,
    }
    struct SessAcc<'a> {
        agent: &'static str,
        cwd: &'a str,
        calls: u64,
        tokens: u64,
        cost: f64,
        errors: u64,
        first_t: i64,
        last_t: i64,
        latest_t: i64,
        latest_agent: &'static str,
        latest_model: &'a str,
        latest_context: u64,
        models: Vec<(&'a str, u64)>,
    }

    let mut hours: HashMap<(i64, &'static str, &str, &str, bool), HourAcc> = HashMap::new();
    let mut sessions: HashMap<(i64, &str), SessAcc<'_>> = HashMap::new();

    for r in records {
        let hh = half_hour_start(r.t);
        let has_err = r.error.is_some();
        let failed = has_err && !r.recovered;
        let h = hours
            .entry((hh, r.agent, r.provider.as_ref(), r.model.as_ref(), has_err))
            .or_insert_with(|| HourAcc {
                max_t: r.t,
                ..HourAcc::default()
            });
        h.max_t = h.max_t.max(r.t);
        h.calls = h.calls.saturating_add(1);
        h.input = h.input.saturating_add(r.input);
        h.output = h.output.saturating_add(r.output);
        h.cache_read = h.cache_read.saturating_add(r.cache_read);
        h.cache_write = h.cache_write.saturating_add(r.cache_write);
        h.cost += r.cost;
        if failed {
            h.errors = h.errors.saturating_add(1);
        }
        if r.recovered {
            h.recovered = h.recovered.saturating_add(1);
        }
        if r.retried {
            h.retried = h.retried.saturating_add(1);
        }
        h.timing.observe(r);

        let total = r.total_tokens();
        let s = sessions
            .entry((hh, r.session.as_ref()))
            .or_insert_with(|| SessAcc {
                agent: r.agent,
                cwd: r.cwd.as_ref(),
                calls: 0,
                tokens: 0,
                cost: 0.0,
                errors: 0,
                first_t: r.t,
                last_t: r.t,
                latest_t: i64::MIN,
                latest_agent: "",
                latest_model: "",
                latest_context: 0,
                models: Vec::new(),
            });
        if s.agent.is_empty() {
            s.agent = r.agent;
        }
        if s.cwd.is_empty() && !r.cwd.is_empty() {
            s.cwd = r.cwd.as_ref();
        }
        s.calls = s.calls.saturating_add(1);
        s.tokens = s.tokens.saturating_add(total);
        s.cost += r.cost;
        if failed {
            s.errors = s.errors.saturating_add(1);
        }
        s.first_t = s.first_t.min(r.t);
        s.last_t = s.last_t.max(r.t);
        if !has_err && r.t >= s.latest_t {
            s.latest_t = r.t;
            s.latest_agent = r.agent;
            s.latest_model = r.model.as_ref();
            s.latest_context = r.prompt_tokens();
        }
        if !has_err && !r.model.is_empty() {
            let m = r.model.as_ref();
            if let Some(entry) = s.models.iter_mut().find(|(k, _)| *k == m) {
                entry.1 = entry.1.saturating_add(total);
            } else {
                s.models.push((m, total));
            }
        }
    }

    let mut ins_h = tx.prepare_cached(
        "INSERT INTO cold_hour_rollups (
            file_path, half_hour_ms, max_t, agent, provider, model, has_error,
            calls, input, output, cache_read, cache_write, cost,
            errors, recovered, retried, floor_out, floor_ms, floor_n,
            decode_out, decode_ms, decode_n, ttft_ms, ttft_n
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24)",
    )?;
    for ((hh, agent, provider, model, has_err), acc) in hours {
        ins_h.execute(params![
            path_key,
            hh,
            acc.max_t,
            agent,
            provider,
            model,
            i64::from(has_err),
            acc.calls as i64,
            acc.input as i64,
            acc.output as i64,
            acc.cache_read as i64,
            acc.cache_write as i64,
            acc.cost,
            acc.errors as i64,
            acc.recovered as i64,
            acc.retried as i64,
            acc.timing.floor_out as i64,
            acc.timing.floor_ms as i64,
            acc.timing.floor_n as i64,
            acc.timing.decode_out as i64,
            acc.timing.decode_ms as i64,
            acc.timing.decode_n as i64,
            acc.timing.ttft_ms as i64,
            acc.timing.ttft_n as i64,
        ])?;
    }

    let mut ins_s = tx.prepare_cached(
        "INSERT INTO cold_session_rollups (
            file_path, half_hour_ms, session, agent, cwd, calls, tokens, cost, errors,
            first_t, last_t, latest_t, latest_agent, latest_model, latest_context, models_json
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
    )?;
    for ((hh, session), acc) in sessions {
        let models_json = serde_json::to_string(&acc.models).unwrap_or_else(|_| "[]".to_owned());
        ins_s.execute(params![
            path_key,
            hh,
            session,
            acc.agent,
            acc.cwd,
            acc.calls as i64,
            acc.tokens as i64,
            acc.cost,
            acc.errors as i64,
            acc.first_t,
            acc.last_t,
            acc.latest_t,
            acc.latest_agent,
            acc.latest_model,
            acc.latest_context as i64,
            models_json,
        ])?;
    }
    Ok(())
}

pub(crate) fn delete_file_rollups(tx: &Transaction<'_>, path_key: &str) -> rusqlite::Result<()> {
    tx.prepare_cached("DELETE FROM cold_hour_rollups WHERE file_path = ?1")?
        .execute(params![path_key])?;
    tx.prepare_cached("DELETE FROM cold_session_rollups WHERE file_path = ?1")?
        .execute(params![path_key])?;
    Ok(())
}

/// Lossless in-place migration from schema v3 -> v4: builds rollup tables from
/// existing `usage_records` grouped by `file_path` without deleting raw records.
pub(crate) fn backfill_rollups_from_v3(conn: &mut Connection) -> rusqlite::Result<()> {
    let mut by_file: HashMap<String, Vec<LedgerRecord>> = HashMap::new();
    let mut local_intern: HashMap<String, Arc<str>> = HashMap::new();
    let mut intern_local = |s: String| -> Arc<str> {
        if let Some(hit) = local_intern.get(&s) {
            return Arc::clone(hit);
        }
        let arc = intern(&s);
        local_intern.insert(s, Arc::clone(&arc));
        arc
    };
    {
        let mut stmt = conn.prepare(
            "SELECT file_path, t, asked, agent, provider, model, session, cwd,
                    input, output, cache_read, cache_write, duration_ms, ttft_ms, error,
                    cost, retried, recovered
               FROM usage_records",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let file_path: String = row.get(0)?;
            let agent_str: String = row.get(3)?;
            let provider: String = row.get(4)?;
            let model: String = row.get(5)?;
            let session: String = row.get(6)?;
            let cwd: String = row.get(7)?;
            let duration_ms = row.get::<_, Option<i64>>(12)?.map(|v| v.max(0) as u64);
            let ttft_ms = row.get::<_, Option<i64>>(13)?.map(|v| v.max(0) as u64);
            let error: Option<String> = row.get(14)?;
            let rec = LedgerRecord {
                t: row.get(1)?,
                asked: row.get(2)?,
                agent: agent_static(&agent_str),
                provider: intern_local(provider),
                model: intern_local(model),
                session: intern_local(session),
                cwd: intern_local(cwd),
                input: row.get::<_, i64>(8)?.max(0) as u64,
                output: row.get::<_, i64>(9)?.max(0) as u64,
                cache_read: row.get::<_, i64>(10)?.max(0) as u64,
                cache_write: row.get::<_, i64>(11)?.max(0) as u64,
                duration_ms,
                ttft_ms,
                error: error.map(&mut intern_local),
                cost: row.get(15)?,
                retried: row.get::<_, i64>(16)? != 0,
                recovered: row.get::<_, i64>(17)? != 0,
            };
            by_file.entry(file_path).or_default().push(rec);
        }
    }
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM cold_hour_rollups", [])?;
    tx.execute("DELETE FROM cold_session_rollups", [])?;
    for (path_key, recs) in &by_file {
        upsert_file_rollups(&tx, path_key, recs)?;
    }
    tx.commit()?;
    Ok(())
}

/// Loads all cold rollups (excluding any paths currently hot/dirty), collapsing
/// identical `(half_hour_ms, agent, provider, model, has_error)` entries across
/// cold files so RAM usage stays tiny (<1 MB even for 250k+ historical calls).
pub(crate) fn load_cold_rollup_snapshot(
    conn: &Connection,
    exclude_hot: &HashSet<PathBuf>,
) -> rusqlite::Result<ColdRollupSnapshot> {
    let mut local_intern: HashMap<String, Arc<str>> = HashMap::new();
    let mut intern_local = |s: String| -> Arc<str> {
        if let Some(hit) = local_intern.get(&s) {
            return Arc::clone(hit);
        }
        let arc = intern(&s);
        local_intern.insert(s, Arc::clone(&arc));
        arc
    };

    let mut merged_hours: HashMap<(i64, &'static str, Arc<str>, Arc<str>, bool), ColdHourBucket> =
        HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT file_path, half_hour_ms, max_t, agent, provider, model, has_error,
                    calls, input, output, cache_read, cache_write, cost,
                    errors, recovered, retried, floor_out, floor_ms, floor_n,
                    decode_out, decode_ms, decode_n, ttft_ms, ttft_n
               FROM cold_hour_rollups",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let file_path: String = row.get(0)?;
            if !exclude_hot.is_empty() && exclude_hot.contains(Path::new(&file_path)) {
                continue;
            }
            let hh: i64 = row.get(1)?;
            let max_t: i64 = row.get(2)?;
            let agent = agent_static(&row.get::<_, String>(3)?);
            let provider = intern_local(row.get::<_, String>(4)?);
            let model = intern_local(row.get::<_, String>(5)?);
            let has_error = row.get::<_, i64>(6)? != 0;
            let key = (
                hh,
                agent,
                Arc::clone(&provider),
                Arc::clone(&model),
                has_error,
            );
            let b = merged_hours.entry(key).or_insert_with(|| ColdHourBucket {
                half_hour_ms: hh,
                max_t,
                agent,
                provider,
                model,
                has_error,
                calls: 0,
                input: 0,
                output: 0,
                cache_read: 0,
                cache_write: 0,
                cost: 0.0,
                errors: 0,
                recovered: 0,
                retried: 0,
                timing: Timing::default(),
            });
            b.max_t = b.max_t.max(max_t);
            b.calls = b.calls.saturating_add(row.get::<_, i64>(7)?.max(0) as u64);
            b.input = b.input.saturating_add(row.get::<_, i64>(8)?.max(0) as u64);
            b.output = b.output.saturating_add(row.get::<_, i64>(9)?.max(0) as u64);
            b.cache_read = b
                .cache_read
                .saturating_add(row.get::<_, i64>(10)?.max(0) as u64);
            b.cache_write = b
                .cache_write
                .saturating_add(row.get::<_, i64>(11)?.max(0) as u64);
            b.cost += row.get::<_, f64>(12)?;
            b.errors = b
                .errors
                .saturating_add(row.get::<_, i64>(13)?.max(0) as u64);
            b.recovered = b
                .recovered
                .saturating_add(row.get::<_, i64>(14)?.max(0) as u64);
            b.retried = b
                .retried
                .saturating_add(row.get::<_, i64>(15)?.max(0) as u64);
            b.timing.merge(&Timing {
                floor_out: row.get::<_, i64>(16)?.max(0) as u64,
                floor_ms: row.get::<_, i64>(17)?.max(0) as u64,
                floor_n: row.get::<_, i64>(18)?.max(0) as u64,
                decode_out: row.get::<_, i64>(19)?.max(0) as u64,
                decode_ms: row.get::<_, i64>(20)?.max(0) as u64,
                decode_n: row.get::<_, i64>(21)?.max(0) as u64,
                ttft_ms: row.get::<_, i64>(22)?.max(0) as u64,
                ttft_n: row.get::<_, i64>(23)?.max(0) as u64,
            });
        }
    }

    let mut sessions = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT file_path, half_hour_ms, session, agent, cwd, calls, tokens, cost, errors,
                    first_t, last_t, latest_t, latest_agent, latest_model, latest_context, models_json
               FROM cold_session_rollups",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let file_path: String = row.get(0)?;
            if !exclude_hot.is_empty() && exclude_hot.contains(Path::new(&file_path)) {
                continue;
            }
            let raw_models: String = row.get(15)?;
            let parsed_models: Vec<(String, u64)> =
                serde_json::from_str(&raw_models).unwrap_or_default();
            let models: Vec<(Arc<str>, u64)> = parsed_models
                .into_iter()
                .map(|(m, tok)| (intern_local(m), tok))
                .collect();
            let latest_agent_str: String = row.get(12)?;
            let latest_agent = if latest_agent_str.is_empty() {
                ""
            } else {
                agent_static(&latest_agent_str)
            };
            sessions.push(ColdSessionSlice {
                half_hour_ms: row.get(1)?,
                session: intern_local(row.get::<_, String>(2)?),
                agent: agent_static(&row.get::<_, String>(3)?),
                cwd: intern_local(row.get::<_, String>(4)?),
                calls: row.get::<_, i64>(5)?.max(0) as u64,
                tokens: row.get::<_, i64>(6)?.max(0) as u64,
                cost: row.get::<_, f64>(7)?,
                errors: row.get::<_, i64>(8)?.max(0) as u64,
                first_t: row.get(9)?,
                last_t: row.get(10)?,
                latest_t: row.get(11)?,
                latest_agent,
                latest_model: intern_local(row.get::<_, String>(13)?),
                latest_context: row.get::<_, i64>(14)?.max(0) as u64,
                models,
            });
        }
    }

    Ok(ColdRollupSnapshot {
        buckets: merged_hours.into_values().collect(),
        sessions,
    })
}

/// Fast index-only top-N query for `recent_limit > 0` without scanning all cold rows.
pub(crate) fn query_recent_cold_records(
    conn: &Connection,
    since_ms: i64,
    limit: usize,
    exclude_hot: &HashSet<PathBuf>,
) -> rusqlite::Result<Vec<LedgerRecord>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let fetch_cap = (limit.saturating_mul(2)).max(limit + 64) as i64;
    let mut stmt = conn.prepare(
        "SELECT file_path, t, asked, agent, provider, model, session, cwd,
                input, output, cache_read, cache_write, duration_ms, ttft_ms, error,
                cost, retried, recovered
           FROM usage_records
          WHERE t >= ?1
          ORDER BY t DESC
          LIMIT ?2",
    )?;
    let mut local_intern: HashMap<String, Arc<str>> = HashMap::new();
    let mut intern_local = |s: String| -> Arc<str> {
        if let Some(hit) = local_intern.get(&s) {
            return Arc::clone(hit);
        }
        let arc = intern(&s);
        local_intern.insert(s, Arc::clone(&arc));
        arc
    };
    let mut rows = stmt.query(params![since_ms, fetch_cap])?;
    let mut out = Vec::with_capacity(limit);
    while let Some(row) = rows.next()? {
        let file_path: String = row.get(0)?;
        if !exclude_hot.is_empty() && exclude_hot.contains(Path::new(&file_path)) {
            continue;
        }
        let agent_str: String = row.get(3)?;
        let duration_ms = row.get::<_, Option<i64>>(12)?.map(|v| v.max(0) as u64);
        let ttft_ms = row.get::<_, Option<i64>>(13)?.map(|v| v.max(0) as u64);
        let error: Option<String> = row.get(14)?;
        out.push(LedgerRecord {
            t: row.get(1)?,
            asked: row.get(2)?,
            agent: agent_static(&agent_str),
            provider: intern_local(row.get::<_, String>(4)?),
            model: intern_local(row.get::<_, String>(5)?),
            session: intern_local(row.get::<_, String>(6)?),
            cwd: intern_local(row.get::<_, String>(7)?),
            input: row.get::<_, i64>(8)?.max(0) as u64,
            output: row.get::<_, i64>(9)?.max(0) as u64,
            cache_read: row.get::<_, i64>(10)?.max(0) as u64,
            cache_write: row.get::<_, i64>(11)?.max(0) as u64,
            duration_ms,
            ttft_ms,
            error: error.map(&mut intern_local),
            cost: row.get(15)?,
            retried: row.get::<_, i64>(16)? != 0,
            recovered: row.get::<_, i64>(17)? != 0,
        });
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

fn table_has_column(conn: &Connection, table: &str, col: &str) -> bool {
    conn.prepare(&format!("PRAGMA table_info({table})"))
        .and_then(|mut s| {
            s.query_map([], |r| r.get::<_, String>(1))
                .map(|rows| rows.flatten().any(|c| c == col))
        })
        .unwrap_or(false)
}

pub(crate) fn ensure_v5_columns(conn: &Connection) -> rusqlite::Result<()> {
    if !table_has_column(conn, "usage_records", "ttft_ms") {
        conn.execute("ALTER TABLE usage_records ADD COLUMN ttft_ms INTEGER", [])?;
    }
    for col in ["decode_out", "decode_ms", "decode_n", "ttft_ms", "ttft_n"] {
        if !table_has_column(conn, "cold_hour_rollups", col) {
            conn.execute(
                &format!(
                    "ALTER TABLE cold_hour_rollups ADD COLUMN {col} INTEGER NOT NULL DEFAULT 0"
                ),
                [],
            )?;
        }
    }
    Ok(())
}

/// Drops legacy `source = 'other'` entries (Antigravity transcript-only rows lacking
/// TTFT/duration) so the runner re-indexes `conversations/*.db` while keeping `claude`/`codex`.
pub(crate) fn purge_legacy_other_source(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "BEGIN IMMEDIATE;
         DELETE FROM usage_records WHERE file_path IN (SELECT path FROM indexed_files WHERE source = 'other');
         DELETE FROM cold_hour_rollups WHERE file_path IN (SELECT path FROM indexed_files WHERE source = 'other');
         DELETE FROM cold_session_rollups WHERE file_path IN (SELECT path FROM indexed_files WHERE source = 'other');
         DELETE FROM indexed_files WHERE source = 'other';
         COMMIT;",
    )
}
