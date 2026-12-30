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
  normalizeRequestRow,
  normalizeUsageSummary,
  parseMcpRpcResponse,
  resolveOptionalUsageTotalTokens,
  resolveUsageTotalTokens,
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

  it('handles Anthropic warm cache reads (7500), inclusive-input cache writes (5000), and exact 24h/7d rolling cutoffs', () => {
    // Anthropic warm cache read: input=4000, output=500, cache_read=3000, cache_write=0 => 7500 (not 4500)
    expect(
      resolveUsageTotalTokens({ provider: 'anthropic' }, 4000, 500, 3000, 0),
    ).toBe(7500);
    expect(
      resolveOptionalUsageTotalTokens({ model: 'claude-sonnet-4-6' }, 4000, 500, 3000, 0),
    ).toBe(7500);
    const anthropicReq = normalizeRequestRow(
      {
        id: 'req-claude-warm',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        input_tokens: 4000,
        output_tokens: 500,
        cache_read_tokens: 3000,
        cache_write_tokens: 0,
      },
      0,
    );
    expect(anthropicReq.totalTokens).toBe(7500);

    // Inclusive-input providers (OpenAI / Gemini) with cache_write > 0 => 5000 (not 6000)
    expect(
      resolveUsageTotalTokens({ provider: 'openai' }, 4000, 1000, 0, 1000),
    ).toBe(5000);
    expect(
      resolveUsageTotalTokens({ provider: 'gemini' }, 4000, 1000, 500, 1000),
    ).toBe(5000);
    const openaiReq = normalizeRequestRow(
      {
        id: 'req-openai-write',
        provider: 'openai',
        model: 'gpt-5',
        input_tokens: 4000,
        output_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_tokens: 1000,
      },
      1,
    );
    expect(openaiReq.totalTokens).toBe(5000);

    const summary = normalizeUsageSummary(
      {
        provider: 'anthropic',
        totals: { input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, cache_write_tokens: 0 },
      },
      '30d',
    );
    expect(summary.totalTokens).toBe(7500);

    // Exact rolling 24h and 7d cutoffs (must NOT include an extra day via + 86_400_000)
    const nowMs = Date.parse('2026-12-25T12:00:00Z');
    const seriesPayload = {
      series: [
        // 8 days + 1ms before now => outside 7d
        { time: '2026-12-17T11:59:59Z', calls: 10, input: 1000, output: 100, cost: 1.0 },
        // 7 days + 1s before now => outside 7d (previously included by + 86_400_000 bug!)
        { time: '2026-12-18T11:59:59Z', calls: 5, input: 500, output: 50, cost: 0.5 },
        // Exactly 7 days before now => inside 7d, outside 24h
        { time: '2026-12-18T12:00:00Z', calls: 2, input: 200, output: 20, cost: 0.2 },
        // 24h + 1s before now => outside 24h (previously included by + 86_400_000 bug!)
        { time: '2026-12-24T11:59:59Z', calls: 3, input: 300, output: 30, cost: 0.3 },
        // Exactly 24h before now => inside 24h and 7d
        { time: '2026-12-24T12:00:00Z', calls: 1, input: 100, output: 10, cost: 0.1 },
      ],
    };

    const agg24h = summarizeUsageWindowFromSeries(seriesPayload, '24h', nowMs);
    expect(agg24h).toMatchObject({ requests: 1, totalTokens: 110, costUsd: 0.1 });

    const agg7d = summarizeUsageWindowFromSeries(seriesPayload, '7d', nowMs);
    expect(agg7d).toMatchObject({ requests: 6, totalTokens: 660 });
    expect(agg7d?.costUsd).toBeCloseTo(0.6, 6);
  });

  it('preserves verifiable cache lower bound when inclusive providers omit input_tokens', () => {
    // Missing input & output with non-zero cacheRead on inclusive provider must not become 0
    expect(resolveOptionalUsageTotalTokens({ provider: 'openai' }, null, null, 200, null)).toBe(200);
    // Missing input with output=30 and cacheRead=200 must not drop below known cacheRead (200 + 30 = 230)
    expect(resolveOptionalUsageTotalTokens({ provider: 'openai' }, null, 30, 200, null)).toBe(230);
    // Missing input with cacheWrite only on inclusive provider preserves verifiable lower bound
    expect(resolveOptionalUsageTotalTokens({ provider: 'gemini' }, null, null, null, 150)).toBe(150);
    // Known input >= cacheRead still uses inclusive input + output without double-counting
    expect(resolveOptionalUsageTotalTokens({ provider: 'openai' }, 100, 0, 50, null)).toBe(100);
    expect(resolveOptionalUsageTotalTokens({ provider: 'openai' }, 100, 30, 50, null)).toBe(130);
    // All token fields omitted still resolves to null (unknown)
    expect(resolveOptionalUsageTotalTokens({ provider: 'openai' }, null, null, null, null)).toBeNull();

    // Provider-specific fixtures through normalizeRequestRow & normalizeBucketList
    const openaiMissingInputReq = normalizeRequestRow(
      { id: 'req-openai-no-in', provider: 'openai', model: 'gpt-5', cache_read_tokens: 200 },
      0,
    );
    expect(openaiMissingInputReq.inputTokens).toBeNull();
    expect(openaiMissingInputReq.totalTokens).toBe(200);

    const openaiOutOnlyReq = normalizeRequestRow(
      { id: 'req-openai-out-only', provider: 'openai', model: 'gpt-5', output_tokens: 30, cache_read_tokens: 200 },
      1,
    );
    expect(openaiOutOnlyReq.totalTokens).toBe(230);

    const buckets = normalizeBucketList([
      { provider: 'openai', cache_read_tokens: 200 },
      { model: 'gpt-5', output_tokens: 30, cache_read_tokens: 200 },
      { model: 'gemini-2.5-pro', input_tokens: 100, output_tokens: 30, cache_read_tokens: 50 },
      { model: 'claude-sonnet-4-6', output_tokens: 30, cache_read_tokens: 200 },
    ]);
    expect(buckets.map((b) => [b.key, b.totalTokens])).toEqual([
      ['openai', 200],
      ['gpt-5', 230],
      ['gemini-2.5-pro', 130],
      ['claude-sonnet-4-6', 230],
    ]);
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
  expect(resolveUsageTotalTokens({ separate_cache: false, separateCache: true }, 100, 20, 40, 30)).toBe(190);
  expect(resolveUsageTotalTokens({ separate_cache: true, separateCache: false }, 100, 20, 40, 30)).toBe(190);
  expect(resolveUsageTotalTokens({ separate_cache: false, separateCache: false }, 100, 20, 40, 30)).toBe(120);
  expect(resolveUsageTotalTokens({ separate_cache: false, provider: 'anthropic' }, 100, 20, 40, 30)).toBe(120);
  expect(resolveUsageTotalTokens({ separate_cache: false, total_tokens: 123 }, 100, 20, 40, 30)).toBe(123);
});

it('separates whole-day bucket overlap from exact event-timestamp cutoffs and preserves unknown requests', () => {
  const middayMs = Date.parse('2026-12-25T12:00:00Z');
  const midnightMs = Date.parse('2026-12-25T00:00:00Z');

  // 1. Whole-day buckets (YYYY-MM-DD): half-open [ts, ts + DAY_MS) overlaps [cutoffMs, nowMs + 14h] iff ts <= nowMs + 14h && ts + DAY_MS > cutoffMs
  const dayBucketPayload = {
    series: [
      { time: '2026-11-24', calls: 10, input: 1000, output: 100 },
      { time: '2026-11-25', calls: 7, input: 700, output: 70 },
      { time: '2026-12-17', calls: 5, input: 500, output: 50 },
      { time: '2026-12-18', calls: 4, input: 400, output: 40 },
      { time: '2026-12-23', calls: 3, input: 300, output: 30 },
      { time: '2026-12-24', calls: 2, input: 200, output: 20 },
      { time: '2026-12-25', calls: 1, input: 100, output: 10 },
      { time: '2026-12-27', calls: 8, input: 800, output: 80 },
    ],
  };
  expect(normalizeUsageSummary(dayBucketPayload, '24h', middayMs).requests).toBe(3);
  expect(normalizeUsageSummary(dayBucketPayload, '7d', middayMs).requests).toBe(10);
  expect(normalizeUsageSummary(dayBucketPayload, '30d', middayMs).requests).toBe(22);
  expect(normalizeUsageSummary(dayBucketPayload, 'all', middayMs).requests).toBe(40);
  // Exact midnight boundary: 2026-12-23 ends at 2026-12-24T00:00:00Z == cutoffMs, so excluded from 24h
  expect(normalizeUsageSummary(dayBucketPayload, '24h', midnightMs).requests).toBe(3);

  // 2. Event timestamps (ISO datetime): cutoffMs <= ts <= nowMs + 5m without + DAY_MS extension
  const eventPayload = {
    series: [
      { time: '2026-11-25T11:59:59Z', calls: 10, input: 1000, output: 100 },
      { time: '2026-11-25T12:00:00Z', calls: 7, input: 700, output: 70 },
      { time: '2026-12-18T11:59:59Z', calls: 5, input: 500, output: 50 },
      { time: '2026-12-18T12:00:00Z', calls: 4, input: 400, output: 40 },
      { time: '2026-12-24T11:59:59Z', calls: 3, input: 300, output: 30 },
      { time: '2026-12-24T12:00:00Z', calls: 1, input: 100, output: 10 },
      { time: '2026-12-25T12:00:00Z', calls: 2, input: 200, output: 20 },
      { time: '2026-12-25T12:06:00Z', calls: 8, input: 800, output: 80 },
    ],
  };
  expect(normalizeUsageSummary(eventPayload, '24h', middayMs).requests).toBe(3);
  expect(normalizeUsageSummary(eventPayload, '7d', middayMs).requests).toBe(10);
  expect(normalizeUsageSummary(eventPayload, '30d', middayMs).requests).toBe(22);
  expect(normalizeUsageSummary(eventPayload, 'all', middayMs).requests).toBe(40);

  // 3. Unknown request count stays null (not coerced to 0) when series omits calls/requests
  const unknownReq = normalizeUsageSummary(
    { series: [{ time: '2026-12-24', input: 200, output: 50, costUsd: 0.25 }] },
    '24h',
    middayMs,
  );
  expect(unknownReq.requests).toBeNull();
  expect(unknownReq.totalTokens).toBe(250);
});

it('falls back from empty aggregate objects without overriding explicit zero totals', () => {
  for (const win of ['24h', '7d', '30d', 'all']) {
    const summary = { requests: 5, input_tokens: 100, output_tokens: 20 };
    const root = { requests: 7, input_tokens: 90, output_tokens: 10 };
    expect(normalizeUsageSummary({ totals: {}, summary }, win)).toMatchObject({ requests: 5, totalTokens: 120 });
    expect(normalizeUsageSummary({ totals: {}, summary: {}, ...root }, win)).toMatchObject({ requests: 7, totalTokens: 100 });
    expect(normalizeUsageSummary({ totals: { requests: 0, total_tokens: 0 }, summary }, win)).toMatchObject({ requests: 0, totalTokens: 0 });
    expect(normalizeUsageSummary({ totals: {}, summary: {} }, win)).toMatchObject({ requests: null, totalTokens: null });
  }
});

it('uses the first valid summary alias while retaining explicit zeros', () => {
  for (const win of ['24h', '7d', '30d', 'all']) {
    const payload = { totals: {}, summary: {
      requests: '', calls: 5, total_tokens: 'invalid', tokens: 120,
      input_tokens: ' ', inputTokens: '10', output_tokens: false, output: 2,
      cache_read_tokens: '', cacheReadTokens: 3, cache_write_tokens: 'bad', cache_write: 4,
      cost_usd: '', cost: 0.5,
    } };
    expect(normalizeUsageSummary(payload, win)).toMatchObject({
      requests: 5, totalTokens: 120, inputTokens: 10, outputTokens: 2,
      cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: 0.5,
    });
    expect(normalizeUsageSummary({ totals: { requests: 0, calls: 5, total_tokens: 0, tokens: 120 } }, win))
      .toMatchObject({ requests: 0, totalTokens: 0 });
    expect(normalizeUsageSummary({ summary: { requests: '', calls: 'bad', total_tokens: '', tokens: 'bad' } }, win))
      .toMatchObject({ requests: null, totalTokens: null });
  }
});

it('derives totalTokens from summed normalized byProvider buckets when top-level total_tokens is absent', () => {
  const nowMs = Date.parse('2026-12-25T12:00:00Z');
  const recentIso = '2026-12-25T10:00:00Z';

  // 1. Anthropic warm-cache traffic in series (previously 4,500 vs byProvider 7,500)
  const anthropicSeries = summarizeUsageWindowFromSeries(
    {
      series: [
        {
          time: recentIso,
          calls: 1,
          input: 4000,
          output: 500,
          cache_read: 3000,
          cache_write: 0,
          by: {
            provider: {
              anthropic: { calls: 1, input: 4000, output: 500, cache_read: 3000, cache_write: 0 },
            },
          },
        },
      ],
    },
    '24h',
    nowMs,
  );
  const anthropicProviderSum = (anthropicSeries?.byProvider ?? []).reduce((sum, b) => sum + (b.totalTokens ?? 0), 0);
  expect(anthropicProviderSum).toBe(7500);
  expect(anthropicSeries?.totalTokens).toBe(7500);
  expect((anthropicSeries?.totalTokens ?? 0) - anthropicProviderSum).toBe(0);

  // 2. Mixed OpenAI + Anthropic traffic in series (previously 8,800 vs byProvider sum 5,800)
  const mixedSeries = summarizeUsageWindowFromSeries(
    {
      series: [
        {
          time: recentIso,
          calls: 2,
          input: 4200,
          output: 700,
          cache_read: 3800,
          cache_write: 100,
          by: {
            provider: {
              openai: { calls: 1, input: 4000, output: 500, cache_read: 3000, cache_write: 0 },
              anthropic: { calls: 1, input: 200, output: 200, cache_read: 800, cache_write: 100 },
            },
          },
        },
      ],
    },
    '7d',
    nowMs,
  );
  const mixedProviderSum = (mixedSeries?.byProvider ?? []).reduce((sum, b) => sum + (b.totalTokens ?? 0), 0);
  expect(mixedProviderSum).toBe(5800);
  expect(mixedSeries?.totalTokens).toBe(5800);
  expect((mixedSeries?.totalTokens ?? 0) - mixedProviderSum).toBe(0);

  // 3. Top-level normalizeUsageSummary (30d/all) derives totalTokens from by_provider when total_tokens is absent
  const anthropicSummary = normalizeUsageSummary(
    {
      totals: { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, cache_write_tokens: 0 },
      by_provider: {
        anthropic: { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, cache_write_tokens: 0 },
      },
    },
    '30d',
    nowMs,
  );
  expect(anthropicSummary.totalTokens).toBe(7500);

  const mixedSummary = normalizeUsageSummary(
    {
      totals: { requests: 2, input_tokens: 4200, output_tokens: 700, cache_read_tokens: 3800, cache_write_tokens: 100 },
      by_provider: {
        openai: { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, cache_write_tokens: 0 },
        anthropic: { requests: 1, input_tokens: 200, output_tokens: 200, cache_read_tokens: 800, cache_write_tokens: 100 },
      },
    },
    'all',
    nowMs,
  );
  expect(mixedSummary.totalTokens).toBe(5800);

  // 4. Explicit top-level total_tokens still takes precedence when present
  const explicitSummary = normalizeUsageSummary(
    {
      totals: { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, total_tokens: 9999 },
      by_provider: {
        anthropic: { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000 },
      },
    },
    '30d',
    nowMs,
  );
  expect(explicitSummary.totalTokens).toBe(9999);
});

it('accepts UTC+ date-only buckets up to +14h and ISO clock skew up to +5m while rejecting far-future entries', () => {
  const utc8MorningNowMs = Date.parse('2026-12-28T17:00:00Z');

  // 1. UTC+8 gateway local morning date-only bucket (2026-12-29 is +7h ahead of 2026-12-28T17:00:00Z)
  const utc8Bucket = summarizeUsageWindowFromSeries(
    { series: [{ time: '2026-12-29', calls: 10, input: 1000, output: 200, cost: 0.5 }] },
    '24h',
    utc8MorningNowMs,
  );
  expect(utc8Bucket).toMatchObject({ requests: 10, totalTokens: 1200, costUsd: 0.5 });

  // 2. UTC+14 exact boundary (+14h accepted, +14h00m01s rejected)
  const utc14BoundaryNowMs = Date.parse('2026-12-28T10:00:00Z');
  const utc14Accepted = summarizeUsageWindowFromSeries(
    { series: [{ time: '2026-12-29', calls: 4, input: 400, output: 100, cost: 0.2 }] },
    '24h',
    utc14BoundaryNowMs,
  );
  expect(utc14Accepted).toMatchObject({ requests: 4, totalTokens: 500, costUsd: 0.2 });

  const utc14Exceeded = summarizeUsageWindowFromSeries(
    { series: [{ time: '2026-12-29', calls: 4, input: 400, output: 100, cost: 0.2 }] },
    '24h',
    utc14BoundaryNowMs - 1000,
  );
  expect(utc14Exceeded).toMatchObject({ requests: 0, totalTokens: 0, costUsd: 0 });

  // 3. ISO timestamp minor clock lead (+5s and exact +5m accepted, >+5m rejected)
  const isoClockLead = summarizeUsageWindowFromSeries(
    {
      series: [
        { time: '2026-12-28T17:00:05Z', calls: 3, input: 300, output: 100, cost: 0.25 },
        { time: '2026-12-28T17:05:00Z', calls: 2, input: 200, output: 50, cost: 0.125 },
        { time: '2026-12-28T17:05:01Z', calls: 9, input: 900, output: 100, cost: 0.9 },
        { time: '2026-12-28T17:06:00Z', calls: 11, input: 1100, output: 100, cost: 1.1 },
      ],
    },
    '24h',
    utc8MorningNowMs,
  );
  expect(isoClockLead).toMatchObject({ requests: 5, totalTokens: 650, costUsd: 0.375 });

  // 4. Unparseable-only series still returns null (parseableCount === 0)
  expect(
    summarizeUsageWindowFromSeries({ series: [{ time: 'not-a-date', calls: 2, input: 100, output: 20 }] }, '24h', utc8MorningNowMs),
  ).toBeNull();
});
