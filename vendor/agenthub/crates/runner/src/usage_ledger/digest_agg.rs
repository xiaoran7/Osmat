use super::digest::{Part, RankRow, Timing};
use super::*;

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
