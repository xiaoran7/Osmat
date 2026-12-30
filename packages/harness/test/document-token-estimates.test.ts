/**
 * Osmat — Behavioral regressions for shared PDF document token estimation across
 * `estimateEntryPayloadTokens`, `estimateTranscriptTokens`, compaction cut selection,
 * `prepareCheckpoint` / `canCommitStagedCompaction`, and `recallSession`.
 * Author: Tanner
 */
import type { SessionTreeEntry, WireDocumentAttachment } from '@osmat/protocol';
import { describe, expect, it } from 'vitest';
import { canCommitStagedCompaction, prepareCheckpoint, recallSession } from '../src/agent-context.js';
import { findAssistantCutEntryId, messagesFromProjection } from '../src/agent-loop-helpers.js';
import {
  ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT,
  estimateDocumentChars,
  estimateDocumentTokens,
  estimateDocumentsTokens,
  estimateEntryPayloadTokens,
  estimateEntryTokens,
  estimateTranscriptTokens,
  findFirstKeptEntryId,
} from '../src/index.js';

function makePdfDoc(name: string, extractedText?: string): WireDocumentAttachment {
  return {
    mediaType: 'application/pdf',
    dataBase64: 'JVBERi0xLjQK',
    name,
    ...(extractedText !== undefined ? { extractedText } : {}),
  };
}

function makePdfTurns(
  turnCount: number,
  docFactory: (turn: number) => WireDocumentAttachment,
  legacyTokenEstimate?: number,
): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  let parentId: string | null = null;
  for (let i = 1; i <= turnCount; i += 1) {
    const uid = `u${i}`;
    const aid = `a${i}`;
    const userEntry: SessionTreeEntry = {
      id: uid,
      parentId,
      timestamp: `2026-12-28T00:0${i}:00Z`,
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: `Review PDF ${i}`,
      documents: [docFactory(i)],
    };
    const assistantEntry: SessionTreeEntry = {
      id: aid,
      parentId: uid,
      timestamp: `2026-12-28T00:0${i}:01Z`,
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: `Reviewed PDF ${i}.`,
    };
    entries.push(
      { ...userEntry, tokenEstimate: legacyTokenEstimate ?? estimateEntryTokens(userEntry) },
      { ...assistantEntry, tokenEstimate: legacyTokenEstimate ?? estimateEntryTokens(assistantEntry) },
    );
    parentId = aid;
  }
  return entries;
}

describe('shared document token estimator', () => {
  it('prices extracted-text and native PDFs within 5% of estimateTranscriptTokens', () => {
    expect(ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT).toBe(2048);

    const extracted40k = makePdfDoc('report-40k.pdf', 'A'.repeat(40250));
    const extracted80k = makePdfDoc('report-80k.pdf', 'B'.repeat(80000));
    const nativePdf = makePdfDoc('scan.pdf');
    const blankExtractedPdf = makePdfDoc('blank.pdf', '   ');

    expect(estimateDocumentChars(extracted40k)).toBe(40250);
    expect(estimateDocumentTokens(extracted40k)).toBe(Math.ceil(40250 / 4));
    expect(estimateDocumentChars(nativePdf)).toBe(ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT * 4);
    expect(estimateDocumentTokens(nativePdf)).toBe(ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT);
    expect(estimateDocumentTokens(blankExtractedPdf)).toBe(ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT);
    expect(estimateDocumentsTokens([extracted40k, nativePdf])).toBe(
      Math.ceil(40250 / 4) + ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT,
    );

    const cases: Array<{ label: string; doc: WireDocumentAttachment }> = [
      { label: '40250-char extracted PDF', doc: extracted40k },
      { label: '80000-char extracted PDF', doc: extracted80k },
      { label: 'native PDF without extractedText', doc: nativePdf },
    ];

    for (const { doc } of cases) {
      const entry: SessionTreeEntry = {
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-28T00:00:00Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Summarize this PDF',
        documents: [doc],
      };
      const wire = estimateTranscriptTokens([], messagesFromProjection([entry], false));
      const payload = estimateEntryPayloadTokens(entry);
      const entryTokens = estimateEntryTokens(entry);

      expect(entryTokens).toBe(payload);
      expect(Math.abs(payload - wire) / wire).toBeLessThan(0.05);
    }

    // Non-user entries do not project documents onto the wire and do not add document tokens.
    const assistantWithDoc: SessionTreeEntry = {
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-28T00:00:01Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: 'Done.',
      documents: [extracted40k],
    };
    expect(estimateEntryPayloadTokens(assistantWithDoc)).toBe(
      estimateEntryPayloadTokens({ ...assistantWithDoc, documents: undefined }),
    );
  });

  it('cuts PDF-heavy turns under keepRecentTokens and commits compaction with tokensSaved > 0 for stamped and legacy entries', () => {
    for (const mode of ['stamped', 'legacy'] as const) {
      const entries = makePdfTurns(
        4,
        (turn) => makePdfDoc(`contract-${turn}.pdf`, `Section ${turn}: ${'X'.repeat(40250)}`),
        mode === 'legacy' ? 16 : undefined,
      );
      const messages = messagesFromProjection(entries, false);
      const tokensBeforeWire = estimateTranscriptTokens(['sys'], messages, 'anthropic-messages');
      expect(tokensBeforeWire).toBeGreaterThan(40000);

      expect(findFirstKeptEntryId(entries, 4, 8000, undefined, 'anthropic-messages')).toBe('u4');
      expect(findAssistantCutEntryId(entries, 4, 8000, undefined, 'anthropic-messages')).toBe('a3');

      const staged = prepareCheckpoint({
        request: {
          trigger: 'threshold',
          summary: 'Compact older PDF turns',
          goal: 'Review contracts',
          keepRecentTurns: 4,
        },
        entries,
        leaf: 'a4',
        messages,
        system: ['sys'],
        protocol: 'anthropic-messages',
        currentPromptId: 'u4',
        currentPrompt: 'Review PDF 4',
        keepRecentTokens: 8000,
        readFiles: new Set(),
        modifiedFiles: [],
        todos: [],
        constraints: [],
      });

      expect(staged.compaction.firstKeptEntryId).toBe('u4');
      expect(staged.compaction.tokensBefore).toBeGreaterThan(40000);
      expect(staged.compaction.tokensAfter).toBeLessThan(staged.compaction.tokensBefore);
      expect(staged.compaction.tokensBefore - staged.compaction.tokensAfter).toBeGreaterThan(0);
      expect(canCommitStagedCompaction(staged)).toBe(true);
    }
  });

  it('also cuts native PDF-only turns without extractedText under keepRecentTokens', () => {
    const legacyNativeEntries = makePdfTurns(4, (turn) => makePdfDoc(`scan-${turn}.pdf`), 16);
    expect(findFirstKeptEntryId(legacyNativeEntries, 4, 3000, undefined, 'anthropic-messages')).toBe('u3');
    expect(findAssistantCutEntryId(legacyNativeEntries, 4, 3000, undefined, 'anthropic-messages')).toBe('a2');
  });

  it('recalls matching terms inside entry.documents[].extractedText even when entry.content is empty', () => {
    const entries: SessionTreeEntry[] = [
      {
        id: 'u-pdf-only',
        parentId: null,
        timestamp: '2026-12-28T00:00:00Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: '',
        documents: [
          makePdfDoc(
            'invoice-q4.pdf',
            'Quarterly Statement. Reference ID: INV-99421-OSMAT. Total due: $4,200.',
          ),
        ],
      },
      {
        id: 'a-1',
        parentId: 'u-pdf-only',
        timestamp: '2026-12-28T00:00:01Z',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: 'Received the invoice.',
      },
      {
        id: 'u-native-only',
        parentId: 'a-1',
        timestamp: '2026-12-28T00:00:02Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: '',
        documents: [makePdfDoc('scanned-no-text.pdf')],
      },
      {
        id: 'u-with-text',
        parentId: 'u-native-only',
        timestamp: '2026-12-28T00:00:03Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Please check clause 7',
        documents: [makePdfDoc('addendum.pdf', 'Clause 7: INDEMNITY_CAP_8831 applies to all regions.')],
      },
    ];

    const pdfOnlyHits = recallSession(entries, 'u-with-text', 'INV-99421-OSMAT');
    expect(pdfOnlyHits).toHaveLength(1);
    expect(pdfOnlyHits[0]?.id).toBe('u-pdf-only');
    expect(pdfOnlyHits[0]?.role).toBe('user');
    expect(pdfOnlyHits[0]?.text).toContain('invoice-q4.pdf');
    expect(pdfOnlyHits[0]?.text).toContain('INV-99421-OSMAT');

    const combinedHits = recallSession(entries, 'u-with-text', 'INDEMNITY_CAP_8831');
    expect(combinedHits).toHaveLength(1);
    expect(combinedHits[0]?.id).toBe('u-with-text');
    expect(combinedHits[0]?.text).toContain('INDEMNITY_CAP_8831');

    expect(recallSession(entries, 'u-with-text', 'scanned-no-text.pdf')).toEqual([]);
  });
});
