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
});
