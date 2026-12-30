/**
 * Regression suite for local session USD cost estimation, accumulation, and UI display:
 * - Anthropic exclusive cache tokens, OpenAI/Gemini inclusive cache tokens, fallback cache rates
 * - Honest nullable semantics for `reported: false` and missing/invalid `ModelDescriptor.price`
 * - Multi-run model switching via `productRunStreamProcessor`, mixed priced/unpriced runs, tenant resets
 * - Tabular USD rendering in `ContextBreakdown` and `SettingsUsagePanel` (`subView === 'local'`)
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelPricePerMillion, PersistentChatSession, WireTokenUsage } from '@osmat/protocol';
import { ContextBreakdown, computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { I18nProvider } from '../src/i18n/messages';
import {
  estimateTokenUsageUsd,
  formatOptionalUsd,
  resolveModelPriceFromCatalog,
  resolveTotalPromptTokens,
} from '../src/lib/usageCost';
import {
  clearSessionRunUsage,
  getLocalUsageAggregate,
  getSessionRunUsage,
  recordSessionRunUsage,
  resetEphemeralTenantStores,
} from '../src/state/ephemeralStores';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import type { OsmatProductStore } from '../src/types/product';

const CLAUDE_PRICE: ModelPricePerMillion = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};

const OPENAI_PRICE: ModelPricePerMillion = {
  input: 2.5,
  output: 10,
  cacheRead: 1.25,
};

const GEMINI_PRICE: ModelPricePerMillion = {
  input: 1.25,
  output: 5,
  cacheRead: 0.3125,
};

function makeMinimalStore(sessionId: string): OsmatProductStore {
  const session: PersistentChatSession = {
    sessionId,
    title: 'Cost Test Session',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'claude-sonnet',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    entries: [
      {
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-26T00:00:00.000Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Check cost',
      },
    ],
    todos: [],
  };
  return {
    activeSession: session,
    sessions: [session],
    checkpoints: [],
    models: [{ id: 'claude-sonnet', displayName: 'Claude Sonnet', contextWindow: 200_000, price: CLAUDE_PRICE }],
    selectedModelId: 'claude-sonnet',
    compiledPrompt: null,
    memory: { memoryChars: 0, userChars: 0 },
    skills: [],
    quotes: [],
    attachedImages: [],
    streamingRun: null,
    settings: { hasAgentHubAuth: false, agentHubBaseUrl: '' },
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

function makeStreamProcessor(sid: string, initialModel: string, prices: Record<string, ModelPricePerMillion | undefined>) {
  return createRunStreamEventProcessor(
    {
      liveEntriesRef: { current: [] },
      sessionsRef: { current: [] },
      streamingRunRef: { current: null },
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      setSessions: () => {},
      setStreamingRun: () => {},
      setLastRunAborted: () => {},
      setCheckpoints: () => {},
      setCompiledPrompt: () => {},
      setPendingApprovals: () => {},
      pushToast: () => {},
      resolveModelPrice: (modelId) => prices[modelId],
    },
    {
      sid,
      initialRunId: 'run-1',
      myEpoch: 1,
      initialModel,
      initialMode: 'pi-sovereign',
      initialEntries: [],
    },
  );
}

afterEach(() => {
  resetEphemeralTenantStores();
});

describe('estimateTokenUsageUsd', () => {
  it('computes Anthropic exclusive cache token cost using totalInputTokens', () => {
    const usage: WireTokenUsage = {
      inputTokens: 1_000,
      totalInputTokens: 5_500,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 500,
      outputTokens: 200,
      reported: true,
    };
    const usd = estimateTokenUsageUsd(usage, CLAUDE_PRICE);
    // uncached = 5500 - 4000 - 500 = 1000 => 1000*3 + 4000*0.3 + 500*3.75 + 200*15 = 3000 + 1200 + 1875 + 3000 = 9075 / 1e6
    expect(usd).toBeCloseTo(0.009075, 9);
    expect(formatOptionalUsd(usd)).toBe('$0.0091');
  });

  it('falls back to cacheInputTokens when cacheInputTokens > inputTokens on Anthropic-style payloads without totalInputTokens', () => {
    const usage: WireTokenUsage = {
      inputTokens: 1_000,
      cacheInputTokens: 5_500,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 500,
      outputTokens: 200,
      reported: true,
    };
    expect(resolveTotalPromptTokens(usage)).toBe(5_500);
    // uncached = 5500 - 4000 - 500 = 1000 (not clamped to 0!) => 0.009075
    expect(estimateTokenUsageUsd(usage, CLAUDE_PRICE)).toBeCloseTo(0.009075, 9);
  });

  it('preserves inputTokens lower bound when aggregated usage has cacheInputTokens < inputTokens and no totalInputTokens', () => {
    const usage: WireTokenUsage = {
      inputTokens: 1_200,
      cacheInputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20,
      reported: true,
    };
    expect(resolveTotalPromptTokens(usage)).toBe(1_200);
    // (1200 * 2.5 + 20 * 10) / 1e6 = 0.0032 (must not undercount as 200 -> 0.0007)
    expect(estimateTokenUsageUsd(usage, OPENAI_PRICE)).toBeCloseTo(0.0032, 9);

    recordSessionRunUsage('sess-partial-cache-agg', {
      turnsExecuted: 2,
      usage,
      price: OPENAI_PRICE,
    });
    const sessionSnap = getSessionRunUsage('sess-partial-cache-agg');
    expect(sessionSnap?.sessionUsage?.inputTokens).toBe(1_200);
    expect(sessionSnap?.sessionUsage?.outputTokens).toBe(20);
    expect(sessionSnap?.sessionUsage?.totalCostUsd).toBeCloseTo(0.0032, 9);
    const agg = getLocalUsageAggregate();
    expect(agg.totalTokens).toBe(1_220);
    expect(agg.totalCostUsd).toBeCloseTo(0.0032, 9);
  });

  it('computes OpenAI and Gemini inclusive cache token cost without double-counting cached input', () => {
    const openaiUsage: WireTokenUsage = {
      inputTokens: 5_000,
      totalInputTokens: 5_000,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reported: true,
    };
    // uncached = 5000 - 3000 = 2000 => (2000*2.5 + 3000*1.25 + 500*10) / 1e6 = 0.01375
    expect(estimateTokenUsageUsd(openaiUsage, OPENAI_PRICE)).toBeCloseTo(0.01375, 9);

    const geminiUsage: WireTokenUsage = {
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
      reported: true,
    };
    // Falls back to inputTokens when totalInputTokens is omitted: uncached = 2000
    // (2000*1.25 + 8000*0.3125 + 1000*5) / 1e6 = (2500 + 2500 + 5000) / 1e6 = 0.01
    expect(estimateTokenUsageUsd(geminiUsage, GEMINI_PRICE)).toBeCloseTo(0.01, 9);
  });

  it('falls back to input rate when cacheRead/cacheWrite rates are omitted and clamps negative uncached input to 0', () => {
    const usage: WireTokenUsage = {
      inputTokens: 1_000,
      totalInputTokens: 1_000,
      cacheReadTokens: 1_500,
      cacheWriteTokens: 200,
      outputTokens: 100,
      reported: true,
    };
    // uncached = max(0, 1000 - 1500 - 200) = 0; cacheRead & cacheWrite use input rate (2)
    // (1500*2 + 200*2 + 100*4) / 1e6 = 0.0038
    expect(estimateTokenUsageUsd(usage, { input: 2, output: 4 })).toBeCloseTo(0.0038, 9);
  });

  it('returns null when usage.reported is false or ModelDescriptor.price is missing/invalid', () => {
    const reportedUsage: WireTokenUsage = {
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    };
    expect(estimateTokenUsageUsd({ ...reportedUsage, reported: false }, CLAUDE_PRICE)).toBeNull();
    expect(estimateTokenUsageUsd(reportedUsage, undefined)).toBeNull();
    expect(estimateTokenUsageUsd(reportedUsage, { input: -1, output: 10 })).toBeNull();
    expect(estimateTokenUsageUsd(reportedUsage, { input: Number.NaN, output: 10 })).toBeNull();
    expect(estimateTokenUsageUsd(reportedUsage, { input: 1, output: Number.POSITIVE_INFINITY })).toBeNull();
    expect(formatOptionalUsd(null)).toBe('--');
  });
});

describe('resolveModelPriceFromCatalog', () => {
  it('matches exact, trimmed/case-insensitive, provider-prefixed, and dated snapshot model IDs', () => {
    const catalog = [
      { id: 'anthropic/claude-opus-4-6', price: CLAUDE_PRICE },
      { id: 'openai/gpt-4.1', price: OPENAI_PRICE },
      { id: 'google/gemini-2.5-pro', price: GEMINI_PRICE },
      { id: 'openai/gpt-4.1-mini', price: { input: 0.4, output: 1.6 } },
    ];

    expect(resolveModelPriceFromCatalog(catalog, 'anthropic/claude-opus-4-6')).toEqual(CLAUDE_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, '  Anthropic/Claude-Opus-4-6  ')).toEqual(CLAUDE_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'claude-opus-4-6')).toEqual(CLAUDE_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'claude-opus-4-6-20260501')).toEqual(CLAUDE_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'anthropic/claude-opus-4-6-20260501')).toEqual(CLAUDE_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'gpt-4.1-2025-04-14')).toEqual(OPENAI_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'models/gemini-2.5-pro')).toEqual(GEMINI_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'cloud/google/gemini-2.5-pro-20260501')).toEqual(GEMINI_PRICE);
    expect(resolveModelPriceFromCatalog(catalog, 'gpt-4.1-mini-2025-04-14')).toEqual({ input: 0.4, output: 1.6 });
  });

  it('returns undefined on ambiguous bare-name matches or non-matching variant suffixes', () => {
    const ambiguousCatalog = [
      { id: 'anthropic/claude-opus-4-6', price: CLAUDE_PRICE },
      { id: 'vertex/claude-opus-4-6', price: { input: 5, output: 25 } },
      { id: 'openai/gpt-4.1', price: OPENAI_PRICE },
    ];

    expect(resolveModelPriceFromCatalog(ambiguousCatalog, 'claude-opus-4-6')).toBeUndefined();
    expect(resolveModelPriceFromCatalog(ambiguousCatalog, 'claude-opus-4-6-20260501')).toBeUndefined();
    expect(resolveModelPriceFromCatalog(ambiguousCatalog, 'anthropic/claude-opus-4-6-20260501')).toEqual(CLAUDE_PRICE);
    expect(resolveModelPriceFromCatalog(ambiguousCatalog, 'gpt-4.1-mini')).toBeUndefined();
    expect(resolveModelPriceFromCatalog(ambiguousCatalog, 'gpt-4.1-mini-2025-04-14')).toBeUndefined();
    expect(resolveModelPriceFromCatalog(ambiguousCatalog, '   ')).toBeUndefined();
    expect(resolveModelPriceFromCatalog(ambiguousCatalog, undefined)).toBeUndefined();
  });
});

describe('ephemeralStores accumulation, model switching, and tenant reset', () => {
  it('accumulates multi-run spend across mid-session model switches at run_done', () => {
    const sid = 'sess-switch';
    const prices = { 'claude-sonnet': CLAUDE_PRICE, 'gpt-5': OPENAI_PRICE };

    const proc1 = makeStreamProcessor(sid, 'claude-sonnet', prices);
    proc1.handleEvent({
      type: 'run_done',
      turnsExecuted: 1,
      resolvedModel: 'claude-sonnet',
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    } as never);

    const afterRun1 = getSessionRunUsage(sid);
    // Run 1: (10000*3 + 2000*15)/1e6 = 0.06
    expect(afterRun1?.lastRunCostUsd).toBeCloseTo(0.06, 9);
    expect(afterRun1?.sessionUsage?.totalCostUsd).toBeCloseTo(0.06, 9);
    expect(afterRun1?.sessionUsage?.hasUnpricedRuns).toBe(false);

    // Switch to gpt-5 on run 2
    const proc2 = makeStreamProcessor(sid, 'gpt-5', prices);
    proc2.handleEvent({
      type: 'run_done',
      turnsExecuted: 2,
      resolvedModel: 'gpt-5',
      usage: { inputTokens: 20_000, totalInputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 10_000, cacheWriteTokens: 0, reported: true },
    } as never);

    const afterRun2 = getSessionRunUsage(sid);
    // Run 2: (10000*2.5 + 10000*1.25 + 5000*10)/1e6 = (25000 + 12500 + 50000)/1e6 = 0.0875
    expect(afterRun2?.lastRunCostUsd).toBeCloseTo(0.0875, 9);
    expect(afterRun2?.sessionUsage?.totalCostUsd).toBeCloseTo(0.1475, 9);
    expect(afterRun2?.sessionUsage?.inputTokens).toBe(30_000);
    expect(afterRun2?.sessionUsage?.outputTokens).toBe(7_000);
    expect(afterRun2?.sessionUsage?.runCount).toBe(2);
    expect(afterRun2?.sessionUsage?.pricedRunCount).toBe(2);
    expect(afterRun2?.sessionUsage?.hasUnpricedRuns).toBe(false);

    // Switch to an unpriced local model on run 3
    const proc3 = makeStreamProcessor(sid, 'ollama/qwen', prices);
    proc3.handleEvent({
      type: 'run_done',
      turnsExecuted: 1,
      resolvedModel: 'ollama/qwen',
      usage: { inputTokens: 4_000, totalInputTokens: 4_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    } as never);

    const afterRun3 = getSessionRunUsage(sid);
    expect(afterRun3?.lastRunCostUsd).toBeNull();
    expect(afterRun3?.sessionUsage?.totalCostUsd).toBeCloseTo(0.1475, 9);
    expect(afterRun3?.sessionUsage?.hasUnpricedRuns).toBe(true);
    expect(afterRun3?.sessionUsage?.runCount).toBe(3);
    expect(afterRun3?.sessionUsage?.pricedRunCount).toBe(2);
  });

  it('falls back to ctx.initialModel price when resolvedModel misses on run_done', () => {
    const sid = 'sess-initial-fallback';
    const prices = { 'anthropic/claude-opus-4-6': CLAUDE_PRICE };
    const proc = makeStreamProcessor(sid, 'anthropic/claude-opus-4-6', prices);
    proc.handleEvent({
      type: 'run_done',
      turnsExecuted: 1,
      resolvedModel: 'upstream-backend-routed-opus',
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    } as never);

    const usage = getSessionRunUsage(sid);
    expect(usage?.lastRunCostUsd).toBeCloseTo(0.06, 9);
    expect(usage?.sessionUsage?.totalCostUsd).toBeCloseTo(0.06, 9);
    expect(usage?.sessionUsage?.hasUnpricedRuns).toBe(false);
  });

  it('clears per-session and aggregate totals on clearSessionRunUsage and resetEphemeralTenantStores', () => {
    recordSessionRunUsage('s1', {
      turnsExecuted: 1,
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: CLAUDE_PRICE,
    });
    recordSessionRunUsage('s2', {
      turnsExecuted: 1,
      usage: { inputTokens: 20_000, totalInputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: OPENAI_PRICE,
    });

    const agg = getLocalUsageAggregate();
    expect(agg.sessionCount).toBe(2);
    expect(agg.totalTokens).toBe(33_000);
    // s1: 0.045, s2: 0.07 => 0.115
    expect(agg.totalCostUsd).toBeCloseTo(0.115, 9);

    clearSessionRunUsage('s1');
    const afterClearOne = getLocalUsageAggregate();
    expect(afterClearOne.sessionCount).toBe(1);
    expect(afterClearOne.totalCostUsd).toBeCloseTo(0.07, 9);

    resetEphemeralTenantStores();
    const afterTenantReset = getLocalUsageAggregate();
    expect(afterTenantReset.sessionCount).toBe(0);
    expect(afterTenantReset.totalTokens).toBe(0);
    expect(afterTenantReset.totalCostUsd).toBeNull();
    expect(getSessionRunUsage('s2')).toBeUndefined();
  });
});

describe('ContextBreakdown & SettingsUsagePanel USD rendering', () => {
  it('renders tabular last-run and session USD cost in ContextBreakdown and omits rows when unpriced', () => {
    const sid = 'sess-ui';
    const store = makeMinimalStore(sid);
    const summary = computeContextUsageBreakdown(store, '');

    // Unpriced run: must not fabricate $0.00
    recordSessionRunUsage(sid, {
      turnsExecuted: 1,
      usage: { inputTokens: 5_000, totalInputTokens: 5_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    });
    const htmlUnpriced = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(htmlUnpriced).not.toContain('est. cost');
    expect(htmlUnpriced).not.toContain('$0.00');

    // Reset and record priced run
    clearSessionRunUsage(sid);
    recordSessionRunUsage(sid, {
      turnsExecuted: 1,
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: CLAUDE_PRICE,
    });
    const htmlPricedEn = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(htmlPricedEn).toContain('Last run · est. cost');
    expect(htmlPricedEn).toContain('Session total · est. cost');
    expect(htmlPricedEn).toContain('$0.06');

    const htmlPricedZh = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: false }));
    expect(htmlPricedZh).toContain('本轮预估费用');
    expect(htmlPricedZh).toContain('本会话累计费用');
    expect(htmlPricedZh).toContain('$0.06');
  });

  it('renders honest -- in SettingsUsagePanel local view when no priced runs exist, and shows in-memory spend once recorded', () => {
    const store = makeMinimalStore('sess-settings');
    const renderLocal = (locale: 'en' | 'zh') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(SettingsUsagePanel, { store, subView: 'local', onNavigate: () => {} }),
        ),
      );

    const htmlEmpty = renderLocal('en');
    expect(htmlEmpty).toContain('Active Session Tokens (In-Memory)');
    expect(htmlEmpty).toContain('Active Session Est. Spend (In-Memory)');
    expect(htmlEmpty).toContain('Workspace Tokens (In-Memory)');
    expect(htmlEmpty).toContain('Workspace Est. Spend (In-Memory)');
    expect(htmlEmpty).toContain('>--<');
    expect(htmlEmpty).not.toContain('$0.00');

    recordSessionRunUsage('sess-settings', {
      turnsExecuted: 1,
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: CLAUDE_PRICE,
    });
    const htmlWithSpendEn = renderLocal('en');
    expect(htmlWithSpendEn).toContain('12.0K');
    expect(htmlWithSpendEn).toContain('$0.06');

    const htmlWithSpendZh = renderLocal('zh');
    expect(htmlWithSpendZh).toContain('当前会话 Token（内存统计）');
    expect(htmlWithSpendZh).toContain('当前会话预估费用（内存统计）');
    expect(htmlWithSpendZh).toContain('工作区累计 Token（内存统计）');
    expect(htmlWithSpendZh).toContain('工作区预估费用（内存统计）');
    expect(htmlWithSpendZh).toContain('$0.06');
  });
});
