/**
 * Behavioral regression suite for:
 * 1. Reactive `ephemeralStores` local usage subscriptions (`subscribeLocalUsage`, unreported-run state)
 * 2. Parallel compare target usage & cost recording (`recordCompareTargetUsage` on `compare_target_done`)
 * 3. `SettingsUsagePanel` active-session vs workspace-aggregate scope separation & `Unavailable`/`未提供` rendering
 * 4. `MultiModelCompareGroup` historical compare card persisted `usage` & `ttftMs` rendering + legacy compatibility
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession, SessionTreeEntry, WireTokenUsage } from '@osmat/protocol';
import { ContextBreakdown, computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import { buildCompareSiblingMap, MultiModelCompareGroup } from '../src/components/MultiModelCompareGroup';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { I18nProvider } from '../src/i18n/messages';
import { resolveTotalPromptTokens } from '../src/lib/usageCost';
import { recordCompareTargetUsage } from '../src/state/compareRunActions';
import {
  clearSessionRunUsage,
  getLocalUsageAggregate,
  getLocalUsageVersion,
  getSessionRunUsage,
  recordSessionRunUsage,
  resetEphemeralTenantStores,
  subscribeLocalUsage,
} from '../src/state/ephemeralStores';
import type { OsmatProductStore } from '../src/types/product';

const SAMPLE_MODELS: ModelDescriptor[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    displayName: 'Claude Sonnet 4',
    provider: 'anthropic',
    contextWindow: 200_000,
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    id: 'openai/gpt-5',
    displayName: 'GPT-5',
    provider: 'openai',
    contextWindow: 128_000,
    price: { input: 2.5, output: 10, cacheRead: 1.25 },
  },
];

const MODEL_BY_ID = new Map<string, ModelDescriptor>(SAMPLE_MODELS.map((m) => [m.id, m]));

function makeSession(sessionId: string): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'anthropic/claude-sonnet-4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    entries: [
      {
        id: `${sessionId}-u1`,
        parentId: null,
        timestamp: '2026-12-28T00:00:00.000Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Hello',
      },
    ],
    todos: [],
  };
}

function makeStore(activeSession: PersistentChatSession, allSessions: PersistentChatSession[]): OsmatProductStore {
  return {
    activeSession,
    sessions: allSessions,
    checkpoints: [],
    models: SAMPLE_MODELS,
    selectedModelId: activeSession.modelId,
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

function renderSettingsLocalRows(store: OsmatProductStore, locale: 'en' | 'zh'): Map<string, string> {
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(SettingsUsagePanel, { store, subView: 'local', onNavigate: () => {} }),
    ),
  );
  const rows = new Map<string, string>();
  const rowRe = /<span class="ht-row-title">([^<]+)<\/span><\/span><span class="ht-row-value tabular">([^<]+)<\/span>/g;
  for (const match of html.matchAll(rowRe)) {
    rows.set(match[1]!, match[2]!);
  }
  return rows;
}

afterEach(() => {
  resetEphemeralTenantStores();
});

describe('ephemeralStores reactive usage subscriptions & unreported-run tracking', () => {
  it('notifies subscribers on record, clear, and tenant reset and stops after unsubscribe', () => {
    const onChange = vi.fn();
    const unsub = subscribeLocalUsage(onChange);
    const v0 = getLocalUsageVersion();

    recordSessionRunUsage('s1', {
      turnsExecuted: 1,
      usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: SAMPLE_MODELS[0]!.price,
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(getLocalUsageVersion()).toBe(v0 + 1);

    clearSessionRunUsage('s1');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(getSessionRunUsage('s1')).toBeUndefined();

    // Clearing an already-empty session does not emit a redundant notification
    clearSessionRunUsage('s1');
    expect(onChange).toHaveBeenCalledTimes(2);

    recordSessionRunUsage('s2', {
      turnsExecuted: 1,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false },
    });
    expect(onChange).toHaveBeenCalledTimes(3);

    const agg = getLocalUsageAggregate();
    expect(agg.runCount).toBe(1);
    expect(agg.reportedRunCount).toBe(0);
    expect(agg.hasUnreportedRuns).toBe(true);
    expect(agg.totalTokens).toBe(0);
    expect(agg.totalCostUsd).toBeNull();

    resetEphemeralTenantStores();
    expect(onChange).toHaveBeenCalledTimes(4);

    unsub();
    recordSessionRunUsage('s3', {
      turnsExecuted: 1,
      usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    });
    expect(onChange).toHaveBeenCalledTimes(4);
  });
});

describe('compareRunActions usage accounting on compare_target_done', () => {
  it('counts successful targets without telemetry as unreported, not as free or failed runs', () => {
    const target = { type: 'compare_target_done' as const, modelId: 'openai/gpt-5', usage: null };
    expect(recordCompareTargetUsage('mixed', { ...target, ok: false }, SAMPLE_MODELS)).toBe(false);
    expect(recordCompareTargetUsage('mixed', { ...target, ok: true }, SAMPLE_MODELS)).toBe(true);
    expect(getLocalUsageAggregate()).toMatchObject({
      runCount: 1, reportedRunCount: 0, hasUnreportedRuns: true, totalCostUsd: null,
    });
    recordCompareTargetUsage('mixed', {
      ...target, ok: true,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    }, SAMPLE_MODELS);
    expect(getLocalUsageAggregate()).toMatchObject({
      runCount: 2, reportedRunCount: 1, hasUnreportedRuns: true, totalTokens: 15,
    });
    const session = makeSession('mixed');
    const rows = renderSettingsLocalRows(makeStore(session, [session]), 'zh');
    expect(rows.get('当前会话 Token（内存统计）')).toContain('（部分）');
    expect(rows.get('工作区累计 Token（内存统计）')).toContain('（部分）');
  });

  it('records per-target token usage and estimated USD cost using catalog pricing', () => {
    const onChange = vi.fn();
    const unsub = subscribeLocalUsage(onChange);
    try {
      const recorded1 = recordCompareTargetUsage(
        'sess-cmp',
        {
          type: 'compare_target_done',
          modelId: 'anthropic/claude-sonnet-4',
          resolvedModel: 'claude-sonnet-4-20260501',
          usage: {
            inputTokens: 1_000,
            cacheInputTokens: 5_500,
            cacheReadTokens: 4_000,
            cacheWriteTokens: 500,
            outputTokens: 200,
            reported: true,
          },
        },
        SAMPLE_MODELS,
      );
      const recorded2 = recordCompareTargetUsage(
        'sess-cmp',
        {
          type: 'compare_target_done',
          modelId: 'openai/gpt-5',
          resolvedModel: 'upstream-routed-unknown',
          usage: {
            inputTokens: 10_000,
            totalInputTokens: 10_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 2_000,
            reported: true,
          },
        },
        SAMPLE_MODELS,
      );
      const ignored = recordCompareTargetUsage(
        'sess-cmp',
        {
          type: 'compare_target_done',
          modelId: 'openai/gpt-5',
          usage: null,
        },
        SAMPLE_MODELS,
      );

      expect(recorded1).toBe(true);
      expect(recorded2).toBe(true);
      expect(ignored).toBe(false);
      expect(onChange).toHaveBeenCalledTimes(2);

      const snap = getSessionRunUsage('sess-cmp');
      expect(snap?.sessionUsage?.runCount).toBe(2);
      expect(snap?.sessionUsage?.inputTokens).toBe(15_500);
      expect(snap?.sessionUsage?.outputTokens).toBe(2_200);
      // Target 1: 0.009075, Target 2: (10000*2.5 + 2000*10)/1e6 = 0.045 => 0.054075
      expect(snap?.sessionUsage?.totalCostUsd).toBeCloseTo(0.054075, 9);

      const agg = getLocalUsageAggregate();
      expect(agg.totalTokens).toBe(17_700);
      expect(agg.totalCostUsd).toBeCloseTo(0.054075, 9);
    } finally {
      unsub();
    }
  });

  it('produces identical prompt token counts in usageCost and ContextBreakdown for Anthropic cacheInputTokens payloads', () => {
    const usage: WireTokenUsage = {
      inputTokens: 1_000,
      cacheInputTokens: 5_500,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 500,
      outputTokens: 200,
      reported: true,
    };
    expect(resolveTotalPromptTokens(usage)).toBe(5_500);

    const session = makeSession('sess-parity');
    const store = makeStore(session, [session]);
    recordSessionRunUsage('sess-parity', {
      turnsExecuted: 1,
      usage,
      lastTurnUsage: usage,
      price: SAMPLE_MODELS[0]!.price,
    });
    const summary = computeContextUsageBreakdown(store, '');
    const html = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(html).toContain('5.5k');
    expect(html).toContain('$0.0091');
  });

  it('preserves inputTokens in ContextBreakdown and cumulative cost when aggregated cacheInputTokens < inputTokens', () => {
    const usage: WireTokenUsage = {
      inputTokens: 1_200,
      cacheInputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20,
      reported: true,
    };
    expect(resolveTotalPromptTokens(usage)).toBe(1_200);

    const session = makeSession('sess-partial-cache');
    const store = makeStore(session, [session]);
    recordSessionRunUsage('sess-partial-cache', {
      turnsExecuted: 2,
      usage,
      price: SAMPLE_MODELS[1]!.price,
    });
    const summary = computeContextUsageBreakdown(store, '');
    const html = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(html).toContain('1.2k in / 20 out');
    expect(html).toContain('$0.0032');
  });
});

describe('SettingsUsagePanel scope separation and unreported-run rendering', () => {
  it('separates active session totals from workspace aggregate totals', () => {
    const s1 = makeSession('s-active');
    const s2 = makeSession('s-other');
    const store = makeStore(s1, [s1, s2]);

    recordSessionRunUsage('s-active', {
      turnsExecuted: 1,
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: SAMPLE_MODELS[0]!.price,
    });
    recordSessionRunUsage('s-other', {
      turnsExecuted: 1,
      usage: { inputTokens: 20_000, totalInputTokens: 20_000, outputTokens: 4_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      price: SAMPLE_MODELS[1]!.price,
    });

    const rowsEn = renderSettingsLocalRows(store, 'en');
    expect(rowsEn.get('Active Session Tokens (In-Memory)')).toBe('12.0K');
    expect(rowsEn.get('Active Session Est. Spend (In-Memory)')).toBe('$0.06');
    expect(rowsEn.get('Workspace Tokens (In-Memory)')).toBe('36.0K');
    // s1: 0.06, s2: (20000*2.5 + 4000*10)/1e6 = 0.09 => 0.15
    expect(rowsEn.get('Workspace Est. Spend (In-Memory)')).toBe('$0.15');
  });

  it('renders -- when no runs exist and Unavailable / 未提供 when runs complete with reported === false', () => {
    const s1 = makeSession('s-unreported');
    const store = makeStore(s1, [s1]);

    const emptyEn = renderSettingsLocalRows(store, 'en');
    expect(emptyEn.get('Active Session Tokens (In-Memory)')).toBe('--');
    expect(emptyEn.get('Active Session Est. Spend (In-Memory)')).toBe('--');
    expect(emptyEn.get('Workspace Tokens (In-Memory)')).toBe('--');
    expect(emptyEn.get('Workspace Est. Spend (In-Memory)')).toBe('--');

    recordSessionRunUsage('s-unreported', {
      turnsExecuted: 1,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false },
      price: SAMPLE_MODELS[0]!.price,
    });

    const unrepEn = renderSettingsLocalRows(store, 'en');
    expect(unrepEn.get('Active Session Tokens (In-Memory)')).toBe('Unavailable');
    expect(unrepEn.get('Active Session Est. Spend (In-Memory)')).toBe('Unavailable');
    expect(unrepEn.get('Workspace Tokens (In-Memory)')).toBe('Unavailable');
    expect(unrepEn.get('Workspace Est. Spend (In-Memory)')).toBe('Unavailable');

    const unrepZh = renderSettingsLocalRows(store, 'zh');
    expect(unrepZh.get('当前会话 Token（内存统计）')).toBe('未提供');
    expect(unrepZh.get('当前会话预估费用（内存统计）')).toBe('未提供');
    expect(unrepZh.get('工作区累计 Token（内存统计）')).toBe('未提供');
    expect(unrepZh.get('工作区预估费用（内存统计）')).toBe('未提供');
  });
});

describe('MultiModelCompareGroup historical persisted telemetry', () => {
  it('renders persisted usage and ttftMs on historical compare cards while keeping legacy entries compatible', () => {
    const entries: SessionTreeEntry[] = [
      {
        id: 'u1',
        parentId: null,
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Compare models',
        timestamp: '2026-12-28T00:00:00.000Z',
      },
      {
        id: 'a1',
        parentId: 'u1',
        compareGroupId: 'cmp_hist_1',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        modelId: 'anthropic/claude-sonnet-4',
        content: 'Claude answer',
        timestamp: '2026-12-28T00:00:01.500Z',
        ttftMs: 420,
        usage: {
          inputTokens: 1_200,
          outputTokens: 345,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      },
      {
        id: 'a2',
        parentId: 'u1',
        compareGroupId: 'cmp_hist_1',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        modelId: 'openai/gpt-5',
        content: 'Legacy GPT answer without usage/ttft',
        timestamp: '2026-12-28T00:00:02.000Z',
      },
    ];

    const siblingMap = buildCompareSiblingMap(entries);
    const group = siblingMap.get('a1');
    expect(group).toBeDefined();

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MultiModelCompareGroup, {
          mode: 'historical',
          historicalGroup: group,
          userTimestamp: '2026-12-28T00:00:00.000Z',
          activeEntryId: 'a1',
          modelById: MODEL_BY_ID,
          isMobile: false,
          showReasoning: false,
        }),
      ),
    );

    expect(html).toContain('TTFT 420ms');
    expect(html).toContain('345 tok');
    expect(html).toContain('Legacy GPT answer without usage/ttft');
  });
});
