/**
 * Osmat — Unit regressions for PDF document token accounting in `ComposerContextRing`
 * (both persisted `entry.documents` and draft `store.attachedDocuments`).
 * Author: Tanner
 */
import { ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT } from '@osmat/harness';
import type { SessionTreeEntry } from '@osmat/protocol';
import { describe, expect, it } from 'vitest';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import type { ComposerDocumentAttachment, OsmatProductStore } from '../src/types/product';

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    streamingRun: null,
    quotes: [],
    attachedImages: [],
    attachedDocuments: [],
    models: [
      {
        id: 'anthropic/claude-opus-4-6',
        displayName: 'Claude Opus 4.6',
        provider: 'anthropic',
        contextWindow: 200_000,
      },
    ],
    selectedModelId: 'anthropic/claude-opus-4-6',
    skills: [],
    memory: {
      memoryEntries: [],
      userEntries: [],
      memoryChars: 0,
      memoryLimit: 2200,
      userChars: 0,
      userLimit: 1375,
      updatedAt: '',
    },
    compiledPrompt: {
      layers: [],
      combinedText: '',
      systemBlocks: [],
      totalTokens: 1400,
      stablePrefixHash: 'h-doc',
      cachePrefixPreserved: true,
      compiledAt: '2026-12-28T00:00:00Z',
      activeSkillIds: [],
      activeToolNames: [],
    },
    settings: { startInstruction: '', defaultModelId: 'anthropic/claude-opus-4-6' },
    clearQuotes: () => {},
    removeQuote: () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('ComposerContextRing PDF document token accounting', () => {
  it('increases usedTokens for both unstamped and legacy under-stamped persisted entry.documents', () => {
    const baseline = computeContextUsageBreakdown(makeStore(), '');

    const pdfText = 'P'.repeat(120_000);
    const unstampedEntries: SessionTreeEntry[] = [
      {
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-28T00:00:00Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Analyze this PDF',
        documents: [{ mediaType: 'application/pdf', dataBase64: 'JVBERi0xLjQK', name: 'spec.pdf', extractedText: pdfText }],
      },
    ];
    const legacyEntries: SessionTreeEntry[] = [
      {
        ...unstampedEntries[0]!,
        tokenEstimate: 18,
      },
    ];

    const unstamped = computeContextUsageBreakdown(
      makeStore({
        activeSession: {
          sessionId: 'sess-doc-unstamped',
          title: 'PDF unstamped',
          entries: unstampedEntries,
          activeLeafId: 'u1',
          todos: [],
        } as never,
      }),
      '',
    );
    const legacy = computeContextUsageBreakdown(
      makeStore({
        activeSession: {
          sessionId: 'sess-doc-legacy',
          title: 'PDF legacy',
          entries: legacyEntries,
          activeLeafId: 'u1',
          todos: [],
        } as never,
      }),
      '',
    );

    const expectedMinDelta = Math.ceil(pdfText.length / 4);
    expect(unstamped.usedTokens - baseline.usedTokens).toBeGreaterThanOrEqual(expectedMinDelta);
    expect(legacy.usedTokens).toBe(unstamped.usedTokens);
    expect(legacy.segments.find((s) => s.id === 'messages')!.tokens).toBeGreaterThanOrEqual(expectedMinDelta);
  });

  it('increases usedTokens and attached segment for draft store.attachedDocuments (extracted-text and native)', () => {
    const baseline = computeContextUsageBreakdown(makeStore(), '');

    const extractedDraft: ComposerDocumentAttachment = {
      id: 'doc-1',
      name: 'handbook.pdf',
      mediaType: 'application/pdf',
      dataBase64: 'JVBERi0xLjQK',
      sizeBytes: 256_000,
      extractedText: 'D'.repeat(120_000),
    };
    const nativeDraft: ComposerDocumentAttachment = {
      id: 'doc-2',
      name: 'scan.pdf',
      mediaType: 'application/pdf',
      dataBase64: 'JVBERi0xLjQK',
      sizeBytes: 128_000,
    };

    const withExtracted = computeContextUsageBreakdown(
      makeStore({ attachedDocuments: [extractedDraft] }),
      '',
    );
    const withNative = computeContextUsageBreakdown(
      makeStore({ attachedDocuments: [nativeDraft] }),
      '',
    );
    const withBoth = computeContextUsageBreakdown(
      makeStore({ attachedDocuments: [extractedDraft, nativeDraft] }),
      '',
    );

    expect(withExtracted.usedTokens - baseline.usedTokens).toBe(30_000);
    expect(withNative.usedTokens - baseline.usedTokens).toBe(ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT);
    expect(withBoth.usedTokens - baseline.usedTokens).toBe(30_000 + ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT);
    expect(withBoth.segments.find((s) => s.id === 'attached')!.tokens).toBe(
      30_000 + ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT,
    );
  });
});
