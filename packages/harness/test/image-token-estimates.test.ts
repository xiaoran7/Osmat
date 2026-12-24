/**
 * Osmat — Behavioral regressions for unified image token estimation across
 * `estimateEntryTokens`, `estimateTranscriptTokens`, `prepareCheckpoint` fold savings,
 * and `findFirstKeptEntryId` token-budget trimming.
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import { describe, expect, it } from 'vitest';
import { prepareCheckpoint } from '../src/agent-context.js';
import {
  ESTIMATED_TOKENS_PER_IMAGE,
  estimateEntryTokens,
  estimateTranscriptTokens,
  findFirstKeptEntryId,
} from '../src/index.js';

const SHOT = { mediaType: 'image/png' as const, dataBase64: 'AAAA', name: 'shot.png' };

describe('unified image token estimates', () => {
  it('exports ESTIMATED_TOKENS_PER_IMAGE and prices non-assistant entry images consistently', () => {
    expect(ESTIMATED_TOKENS_PER_IMAGE).toBe(1024);

    const toolEntry: SessionTreeEntry = {
      id: 't1',
      parentId: 'a1',
      timestamp: '2026-12-23T00:00:02Z',
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolName: 'desktop_screenshot',
      toolCallId: 'c1',
      content: 'Captured desktop screenshot.',
      images: [SHOT, SHOT],
    };
    expect(estimateEntryTokens(toolEntry)).toBe(19 + 2 * ESTIMATED_TOKENS_PER_IMAGE);

    const userEntry: SessionTreeEntry = {
      id: 'u1',
      parentId: null,
      timestamp: '2026-12-23T00:00:00Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Check this screenshot',
      images: [SHOT],
    };
    const userWithoutImage = estimateEntryTokens({ ...userEntry, images: undefined });
    expect(estimateEntryTokens(userEntry) - userWithoutImage).toBe(ESTIMATED_TOKENS_PER_IMAGE);

    const assistantWithImage: SessionTreeEntry = {
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-23T00:00:01Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: 'Reviewed.',
      images: [SHOT, SHOT],
    };
    expect(estimateEntryTokens(assistantWithImage)).toBe(
      estimateEntryTokens({ ...assistantWithImage, images: undefined }),
    );

    // Explicit persisted tokenEstimate (including 0 on context_edit) is preserved as-is.
    expect(estimateEntryTokens({ ...toolEntry, tokenEstimate: 42 })).toBe(42);
    expect(estimateEntryTokens({ ...toolEntry, kind: 'context_edit', tokenEstimate: 0 })).toBe(0);

    // Transcript metering uses the exact same per-image budget for non-assistant messages.
    const transcriptWithTwo = estimateTranscriptTokens(
      ['System prompt baseline above the 16-token minimum floor for transcript metering.'],
      [{ role: 'tool', toolCallId: 'c1', content: 'Captured desktop screenshot.', images: [SHOT, SHOT] }],
    );
    const transcriptWithout = estimateTranscriptTokens(
      ['System prompt baseline above the 16-token minimum floor for transcript metering.'],
      [{ role: 'tool', toolCallId: 'c1', content: 'Captured desktop screenshot.' }],
    );
    expect(transcriptWithTwo - transcriptWithout).toBe(2 * ESTIMATED_TOKENS_PER_IMAGE);
  });

  it('records realistic fold savedTokens in prepareCheckpoint for image-bearing tool_result entries', () => {
    const toolEntry: SessionTreeEntry = {
      id: 't1',
      parentId: 'a1',
      timestamp: '2026-12-23T00:00:02Z',
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolName: 'desktop_screenshot',
      toolCallId: 'c1',
      content: 'Captured desktop screenshot.',
      images: [SHOT, SHOT],
    };
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-23T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Inspect desktop' },
      {
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-23T00:00:01Z',
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: 'Taking screenshots',
        toolCalls: [{ id: 'c1', name: 'desktop_screenshot', input: {} }],
      },
      toolEntry,
      { id: 'a2', parentId: 't1', timestamp: '2026-12-23T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Done.' },
    ];

    const staged = prepareCheckpoint({
      request: {
        trigger: 'model-self-checkpoint',
        summary: 'Fold old desktop screenshots',
        goal: 'Inspect desktop',
        foldOnly: true,
        keepRecentTurns: 1,
      },
      entries,
      leaf: 'a2',
      messages: [
        { role: 'user', content: 'Inspect desktop' },
        { role: 'assistant', content: 'Taking screenshots', toolCalls: [{ id: 'c1', name: 'desktop_screenshot', input: {} }] },
        { role: 'tool', toolCallId: 'c1', content: 'Captured desktop screenshot.', images: [SHOT, SHOT] },
        { role: 'assistant', content: 'Done.' },
      ],
      system: ['sys'],
      protocol: 'openai-completions',
      currentPromptId: 'u1',
      currentPrompt: 'Inspect desktop',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    expect(staged.edits).toHaveLength(1);
    expect(staged.edits[0]?.targetEntryId).toBe('t1');
    expect(staged.edits[0]?.action).toBe('fold');
    expect(staged.edits[0]?.savedTokens).toBeGreaterThanOrEqual(2 * ESTIMATED_TOKENS_PER_IMAGE);
  });

  it('trims older screenshot turns in findFirstKeptEntryId under keepRecentTokens even for legacy entries', () => {
    const legacyFiveTurns: SessionTreeEntry[] = [];
    let parentId: string | null = null;
    for (let i = 1; i <= 5; i += 1) {
      const uid = `u${i}`;
      const aid = `a${i}`;
      const tid = `t${i}`;
      legacyFiveTurns.push(
        { id: uid, parentId, timestamp: `2026-12-23T00:0${i}:00Z`, kind: 'user', harnessMode: 'pi-sovereign', content: `Turn ${i}: check screen` },
        {
          id: aid,
          parentId: uid,
          timestamp: `2026-12-23T00:0${i}:01Z`,
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          content: `Checking ${i}`,
          toolCalls: [{ id: `c${i}`, name: 'desktop_screenshot', input: {} }],
        },
        {
          id: tid,
          parentId: aid,
          timestamp: `2026-12-23T00:0${i}:02Z`,
          kind: 'tool_result',
          harnessMode: 'pi-sovereign',
          toolName: 'desktop_screenshot',
          toolCallId: `c${i}`,
          content: 'Captured desktop screenshot.',
          images: [SHOT],
        },
      );
      parentId = tid;
    }

    const legacyFirstKept = findFirstKeptEntryId(legacyFiveTurns, 10, 2000);
    expect(legacyFirstKept).not.toBe('u1');
    expect(legacyFirstKept).toBe('u4');

    // Metered entries with tokenEstimate persisted via estimateEntryTokens match the same cut point.
    const meteredFiveTurns = legacyFiveTurns.map((entry) => ({
      ...entry,
      tokenEstimate: estimateEntryTokens(entry),
    }));
    expect(findFirstKeptEntryId(meteredFiveTurns, 10, 2000)).toBe('u4');
  });
});
