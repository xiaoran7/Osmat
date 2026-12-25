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
});
