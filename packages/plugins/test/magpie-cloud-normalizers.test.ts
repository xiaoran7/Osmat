/**
 * Unit tests for Magpie `:3425` pure payload normalizers (`magpie-cloud-normalizers.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  asNum,
  normalizeBucketList,
  normalizeQuotaCard,
  normalizeQuotaWindow,
  normalizeUsageSummary,
  resolveUsageTotalTokens,
  parseMcpRpcResponse,
  summarizeUsageWindowFromSeries,
} from '../src/magpie-cloud-normalizers.js';

describe('@osmat/plugins Magpie pure payload normalizers', () => {
  it('normalizes empty strings, raw count quota windows, stale 24h/7d usage windows, and avoids double-counting inclusive cacheReadTokens', () => {
    expect(asNum('', 42)).toBe(42);
    expect(asNum('   ', 42)).toBe(42);
    expect(asNum('0', 42)).toBe(0);

    const countWin = normalizeQuotaWindow({ used: 100, limit: 500, resets_at: '2026-12-23T00:00:00Z' });
    expect(countWin.usedPct).toBe(20);
    expect(countWin.remainingPct).toBe(80);

    const oldIso = new Date(Date.now() - 15 * 86400_000).toISOString();
    const stalePayload = {
      series: [{ time: oldIso, calls: 25, input: 5000, output: 2000, cost: 1.75 }],
      by_account: [{ account: 'acc-30d', requests: 25, cost_usd: 1.75 }],
    };
    const agg24h = summarizeUsageWindowFromSeries(stalePayload, '24h');
    const agg7d = summarizeUsageWindowFromSeries(stalePayload, '7d');
    expect(agg24h).toMatchObject({ requests: 0, costUsd: 0, totalTokens: 0 });
    expect(agg7d).toMatchObject({ requests: 0, costUsd: 0, totalTokens: 0 });

    const recentIso = new Date(Date.now() - 2 * 3600_000).toISOString();
    const inclusiveSeries = summarizeUsageWindowFromSeries(
      {
        series: [
          { time: recentIso, calls: 2, tokens: 1200, input: 1000, output: 200, cache_read: 800, cost: 0.05 },
          { time: recentIso, calls: 1, input: 500, output: 100, cache_read: 400, cost: 0.02 },
        ],
      },
      '24h',
    );
    expect(inclusiveSeries?.totalTokens).toBe(1800);
    expect(inclusiveSeries?.cacheReadTokens).toBe(1200);

    const separateSeries = summarizeUsageWindowFromSeries(
      {
        series: [
          { time: recentIso, calls: 1, input: 200, output: 200, cache_read: 800, cache_write: 100, cost: 0.04 },
        ],
      },
      '24h',
    );
    expect(separateSeries?.totalTokens).toBe(1300);

    const buckets = normalizeBucketList([
      { model: 'gpt-5', requests: 2, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 800, cost_usd: 0.05 },
      { model: 'claude-sonnet', requests: 1, input_tokens: 200, output_tokens: 200, cache_read_tokens: 800, cache_write_tokens: 100, cost_usd: 0.04 },
      { model: 'explicit-model', requests: 1, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 800, total_tokens: 1200, cost_usd: 0.05 },
      { model: 'legacy-model', requests: 1, input_tokens: 700, output_tokens: 300, cost_usd: 0.01 },
    ]);
    expect(buckets.map((b) => [b.key, b.totalTokens])).toEqual([
      ['gpt-5', 1200],
      ['claude-sonnet', 1300],
      ['explicit-model', 1200],
      ['legacy-model', 1000],
    ]);
  });

  it('computes quota window ratios with amount+limit, aligns card remainingPct & empty-string fallbacks, and parses multi-line SSE with ID matching', () => {
    // 1. normalizeQuotaWindow ratio math with amount + limit and clamping
    expect(normalizeQuotaWindow({ used: 100, amount: 100, limit: 500 })).toMatchObject({
      usedPct: 20,
      remainingPct: 80,
      used: 100,
      amount: 100,
      limit: 500,
    });
    expect(normalizeQuotaWindow({ amount: 250, limit: 500 })).toMatchObject({
      usedPct: 50,
      remainingPct: 50,
    });
    expect(normalizeQuotaWindow({ used: 120, amount: 600, limit: 500 })).toMatchObject({
      usedPct: 100,
      remainingPct: 0,
    });
    expect(normalizeQuotaWindow({ used: 50, amount: 50 })).toMatchObject({
      usedPct: undefined,
      remainingPct: undefined,
    });
    expect(normalizeQuotaWindow({ used: 50, limit: 0 })).toMatchObject({
      usedPct: undefined,
      remainingPct: undefined,
    });

    // 2. normalizeQuotaCard card-level used_pct precedence & empty-string fallbacks
    const card = normalizeQuotaCard(
      {
        id: '',
        key: 'fallback-key',
        provider: '',
        kind: 'subscription',
        label: '',
        name: 'Fallback Name',
        used_pct: 80,
        windows: [{ used: 20 }],
      },
      0,
    );
    expect(card.id).toBe('fallback-key');
    expect(card.provider).toBe('subscription');
    expect(card.label).toBe('Fallback Name');
    expect(card.usedPct).toBe(80);
    expect(card.remainingPct).toBe(20);

    // 3. parseMcpRpcResponse multi-line SSE block joining & expectedId matching
    const multiLineSse = [
      'event: message',
      'data: {"jsonrpc":"2.0","id":"req-1",',
      'data: "result":{"content":[{"type":"text","text":"multi-line ok"}]}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","id":"req-2","result":{"content":[{"type":"text","text":"wrong id"}]}}',
      '',
    ].join('\n');
    expect(parseMcpRpcResponse({ json: null, text: multiLineSse }, 'req-1')).toEqual({
      jsonrpc: '2.0',
      id: 'req-1',
      result: { content: [{ type: 'text', text: 'multi-line ok' }] },
    });
    expect(
      parseMcpRpcResponse(
        { json: null, text: 'data: {"jsonrpc":"2.0","id":"other","result":{"ok":true}}\n\n' },
        'req-1',
      ),
    ).toEqual({});
  });

  it('aggregates 30d and all windows from series-only usage payloads while preserving explicit top-level totals', () => {
    const day2Iso = new Date(Date.now() - 2 * 86400_000).toISOString();
    const day20Iso = new Date(Date.now() - 20 * 86400_000).toISOString();
    const day45Iso = new Date(Date.now() - 45 * 86400_000).toISOString();

    const seriesOnlyPayload = {
      series: [
        {
          time: day2Iso,
          calls: 3,
          input: 1000,
          output: 500,
          cost: 0.3,
          errors: 0,
          by: {
            model: { 'gpt-5': { calls: 3, input: 1000, output: 500, cost: 0.3 } },
            provider: { openai: { calls: 3, input: 1000, output: 500, cost: 0.3 } },
            account: { 'acc-a': { calls: 3, input: 1000, output: 500, cost: 0.3 } },
          },
        },
        {
          time: day20Iso,
          calls: 4,
          input: 2000,
          output: 1000,
          cost: 0.7,
          errors: 1,
          by: {
            model: { 'claude-sonnet': { calls: 4, input: 2000, output: 1000, cost: 0.7, errors: 1 } },
            provider: { anthropic: { calls: 4, input: 2000, output: 1000, cost: 0.7, errors: 1 } },
            account: { 'acc-b': { calls: 4, input: 2000, output: 1000, cost: 0.7, errors: 1 } },
          },
        },
        {
          time: day45Iso,
          calls: 10,
          input: 5000,
          output: 2000,
          cost: 2.0,
          errors: 2,
          by: {
            model: { 'legacy-model': { calls: 10, input: 5000, output: 2000, cost: 2.0, errors: 2 } },
            provider: { legacy: { calls: 10, input: 5000, output: 2000, cost: 2.0, errors: 2 } },
            account: { 'acc-old': { calls: 10, input: 5000, output: 2000, cost: 2.0, errors: 2 } },
          },
        },
      ],
    };

    const agg30d = summarizeUsageWindowFromSeries(seriesOnlyPayload, '30d');
    expect(agg30d).toMatchObject({
      requests: 7,
      inputTokens: 3000,
      outputTokens: 1500,
      totalTokens: 4500,
      errors: 1,
    });
    expect(agg30d?.costUsd).toBeCloseTo(1.0, 6);
    expect(agg30d?.byModel.map((b) => b.key)).toEqual(['claude-sonnet', 'gpt-5']);
    expect(agg30d?.byProvider.map((b) => b.key)).toEqual(['anthropic', 'openai']);
    expect(agg30d?.byAccount.map((b) => b.key)).toEqual(['acc-b', 'acc-a']);

    const norm30d = normalizeUsageSummary(seriesOnlyPayload, '30d');
    expect(norm30d).toMatchObject({
      ok: true,
      window: '30d',
      requests: 7,
      totalTokens: 4500,
    });
    expect(norm30d.byModel).toHaveLength(2);

    const aggAll = summarizeUsageWindowFromSeries(seriesOnlyPayload, 'all');
    expect(aggAll).toMatchObject({
      requests: 17,
      inputTokens: 8000,
      outputTokens: 3500,
      totalTokens: 11500,
      errors: 3,
    });
    expect(aggAll?.costUsd).toBeCloseTo(3.0, 6);
    expect(aggAll?.byModel.map((b) => b.key)).toEqual(['legacy-model', 'claude-sonnet', 'gpt-5']);

    const normAll = normalizeUsageSummary(seriesOnlyPayload, 'all');
    expect(normAll).toMatchObject({
      ok: true,
      window: 'all',
      requests: 17,
      totalTokens: 11500,
    });
    expect(normAll.byProvider).toHaveLength(3);
    expect(normAll.byAccount).toHaveLength(3);

    // Explicit top-level totals/summary take precedence on 30d and all responses
    const withTotalsPayload = {
      ...seriesOnlyPayload,
      totals: { requests: 99, input_tokens: 40_000, output_tokens: 10_000, cost_usd: 9.5, errors: 0 },
      by_model: [{ model: 'explicit-top-model', requests: 99, input_tokens: 40_000, output_tokens: 10_000, cost_usd: 9.5 }],
    };
    const norm30dTotals = normalizeUsageSummary(withTotalsPayload, '30d');
    expect(norm30dTotals).toMatchObject({ requests: 99, totalTokens: 50_000, costUsd: 9.5 });
    expect(norm30dTotals.byModel.map((b) => b.key)).toEqual(['explicit-top-model']);

    const withSummaryPayload = {
      ...seriesOnlyPayload,
      summary: { calls: 120, input: 60_000, output: 15_000, cost: 12.0 },
    };
    const normAllSummary = normalizeUsageSummary(withSummaryPayload, 'all');
    expect(normAllSummary).toMatchObject({ requests: 120, totalTokens: 75_000, costUsd: 12.0 });
  });

  it('derives consistent usedPct from remaining_pct in quota windows and card-level overrides', () => {
    expect(normalizeQuotaWindow({ label: '5h', remaining_pct: 65 })).toMatchObject({
      label: '5h',
      usedPct: 35,
      remainingPct: 65,
    });
    expect(normalizeQuotaWindow({ label: 'clamped-high', remaining_pct: 125 })).toMatchObject({
      usedPct: 0,
      remainingPct: 125,
    });
    expect(normalizeQuotaWindow({ label: 'clamped-low', remaining_pct: -10 })).toMatchObject({
      usedPct: 100,
      remainingPct: -10,
    });

    const overrideCard = normalizeQuotaCard({ remaining_pct: 80, windows: [{ used: 50 }] }, 0);
    expect(overrideCard.usedPct).toBe(20);
    expect(overrideCard.remainingPct).toBe(80);

    const derivedFromWinCard = normalizeQuotaCard({ windows: [{ label: '5h', remaining_pct: 65 }] }, 1);
    expect(derivedFromWinCard.usedPct).toBe(35);
    expect(derivedFromWinCard.remainingPct).toBe(65);
  });
});


it('honors explicitly inclusive cache accounting even when cache writes are present', () => {
  expect(resolveUsageTotalTokens({ separate_cache: false }, 100, 20, 40, 30)).toBe(120);
  expect(resolveUsageTotalTokens({ separateCache: false }, 0, 20, 40, 30)).toBe(60);
  expect(resolveUsageTotalTokens({ separate_cache: true }, 100, 20, 40, 30)).toBe(190);
  expect(resolveUsageTotalTokens({ separate_cache: false, total_tokens: 123 }, 100, 20, 40, 30)).toBe(123);
});

it('separates whole-day bucket overlap from exact event-timestamp cutoffs and preserves unknown requests', () => {
  const middayMs = Date.parse('2026-12-25T12:00:00Z');
  const midnightMs = Date.parse('2026-12-25T00:00:00Z');

  // 1. Whole-day buckets (YYYY-MM-DD): half-open [ts, ts + DAY_MS) overlaps [cutoffMs, nowMs] iff ts + DAY_MS > cutoffMs
  const dayBucketPayload = {
    series: [
      { time: '2026-11-24', calls: 10, input: 1000, output: 100 },
      { time: '2026-11-25', calls: 7, input: 700, output: 70 },
      { time: '2026-12-17', calls: 5, input: 500, output: 50 },
      { time: '2026-12-18', calls: 4, input: 400, output: 40 },
      { time: '2026-12-23', calls: 3, input: 300, output: 30 },
      { time: '2026-12-24', calls: 2, input: 200, output: 20 },
      { time: '2026-12-25', calls: 1, input: 100, output: 10 },
    ],
  };
  expect(normalizeUsageSummary(dayBucketPayload, '24h', middayMs).requests).toBe(3);
  expect(normalizeUsageSummary(dayBucketPayload, '7d', middayMs).requests).toBe(10);
  expect(normalizeUsageSummary(dayBucketPayload, '30d', middayMs).requests).toBe(22);
  expect(normalizeUsageSummary(dayBucketPayload, 'all', middayMs).requests).toBe(32);
  // Exact midnight boundary: 2026-12-23 ends at 2026-12-24T00:00:00Z == cutoffMs, so excluded from 24h
  expect(normalizeUsageSummary(dayBucketPayload, '24h', midnightMs).requests).toBe(3);

  // 2. Event timestamps (ISO datetime): exact ts >= cutoffMs without + DAY_MS extension
  const eventPayload = {
    series: [
      { time: '2026-11-25T11:59:59Z', calls: 10, input: 1000, output: 100 },
      { time: '2026-11-25T12:00:00Z', calls: 7, input: 700, output: 70 },
      { time: '2026-12-18T11:59:59Z', calls: 5, input: 500, output: 50 },
      { time: '2026-12-18T12:00:00Z', calls: 4, input: 400, output: 40 },
      { time: '2026-12-24T11:59:59Z', calls: 3, input: 300, output: 30 },
      { time: '2026-12-24T12:00:00Z', calls: 1, input: 100, output: 10 },
    ],
  };
  expect(normalizeUsageSummary(eventPayload, '24h', middayMs).requests).toBe(1);
  expect(normalizeUsageSummary(eventPayload, '7d', middayMs).requests).toBe(8);
  expect(normalizeUsageSummary(eventPayload, '30d', middayMs).requests).toBe(20);
  expect(normalizeUsageSummary(eventPayload, 'all', middayMs).requests).toBe(30);

  // 3. Unknown request count stays null (not coerced to 0) when series omits calls/requests
  const unknownReq = normalizeUsageSummary(
    { series: [{ time: '2026-12-24', input: 200, output: 50, costUsd: 0.25 }] },
    '24h',
    middayMs,
  );
  expect(unknownReq.requests).toBeNull();
  expect(unknownReq.totalTokens).toBe(250);
});
