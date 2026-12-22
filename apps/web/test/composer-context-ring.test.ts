/**
 * Osmat — Unit regressions for fold-aware ComposerContextRing math, live compaction metadata parity,
 * memory over-subtraction fix, last-turn vs cumulative usage separation, and legacy session safety.
 * Author: Tanner
 */
import type { CompactionPayload, ContextEditPayload, SessionTreeEntry } from '@osmat/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextBreakdown,
  computeContextUsageBreakdown,
} from '../src/components/ComposerContextRing';
import {
  buildLiveCompactionEntries,
  clearSessionRunUsage,
  getSessionRunUsage,
  recordSessionRunUsage,
} from '../src/state/ephemeralStores';
import type { OsmatProductStore } from '../src/types/product';

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    streamingRun: null,
    quotes: [],
    models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', contextWindow: 200_000 }],
    selectedModelId: 'anthropic/claude-opus-4-6',
    skills: [],
    memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
    compiledPrompt: null,
    settings: { startInstruction: '', defaultModelId: 'anthropic/claude-opus-4-6' },
    clearQuotes: () => {},
    removeQuote: () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('ComposerContextRing fold/compaction math and usage separation', () => {
  const touchedSessions = new Set<string>();
  const track = (sid: string) => {
    touchedSessions.add(sid);
    return sid;
  };

  afterEach(() => {
    for (const sid of touchedSessions) clearSessionRunUsage(sid);
    touchedSessions.clear();
  });

  it('applies context_edit fold and omit entries with zero raw-output drift', () => {
    const rawToolOutput = 'X'.repeat(4000);
    const foldedSummary = '[Folded by context_checkpoint: large tool output]';
    const baseEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Inspect logs' },
      { id: 't1', parentId: 'u1', timestamp: '2026-12-22T00:00:01Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'exec_shell', content: rawToolOutput },
      { id: 't2', parentId: 't1', timestamp: '2026-12-22T00:00:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', content: 'Y'.repeat(1600) },
    ];

    const before = computeContextUsageBreakdown(makeStore({
      activeSession: { sessionId: 'sess-fold', title: 'Fold', entries: baseEntries, activeLeafId: 't2', todos: [] } as never,
    }), '');

    const editedEntries: SessionTreeEntry[] = [
      ...baseEntries,
      {
        id: 'ce1',
        parentId: 't2',
        timestamp: '2026-12-22T00:00:03Z',
        kind: 'context_edit',
        harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 't1', action: 'fold', foldedSummary, savedTokens: 1000 },
        tokenEstimate: 0,
      },
      {
        id: 'ce2',
        parentId: 'ce1',
        timestamp: '2026-12-22T00:00:04Z',
        kind: 'context_edit',
        harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 't2', action: 'omit', savedTokens: 420 },
        tokenEstimate: 0,
      },
    ];

    const after = computeContextUsageBreakdown(makeStore({
      activeSession: { sessionId: 'sess-fold', title: 'Fold', entries: editedEntries, activeLeafId: 'ce2', todos: [] } as never,
    }), '');

    const toolsBefore = before.segments.find((s) => s.id === 'tools')!.tokens;
    const toolsAfter = after.segments.find((s) => s.id === 'tools')!.tokens;
    const expectedFoldedTokens = Math.ceil(foldedSummary.length / 3.8);
    expect(toolsBefore).toBeGreaterThan(1400);
    expect(toolsAfter).toBe(expectedFoldedTokens);
  });

  it('does not double-subtract memoryTokens when memory exceeds 40% of compiledTotal', () => {
    const compaction: CompactionPayload = {
      trigger: 'threshold',
      goal: 'Ship fix',
      constraints: [],
      done: ['Step 1'],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: [],
      modifiedFiles: [],
      tokensBefore: 8000,
      tokensAfter: 3500,
      firstKeptEntryId: null,
    };
    const store = makeStore({
      memory: { memoryEntries: [], userEntries: [], memoryChars: 3000, memoryLimit: 4000, userChars: 0, userLimit: 1375, updatedAt: '' },
      compiledPrompt: {
        layers: [],
        combinedText: '',
        systemBlocks: [],
        totalTokens: 2000,
        stablePrefixHash: 'abc',
        cachePrefixPreserved: true,
        compiledAt: '2026-12-22T00:00:00Z',
        activeSkillIds: [],
      },
      activeSession: {
        sessionId: 'sess-mem',
        title: 'Mem',
        entries: [
          { id: 'c1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Summary', compaction },
        ],
        activeLeafId: 'c1',
        todos: [],
      } as never,
    });

    const summary = computeContextUsageBreakdown(store, '');
    const sys = summary.segments.find((s) => s.id === 'system')!.tokens;
    const mem = summary.segments.find((s) => s.id === 'memory')!.tokens;
    const msgs = summary.segments.find((s) => s.id === 'messages')!.tokens;
    expect(mem).toBe(1000);
    expect(sys).toBe(1200);
    // compactedBaseTokens = 3500 - compiledTotal(2000) = 1500 (not 3500 - 1200 - 1000 = 1300)
    expect(msgs).toBe(1500);
  });

  it('keeps live compaction_done totals identical to cold session reload and respects firstKeptEntryId', () => {
    const preEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old turn '.repeat(200) },
      { id: 'u2', parentId: 'u1', timestamp: '2026-12-22T00:01:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Kept turn prompt' },
      { id: 't2', parentId: 'u2', timestamp: '2026-12-22T00:01:05Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', content: 'Z'.repeat(3000) },
    ];
    const edits: ContextEditPayload[] = [
      { targetEntryId: 't2', action: 'fold', foldedSummary: '[Folded read_file]', savedTokens: 760 },
    ];
    const compaction: CompactionPayload = {
      trigger: 'manual',
      goal: 'Continue',
      constraints: [],
      done: ['Kept turn'],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: [],
      modifiedFiles: [],
      tokensBefore: 5200,
      tokensAfter: 2900,
      firstKeptEntryId: 'u2',
    };

    const liveAppended = buildLiveCompactionEntries({
      runId: 'run-1',
      parentId: 't2',
      harnessMode: 'pi-sovereign',
      trigger: compaction.trigger,
      tokensBefore: compaction.tokensBefore,
      tokensAfter: compaction.tokensAfter,
      summary: 'Checkpoint summary',
      compaction,
      edits,
      nowMs: 1700000000000,
    });
    const followUp: SessionTreeEntry = {
      id: 'u3',
      parentId: liveAppended.at(-1)!.id,
      timestamp: '2026-12-22T00:02:00Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Next question after compaction',
    };

    const liveEntries = [...preEntries, ...liveAppended, followUp];
    const reloadedEntries: SessionTreeEntry[] = [
      ...preEntries,
      { id: 'persisted_edit_1', parentId: 't2', timestamp: '2026-12-22T00:01:10Z', kind: 'context_edit', harnessMode: 'pi-sovereign', contextEdit: edits[0], tokenEstimate: 0 },
      { id: 'persisted_c1', parentId: 'persisted_edit_1', timestamp: '2026-12-22T00:01:11Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Checkpoint summary', compaction },
      { ...followUp, parentId: 'persisted_c1' },
    ];

    const compiledPrompt = {
      layers: [],
      combinedText: '',
      systemBlocks: [],
      totalTokens: 2000,
      stablePrefixHash: 'h1',
      cachePrefixPreserved: true,
      compiledAt: '2026-12-22T00:00:00Z',
      activeSkillIds: [],
    };

    const liveSummary = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-parity', title: 'Parity', entries: liveEntries, activeLeafId: 'u3', todos: [] } as never,
    }), '');
    const reloadedSummary = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-parity', title: 'Parity', entries: reloadedEntries, activeLeafId: 'u3', todos: [] } as never,
    }), '');

    expect(liveSummary.usedTokens).toBe(reloadedSummary.usedTokens);
    expect(liveSummary.segments).toEqual(reloadedSummary.segments);

    // When tokensAfter is 0/absent but firstKeptEntryId is present, kept turns remain accounted for and folded
    const fallbackCompaction: CompactionPayload = { ...compaction, tokensAfter: 0 };
    const fallbackEntries: SessionTreeEntry[] = [
      ...preEntries,
      { id: 'ce_fb', parentId: 't2', timestamp: '2026-12-22T00:01:10Z', kind: 'context_edit', harnessMode: 'pi-sovereign', contextEdit: edits[0], tokenEstimate: 0 },
      { id: 'c_fb', parentId: 'ce_fb', timestamp: '2026-12-22T00:01:11Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Checkpoint summary', compaction: fallbackCompaction },
    ];
    const fallbackSummary = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-fb', title: 'Fallback', entries: fallbackEntries, activeLeafId: 'c_fb', todos: [] } as never,
    }), '');
    expect(fallbackSummary.segments.find((s) => s.id === 'tools')!.tokens).toBe(Math.ceil('[Folded read_file]'.length / 3.8));
    expect(fallbackSummary.segments.find((s) => s.id === 'messages')!.tokens).toBeGreaterThan(
      Math.ceil('Checkpoint summary'.length / 3.8),
    );
  });

  it('separates estimated context, last-turn provider usage, and cumulative run usage, and preserves usage on /compact', () => {
    const sid = track('sess-usage-sep');
    recordSessionRunUsage(sid, {
      turnsExecuted: 4,
      usage: { inputTokens: 8000, outputTokens: 1200, cacheInputTokens: 20800, cacheReadTokens: 12000, cacheWriteTokens: 800 },
      lastTurnUsage: { inputTokens: 1600, outputTokens: 320, cacheInputTokens: 6400, cacheReadTokens: 4800, cacheWriteTokens: 400 },
    });

    // Manual /compact emits turnsExecuted === 0 and must not overwrite or clear stored usage
    recordSessionRunUsage(sid, {
      turnsExecuted: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const stored = getSessionRunUsage(sid);
    expect(stored?.lastTurnUsage?.cacheInputTokens).toBe(6400);
    expect(stored?.totalUsage?.cacheInputTokens).toBe(20800);

    const store = makeStore({
      activeSession: {
        sessionId: sid,
        title: 'Usage',
        entries: [{ id: 'u1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Hello' }],
        activeLeafId: 'u1',
        todos: [],
      } as never,
    });
    const summary = computeContextUsageBreakdown(store, '');

    const htmlEn = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(htmlEn).toContain('Estimated context');
    expect(htmlEn).toContain('Last turn · prompt');
    expect(htmlEn).toContain('6.4k');
    expect(htmlEn).toContain('Last turn · cache hits');
    expect(htmlEn).toContain('4.8k / 6.4k');
    expect(htmlEn).toContain('Last turn · cache writes');
    expect(htmlEn).toContain('Run total · billed');
    expect(htmlEn).toContain('21k in / 1.2k out');
    expect(htmlEn).not.toContain('NaN');

    const htmlZh = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: false }));
    expect(htmlZh).toContain('当前上下文估算');
    expect(htmlZh).toContain('末轮请求 · 输入');
    expect(htmlZh).toContain('末轮请求 · 缓存命中');
    expect(htmlZh).toContain('本轮累计 · 总计');
    expect(htmlZh).not.toContain('NaN');
  });

  it('renders legacy sessions without compaction metadata or lastTurnUsage without NaN or errors', () => {
    const sid = track('sess-legacy');
    const store = makeStore({
      activeSession: {
        sessionId: sid,
        title: 'Legacy',
        entries: [
          { id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Legacy prompt' },
          { id: 'c1', parentId: 'e1', timestamp: '2026-01-01T00:01:00Z', kind: 'compaction', harnessMode: 'auto', content: 'Legacy summary' },
          { id: 'e2', parentId: 'c1', timestamp: '2026-01-01T00:02:00Z', kind: 'assistant', harnessMode: 'auto', content: 'Legacy reply' },
        ],
        activeLeafId: 'e2',
        todos: [],
      } as never,
    });

    const summary = computeContextUsageBreakdown(store, '');
    expect(Number.isFinite(summary.usedTokens)).toBe(true);
    expect(Number.isFinite(summary.pct)).toBe(true);
    expect(Number.isFinite(summary.freeTokens)).toBe(true);

    const html = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(html).toContain('Estimated context');
    expect(html).not.toContain('NaN');
  });
});
