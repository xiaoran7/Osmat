/**
 * Regression suite for AgentHub Insights cache hit rate breakdown classification:
 * - Distinguishes totals-complete from fully-classified accounting modes
 * - Falls back from partially-unclassified provider breakdown to complete, fully-classified model breakdown
 * - Returns explicit unknown (`--`) when neither breakdown can classify all mode-sensitive rows
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { formatInsightsCacheHitRate } from '../src/lib/agenthubInsightsFormatting';
import type { RemoteUsageDigest, RemoteUsageRankRow } from '../src/lib/agenthubRemoteClient';

function makeRankRow(id: string, input: number, cacheRead: number, cacheWrite = 0): RemoteUsageRankRow {
  return {
    id,
    name: id,
    calls: 1,
    input,
    output: 10,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    tokens: input + 10,
    cost: 0.01,
    errors: 0,
    floor_out: 0,
    floor_ms: 0,
    floor_n: 0,
  };
}

function makeDigest(
  input: number,
  cacheRead: number,
  by: RemoteUsageDigest['by'],
  cacheWrite = 0,
): Pick<RemoteUsageDigest, 'by' | 'input' | 'cache_read' | 'cache_write'> {
  return {
    input,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    by,
  };
}

describe('formatInsightsCacheHitRate breakdown classification', () => {
  it('falls back to complete fully-classified model breakdown when provider breakdown contains an unknown alias', () => {
    const providerRows = [makeRankRow('openai', 1000, 800), makeRankRow('custom', 1000, 800)];
    const modelRows = [makeRankRow('gpt-5', 1000, 800), makeRankRow('gpt-4', 1000, 800)];

    // Model breakdown alone: 1600 / 2000 = 80.0%
    expect(
      formatInsightsCacheHitRate(2000, 1600, 0, {
        digest: makeDigest(2000, 1600, { provider: [], model: modelRows, agent: [] }),
      }),
    ).toBe('80.0%');

    // Both complete breakdowns present, provider has unknown alias `custom` -> must NOT guess custom as exclusive (57.1%),
    // must try complete fully-classified model breakdown and return 80.0%
    expect(
      formatInsightsCacheHitRate(2000, 1600, 0, {
        digest: makeDigest(2000, 1600, { provider: providerRows, model: modelRows, agent: [] }),
      }),
    ).toBe('80.0%');
  });

  it('returns explicit unknown (--) when both breakdowns contain ambiguous unclassified rows with cache reads', () => {
    const providerRows = [makeRankRow('openai', 1000, 800), makeRankRow('custom', 1000, 800)];
    const modelRows = [makeRankRow('gpt-5', 1000, 800), makeRankRow('my-internal-llm', 1000, 800)];

    expect(
      formatInsightsCacheHitRate(2000, 1600, 0, {
        digest: makeDigest(2000, 1600, { provider: providerRows, model: modelRows, agent: [] }),
      }),
    ).toBe('--');

    // Provider-only breakdown with an unknown alias and cache reads also stays explicit unknown
    expect(
      formatInsightsCacheHitRate(2000, 1600, 0, {
        digest: makeDigest(2000, 1600, { provider: providerRows, model: [], agent: [] }),
      }),
    ).toBe('--');
  });

  it('allows mode-invariant unknown rows (zero cache read and write) in an otherwise classified complete breakdown', () => {
    const providerRows = [makeRankRow('openai', 1000, 800, 0), makeRankRow('custom', 500, 0, 0)];
    // openai prompt=1000, custom prompt=500 (same under inclusive & exclusive) => 800 / 1500 = 53.3%
    expect(
      formatInsightsCacheHitRate(1500, 800, 0, {
        digest: makeDigest(1500, 800, { provider: providerRows, model: [], agent: [] }),
      }),
    ).toBe('53.3%');
  });

  it('still returns 0% when total cache_read is 0 even if provider/model aliases are unknown', () => {
    const providerRows = [makeRankRow('custom', 1000, 0, 200)];
    expect(
      formatInsightsCacheHitRate(1000, 0, 200, {
        digest: makeDigest(1000, 0, { provider: providerRows, model: [], agent: [] }, 200),
      }),
    ).toBe('0%');
  });
});
