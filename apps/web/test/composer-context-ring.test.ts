/**
 * Osmat — Unit regressions for fold-aware ComposerContextRing math, live compaction metadata parity,
 * memory over-subtraction fix, last-turn vs cumulative usage separation, redundant-row omission,
 * and reported:false honest telemetry.
 * Author: Tanner
 */
import { ESTIMATED_TOKENS_PER_IMAGE } from '@osmat/harness';
import type { CompactionPayload, ContextEditPayload, SessionTreeEntry } from '@osmat/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextBreakdown,
  computeContextUsageBreakdown,
} from '../src/components/ComposerContextRing';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import {
  buildLiveCompactionEntries,
  clearSessionRunUsage,
  getSessionRunUsage,
  lastUsageBySession,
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

  it('uses the actual declared small context window instead of overstating available capacity', () => {
    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 4000, stablePrefixHash: 'abc',
      cachePrefixPreserved: true, compiledAt: '2026-12-22T00:00:00Z', activeSkillIds: [], activeToolNames: [],
    };
    const summaryFor = (contextWindow: number | undefined) => computeContextUsageBreakdown(makeStore({
      models: [{ id: 'small', displayName: 'Small', provider: 'openai', contextWindow }] as never,
      selectedModelId: 'small',
      compiledPrompt,
    }), '');
    const small = summaryFor(4096);
    expect(small).toMatchObject({ maxTokens: 4096, usedTokens: 4000, freeTokens: 96 });
    expect(small.pct).toBeCloseTo(97.65625);
    for (const invalid of [undefined, 0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(summaryFor(invalid).maxTokens).toBe(200_000);
    }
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
        id: 'ce1', parentId: 't2', timestamp: '2026-12-22T00:00:03Z', kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 't1', action: 'fold', foldedSummary, savedTokens: 1000 }, tokenEstimate: 0,
      },
      {
        id: 'ce2', parentId: 'ce1', timestamp: '2026-12-22T00:00:04Z', kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 't2', action: 'omit', savedTokens: 420 }, tokenEstimate: 0,
      },
    ];

    const after = computeContextUsageBreakdown(makeStore({
      activeSession: { sessionId: 'sess-fold', title: 'Fold', entries: editedEntries, activeLeafId: 'ce2', todos: [] } as never,
    }), '');

    expect(before.segments.find((s) => s.id === 'tools')!.tokens).toBeGreaterThan(1400);
    expect(after.segments.find((s) => s.id === 'tools')!.tokens).toBe(Math.ceil(foldedSummary.length / 3.8));
  });

  it('does not double-subtract memoryTokens when memory exceeds 40% of compiledTotal', () => {
    const compaction: CompactionPayload = {
      trigger: 'threshold', goal: 'Ship fix', constraints: [], done: ['Step 1'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 8000, tokensAfter: 3500, firstKeptEntryId: null,
    };
    const store = makeStore({
      memory: { memoryEntries: [], userEntries: [], memoryChars: 3000, memoryLimit: 4000, userChars: 0, userLimit: 1375, updatedAt: '' },
      compiledPrompt: {
        layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, stablePrefixHash: 'abc',
        cachePrefixPreserved: true, compiledAt: '2026-12-22T00:00:00Z', activeSkillIds: [], activeToolNames: [],
      },
      activeSession: {
        sessionId: 'sess-mem', title: 'Mem', activeLeafId: 'c1', todos: [],
        entries: [{ id: 'c1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Summary', compaction }],
      } as never,
    });

    const summary = computeContextUsageBreakdown(store, '');
    expect(summary.segments.find((s) => s.id === 'memory')!.tokens).toBe(1000);
    expect(summary.segments.find((s) => s.id === 'system')!.tokens).toBe(1000);
    expect(summary.segments.find((s) => s.id === 'messages')!.tokens).toBe(1500);
    expect(summary.usedTokens).toBe(3500);
  });

  it('skips foldOnly compaction entries and preserves tool tokens with context_edit applied', () => {
    const foldedSummary = '[Folded exec_shell]';
    const foldOnlyCompaction: CompactionPayload = {
      trigger: 'threshold', goal: 'Fold old outputs', constraints: [], done: [], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 4200, tokensAfter: 2200, firstKeptEntryId: 'u1', foldOnly: true,
    };
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Check logs', tokenEstimate: 20 },
      { id: 't1', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'exec_shell', content: 'X'.repeat(2000), tokenEstimate: 500 },
      { id: 't2', parentId: 't1', timestamp: '2026-12-25T00:00:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', content: 'Y'.repeat(300), tokenEstimate: 98 },
      {
        id: 'ce1', parentId: 't2', timestamp: '2026-12-25T00:00:03Z', kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 't1', action: 'fold', foldedSummary, savedTokens: 495 }, tokenEstimate: 0,
      },
      {
        id: 'c1', parentId: 'ce1', timestamp: '2026-12-25T00:00:04Z', kind: 'compaction', harnessMode: 'pi-sovereign',
        content: 'Fold checkpoint', compaction: foldOnlyCompaction,
      },
    ];

    const summary = computeContextUsageBreakdown(makeStore({
      compiledPrompt: {
        layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, stablePrefixHash: 'h-fold',
        cachePrefixPreserved: true, compiledAt: '2026-12-25T00:00:00Z', activeSkillIds: [], activeToolNames: [],
      },
      activeSession: { sessionId: 'sess-fold-only', title: 'Fold Only', entries, activeLeafId: 'c1', todos: [] } as never,
    }), '');

    const expectedFoldedTokens = Math.ceil(foldedSummary.length / 3.8);
    expect(summary.segments.find((s) => s.id === 'tools')!.tokens).toBe(expectedFoldedTokens + 98);
    expect(summary.segments.find((s) => s.id === 'messages')!.tokens).toBe(20);
  });

  it('reallocates kept tool tokens from compactedBaseTokens on full compaction with tokensAfter', () => {
    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, stablePrefixHash: 'h-kept',
      cachePrefixPreserved: true, compiledAt: '2026-12-25T00:00:00Z', activeSkillIds: [], activeToolNames: [],
    };
    const compaction: CompactionPayload = {
      trigger: 'threshold', goal: 'Continue work', constraints: [], done: ['Done'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 6000, tokensAfter: 3000, firstKeptEntryId: 'u2',
    };
    const baseEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old', tokenEstimate: 400 },
      { id: 'u2', parentId: 'u1', timestamp: '2026-12-25T00:01:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Kept prompt', tokenEstimate: 50 },
      { id: 'tc1', parentId: 'u2', timestamp: '2026-12-25T00:01:01Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'read_file', content: '', tokenEstimate: 40 },
      { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-25T00:01:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', content: 'Body', tokenEstimate: 260 },
      { id: 'c1', parentId: 'tr1', timestamp: '2026-12-25T00:01:03Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Summary', compaction },
      { id: 'u3', parentId: 'c1', timestamp: '2026-12-25T00:02:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Next', tokenEstimate: 30 },
    ];

    const summary = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-kept-tools', title: 'Kept Tools', entries: baseEntries, activeLeafId: 'u3', todos: [] } as never,
    }), '');

    // compactedBaseTokens = 3000 - 2000 = 1000; kept tools = 40 + 260 = 300 -> messages = 700 + 30, tools = 300
    expect(summary.segments.find((s) => s.id === 'tools')!.tokens).toBe(300);
    expect(summary.segments.find((s) => s.id === 'messages')!.tokens).toBe(730);
    expect(summary.usedTokens).toBe(3030);

    // Post-compaction context_edit omitting a kept tool entry reduces both toolsTokens and total usedTokens
    const withPostEdit: SessionTreeEntry[] = [
      ...baseEntries,
      {
        id: 'ce_post', parentId: 'u3', timestamp: '2026-12-25T00:02:01Z', kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 'tr1', action: 'omit', savedTokens: 260 }, tokenEstimate: 0,
      },
    ];
    const editedSummary = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-kept-edit', title: 'Kept Edit', entries: withPostEdit, activeLeafId: 'ce_post', todos: [] } as never,
    }), '');
    expect(editedSummary.segments.find((s) => s.id === 'tools')!.tokens).toBe(40);
    expect(editedSummary.segments.find((s) => s.id === 'messages')!.tokens).toBe(730);
    expect(editedSummary.usedTokens).toBe(2770);

    // Unknown firstKeptEntryId falls back to latestCompactionIdx + 1 with zero kept tool reallocation
    const unknownKeptEntries: SessionTreeEntry[] = [
      ...baseEntries.slice(0, 4),
      {
        ...baseEntries[4]!,
        compaction: { ...compaction, firstKeptEntryId: 'missing-id' },
      },
      baseEntries[5]!,
    ];
    const unknownKeptSummary = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-unknown-kept', title: 'Unknown Kept', entries: unknownKeptEntries, activeLeafId: 'u3', todos: [] } as never,
    }), '');
    expect(unknownKeptSummary.segments.find((s) => s.id === 'tools')!.tokens).toBe(0);
    expect(unknownKeptSummary.segments.find((s) => s.id === 'messages')!.tokens).toBe(1030);
  });

  it('reduces total context on foldOnly compaction after full compaction while keeping full cutoff and tool split', () => {
    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, stablePrefixHash: 'h-full-fold',
      cachePrefixPreserved: true, compiledAt: '2026-12-25T00:00:00Z', activeSkillIds: [], activeToolNames: [],
    };
    const fullCompaction: CompactionPayload = {
      trigger: 'threshold', goal: 'Continue work', constraints: [], done: ['Full summary'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 7000, tokensAfter: 3000, firstKeptEntryId: 'u2',
    };
    const foldedSummary = 'F'.repeat(76); // ceil(76 / 3.8) = 20 tokens
    const foldOnlyCompaction: CompactionPayload = {
      trigger: 'threshold', goal: 'Continue work', constraints: [], done: ['Full summary'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 3000, tokensAfter: 2220, firstKeptEntryId: 'u2', foldOnly: true,
    };

    const fullEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old', tokenEstimate: 500 },
      { id: 'u2', parentId: 'u1', timestamp: '2026-12-25T00:01:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Kept', tokenEstimate: 50 },
      { id: 'tr1', parentId: 'u2', timestamp: '2026-12-25T00:01:01Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'exec_shell', content: 'X'.repeat(3000), tokenEstimate: 800 },
      { id: 'c_full', parentId: 'tr1', timestamp: '2026-12-25T00:01:02Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Full summary', compaction: fullCompaction },
    ];

    const afterFull = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-full-fold', title: 'Full->Fold', entries: fullEntries, activeLeafId: 'c_full', todos: [] } as never,
    }), '');
    expect(afterFull.usedTokens).toBe(3000);
    expect(afterFull.segments.find((s) => s.id === 'tools')!.tokens).toBe(800);
    expect(afterFull.segments.find((s) => s.id === 'messages')!.tokens).toBe(200);

    const chainedEntries: SessionTreeEntry[] = [
      ...fullEntries,
      {
        id: 'ce_fold', parentId: 'c_full', timestamp: '2026-12-25T00:02:00Z', kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 'tr1', action: 'fold', foldedSummary, savedTokens: 780 }, tokenEstimate: 0,
      },
      {
        id: 'c_fold', parentId: 'ce_fold', timestamp: '2026-12-25T00:02:01Z', kind: 'compaction', harnessMode: 'pi-sovereign',
        content: 'Fold checkpoint', compaction: foldOnlyCompaction,
      },
    ];

    const afterFold = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-full-fold', title: 'Full->Fold', entries: chainedEntries, activeLeafId: 'c_fold', todos: [] } as never,
    }), '');
    expect(afterFold.usedTokens).toBe(2220);
    expect(afterFold.segments.find((s) => s.id === 'tools')!.tokens).toBe(20);
    expect(afterFold.segments.find((s) => s.id === 'messages')!.tokens).toBe(200);

    // When foldOnly lacks a valid tokensAfter, metering stays anchored at C1 and deducts post-C1 fold savings from compactedBaseTokens
    const foldWithoutTokensAfterEntries: SessionTreeEntry[] = [
      ...chainedEntries.slice(0, -1),
      {
        ...chainedEntries.at(-1)!,
        compaction: { ...foldOnlyCompaction, tokensAfter: 0 },
      },
    ];
    const afterFoldFallback = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-full-fold-fallback', title: 'Full->Fold(0)', entries: foldWithoutTokensAfterEntries, activeLeafId: 'c_fold', todos: [] } as never,
    }), '');
    expect(afterFoldFallback.usedTokens).toBe(2220);
    expect(afterFoldFallback.segments.find((s) => s.id === 'tools')!.tokens).toBe(20);
    expect(afterFoldFallback.segments.find((s) => s.id === 'messages')!.tokens).toBe(200);

    // Entries appended between full and foldOnly, and after foldOnly, are counted accurately without double counting
    const withIntermediateAndTrailing: SessionTreeEntry[] = [
      ...fullEntries,
      { id: 'u3', parentId: 'c_full', timestamp: '2026-12-25T00:01:30Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Mid', tokenEstimate: 100 },
      { id: 'tr2', parentId: 'u3', timestamp: '2026-12-25T00:01:31Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', content: 'Mid tool', tokenEstimate: 300 },
      {
        id: 'ce_fold2', parentId: 'tr2', timestamp: '2026-12-25T00:02:00Z', kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 'tr1', action: 'fold', foldedSummary, savedTokens: 780 }, tokenEstimate: 0,
      },
      {
        id: 'c_fold2', parentId: 'ce_fold2', timestamp: '2026-12-25T00:02:01Z', kind: 'compaction', harnessMode: 'pi-sovereign',
        content: 'Fold checkpoint', compaction: { ...foldOnlyCompaction, tokensAfter: 2620 },
      },
      { id: 'u4', parentId: 'c_fold2', timestamp: '2026-12-25T00:03:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'After', tokenEstimate: 40 },
    ];
    const afterTrailing = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: { sessionId: 'sess-full-fold-mid', title: 'Full->Mid->Fold->After', entries: withIntermediateAndTrailing, activeLeafId: 'u4', todos: [] } as never,
    }), '');
    // compactedBase = 2620 - 2000 = 620; active tools before c_fold2 = tr1(20) + tr2(300) = 320; messages = 300 + u4(40) = 340
    expect(afterTrailing.segments.find((s) => s.id === 'tools')!.tokens).toBe(320);
    expect(afterTrailing.segments.find((s) => s.id === 'messages')!.tokens).toBe(340);
    expect(afterTrailing.usedTokens).toBe(2660);
  });

  it('clamps memory deduction to compiledTotal without a 40% cap for high-memory prompts', () => {
    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, toolSchemaTokens: 400,
      stablePrefixHash: 'h-mem', cachePrefixPreserved: true, compiledAt: '2026-12-25T00:00:00Z',
      activeSkillIds: [], activeToolNames: [],
    };

    // memoryTokens = ceil(4500 / 3) = 1500 (> 40% of 2000, <= 2000)
    const highMemory = computeContextUsageBreakdown(makeStore({
      memory: { memoryEntries: [], userEntries: [], memoryChars: 4500, memoryLimit: 6000, userChars: 0, userLimit: 1375, updatedAt: '' },
      compiledPrompt,
    }), '');
    const highSys = highMemory.segments.find((s) => s.id === 'system')!.tokens;
    const highMem = highMemory.segments.find((s) => s.id === 'memory')!.tokens;
    expect(highMem).toBe(1500);
    expect(highSys).toBe(900);
    expect(highSys + highMem).toBe(2400);
    expect(highMemory.usedTokens).toBe(2400);

    // memoryTokens = ceil(9000 / 3) = 3000 (> 100% of compiledTotal = 2000)
    const overflowMemory = computeContextUsageBreakdown(makeStore({
      memory: { memoryEntries: [], userEntries: [], memoryChars: 9000, memoryLimit: 10000, userChars: 0, userLimit: 1375, updatedAt: '' },
      compiledPrompt,
    }), '');
    const overSys = overflowMemory.segments.find((s) => s.id === 'system')!.tokens;
    const overMem = overflowMemory.segments.find((s) => s.id === 'memory')!.tokens;
    expect(overMem).toBe(2000);
    expect(overSys).toBe(400);
    expect(overSys + overMem).toBe(2400);
    expect(overflowMemory.usedTokens).toBe(2400);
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
      trigger: 'manual', goal: 'Continue', constraints: [], done: ['Kept turn'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 5200, tokensAfter: 2900, firstKeptEntryId: 'u2',
    };

    const liveAppended = buildLiveCompactionEntries({
      runId: 'run-1', parentId: 't2', harnessMode: 'pi-sovereign',
      trigger: compaction.trigger, tokensBefore: compaction.tokensBefore, tokensAfter: compaction.tokensAfter,
      summary: 'Checkpoint summary', compaction, edits, nowMs: 1700000000000,
    });
    const followUp: SessionTreeEntry = {
      id: 'u3', parentId: liveAppended.at(-1)!.id, timestamp: '2026-12-22T00:02:00Z',
      kind: 'user', harnessMode: 'pi-sovereign', content: 'Next question after compaction',
    };

    const liveEntries = [...preEntries, ...liveAppended, followUp];
    const reloadedEntries: SessionTreeEntry[] = [
      ...preEntries,
      { id: 'persisted_edit_1', parentId: 't2', timestamp: '2026-12-22T00:01:10Z', kind: 'context_edit', harnessMode: 'pi-sovereign', contextEdit: edits[0], tokenEstimate: 0 },
      { id: 'persisted_c1', parentId: 'persisted_edit_1', timestamp: '2026-12-22T00:01:11Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Checkpoint summary', compaction },
      { ...followUp, parentId: 'persisted_c1' },
    ];

    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, stablePrefixHash: 'h1',
      cachePrefixPreserved: true, compiledAt: '2026-12-22T00:00:00Z', activeSkillIds: [], activeToolNames: [],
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
    expect(fallbackSummary.segments.find((s) => s.id === 'messages')!.tokens).toBeGreaterThan(Math.ceil('Checkpoint summary'.length / 3.8));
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
        sessionId: sid, title: 'Usage', activeLeafId: 'u1', todos: [],
        entries: [{ id: 'u1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Hello' }],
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

    // Deleting lastUsageBySession directly also clears stale lastTurnUsage snapshot
    lastUsageBySession.delete(sid);
    expect(getSessionRunUsage(sid)).toBeUndefined();
  });

  it('omits redundant estimated-context row when no runUsage exists and renders Unavailable for reported:false', () => {
    const sid = track('sess-legacy');
    const store = makeStore({
      activeSession: {
        sessionId: sid, title: 'Legacy', activeLeafId: 'e2', todos: [],
        entries: [
          { id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Legacy prompt' },
          { id: 'c1', parentId: 'e1', timestamp: '2026-01-01T00:01:00Z', kind: 'compaction', harnessMode: 'auto', content: 'Legacy summary' },
          { id: 'e2', parentId: 'c1', timestamp: '2026-01-01T00:02:00Z', kind: 'assistant', harnessMode: 'auto', content: 'Legacy reply' },
        ],
      } as never,
    });

    const summary = computeContextUsageBreakdown(store, '');
    expect(Number.isFinite(summary.usedTokens)).toBe(true);
    expect(Number.isFinite(summary.pct)).toBe(true);
    expect(Number.isFinite(summary.freeTokens)).toBe(true);

    const htmlNoUsage = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(htmlNoUsage).not.toContain('Estimated context');
    expect(htmlNoUsage).not.toContain('NaN');

    recordSessionRunUsage(sid, {
      turnsExecuted: 1,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false },
    });
    const htmlUnreported = renderToStaticMarkup(createElement(ContextBreakdown, { store, summary, isEn: true }));
    expect(htmlUnreported).toContain('Unavailable');
    expect(htmlUnreported).not.toContain('Estimated context');
  });

  it('counts legacy entry.images without tokenEstimate and pending store.attachedImages', () => {
    const img = { mediaType: 'image/png' as const, dataBase64: 'AAAA', name: 'screen.png' };
    const baseEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-23T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Look at this' },
      { id: 't1', parentId: 'u1', timestamp: '2026-12-23T00:00:01Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'desktop_screenshot', content: 'Captured desktop screenshot.' },
      { id: 'a1', parentId: 't1', timestamp: '2026-12-23T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Seen.' },
    ];
    const withImagesEntries: SessionTreeEntry[] = [
      { ...baseEntries[0]!, images: [img] },
      { ...baseEntries[1]!, images: [img, img] },
      { ...baseEntries[2]!, images: [img, img] }, // assistant images must not be charged
    ];

    const withoutImages = computeContextUsageBreakdown(makeStore({
      activeSession: { sessionId: 'sess-img', title: 'Img', activeLeafId: 'a1', todos: [], entries: baseEntries } as never,
    }), '');
    const withImages = computeContextUsageBreakdown(makeStore({
      activeSession: { sessionId: 'sess-img', title: 'Img', activeLeafId: 'a1', todos: [], entries: withImagesEntries } as never,
      attachedImages: [
        { id: 'att-1', name: 'a.png', mediaType: 'image/png', dataBase64: 'AAAA', sizeBytes: 4 },
        { id: 'att-2', name: 'b.png', mediaType: 'image/png', dataBase64: 'BBBB', sizeBytes: 4 },
      ],
    }), '');

    const msgDiff = withImages.segments.find((s) => s.id === 'messages')!.tokens - withoutImages.segments.find((s) => s.id === 'messages')!.tokens;
    const toolDiff = withImages.segments.find((s) => s.id === 'tools')!.tokens - withoutImages.segments.find((s) => s.id === 'tools')!.tokens;
    const attachedDiff = withImages.segments.find((s) => s.id === 'attached')!.tokens - withoutImages.segments.find((s) => s.id === 'attached')!.tokens;

    expect(msgDiff).toBe(ESTIMATED_TOKENS_PER_IMAGE);
    expect(toolDiff).toBe(2 * ESTIMATED_TOKENS_PER_IMAGE);
    expect(attachedDiff).toBe(2 * ESTIMATED_TOKENS_PER_IMAGE);
  });

  it('includes compiledPrompt.toolSchemaTokens in System & Tools and handles both legacy and new compaction records accurately', () => {
    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 2000, toolSchemaTokens: 781,
      stablePrefixHash: 'h-tools', cachePrefixPreserved: true, compiledAt: '2026-12-24T00:00:00Z',
      activeSkillIds: [], activeToolNames: ['read_file', 'tool_search'],
    };

    const preCompaction = computeContextUsageBreakdown(makeStore({ compiledPrompt }), '');
    expect(preCompaction.segments.find((s) => s.id === 'system')!.tokens).toBe(2781);
    expect(preCompaction.usedTokens).toBe(2781);

    // 1. Legacy compaction record (pre-upgrade: tokensAfter = 3500 excludes toolSchemaTokens, field omitted)
    const legacyCompaction: CompactionPayload = {
      trigger: 'manual', goal: 'Legacy record before schema metering', constraints: [], done: ['Step 1'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 6500, tokensAfter: 3500, firstKeptEntryId: null,
    };
    const legacyPostCompaction = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: {
        sessionId: 'sess-compact-legacy', title: 'Compact Legacy', activeLeafId: 'c-legacy', todos: [],
        entries: [{ id: 'c-legacy', parentId: null, timestamp: '2026-12-24T00:00:00Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Summary', compaction: legacyCompaction }],
      } as never,
    }), '');
    expect(legacyPostCompaction.segments.find((s) => s.id === 'system')!.tokens).toBe(2781);
    expect(legacyPostCompaction.segments.find((s) => s.id === 'messages')!.tokens).toBe(1500);
    expect(legacyPostCompaction.usedTokens).toBe(4281);

    // 2. New compaction record (tokensAfter = 4281 includes toolSchemaTokens = 781)
    const newCompaction: CompactionPayload = {
      trigger: 'manual', goal: 'Unify tool schema tokens', constraints: [], done: ['Step 1'], inProgress: [],
      keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
      tokensBefore: 7281, tokensAfter: 4281, toolSchemaTokens: 781, firstKeptEntryId: null,
    };
    const newPostCompaction = computeContextUsageBreakdown(makeStore({
      compiledPrompt,
      activeSession: {
        sessionId: 'sess-compact-new', title: 'Compact New', activeLeafId: 'c-new', todos: [],
        entries: [{ id: 'c-new', parentId: null, timestamp: '2026-12-24T00:00:00Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Summary', compaction: newCompaction }],
      } as never,
    }), '');
    expect(newPostCompaction.segments.find((s) => s.id === 'system')!.tokens).toBe(2781);
    expect(newPostCompaction.segments.find((s) => s.id === 'messages')!.tokens).toBe(1500);
    expect(newPostCompaction.usedTokens).toBe(4281);

    // 3. New compaction record when active tool schemas grow after compaction (781 -> 1500): history stays 1500, total reflects new tools
    const expandedToolsPostCompaction = computeContextUsageBreakdown(makeStore({
      compiledPrompt: { ...compiledPrompt, toolSchemaTokens: 1500 },
      activeSession: {
        sessionId: 'sess-compact-expanded', title: 'Compact Expanded', activeLeafId: 'c-new', todos: [],
        entries: [{ id: 'c-new', parentId: null, timestamp: '2026-12-24T00:00:00Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Summary', compaction: newCompaction }],
      } as never,
    }), '');
    expect(expandedToolsPostCompaction.segments.find((s) => s.id === 'system')!.tokens).toBe(3500);
    expect(expandedToolsPostCompaction.segments.find((s) => s.id === 'messages')!.tokens).toBe(1500);
    expect(expandedToolsPostCompaction.usedTokens).toBe(5000);
  });

  it('ignores background session prompt_compiled SSE events when activeSessionIdRef points to another session', () => {
    const activeSessionIdRef = { current: 'sess-active' };
    let currentPrompt: OsmatProductStore['compiledPrompt'] = null;
    const setCompiledPrompt: React.Dispatch<React.SetStateAction<OsmatProductStore['compiledPrompt']>> = (next) => {
      currentPrompt = typeof next === 'function' ? next(currentPrompt) : next;
    };
    const mkPrompt = (hash: string, tokens: number) => ({
      layers: [], combinedText: '', systemBlocks: [], totalTokens: tokens, toolSchemaTokens: 781,
      stablePrefixHash: hash, cachePrefixPreserved: true, compiledAt: '2026-12-24T00:00:00Z',
      activeSkillIds: [], activeToolNames: [],
    });

    const baseDeps = {
      activeSessionIdRef,
      liveEntriesRef: { current: [] },
      sessionsRef: { current: [] },
      streamingRunRef: { current: null },
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: () => {},
      setStreamingRun: () => {},
      setLastRunAborted: () => {},
      setCheckpoints: () => {},
      setCompiledPrompt,
      setPendingApprovals: () => {},
      pushToast: () => {},
    };

    const activeProc = createRunStreamEventProcessor(baseDeps, {
      sid: 'sess-active', initialRunId: 'run-a', myEpoch: 1, initialModel: 'm', initialMode: 'pi-sovereign', initialEntries: [],
    });
    const bgProc = createRunStreamEventProcessor(baseDeps, {
      sid: 'sess-bg', initialRunId: 'run-b', myEpoch: 1, initialModel: 'm', initialMode: 'pi-sovereign', initialEntries: [],
    });

    activeProc.handleEvent({ type: 'prompt_compiled', sessionId: 'sess-active', fromCache: false, prompt: mkPrompt('active-hash', 500) });
    expect(currentPrompt?.stablePrefixHash).toBe('active-hash');

    bgProc.handleEvent({ type: 'prompt_compiled', sessionId: 'sess-bg', fromCache: false, prompt: mkPrompt('bg-hash', 6804) });
    expect(currentPrompt?.stablePrefixHash).toBe('active-hash');
    expect(currentPrompt?.totalTokens).toBe(500);
  });
});
