/**
 * Osmat v2.5.0 Frontend Rendering Isolation & UX Hot-Path Regression Suite (`perf-rendering-isolation.test.ts`).
 * Verifies:
 * 1. External ephemeral stores (`composerText` & `streamingDelta`) isolate keystroke/60Hz notifications
 * 2. `saveScrollPosition` updates RAM immediately while debouncing synchronous `sessionStorage.setItem`
 * 3. `yieldToMain` resolves cleanly & `renderInlineMarkdown` avoids redundant `<span>` wrappers when not searching
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { mergeTranscriptEvents } from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import {
  createTimerBag,
  getComposerText,
  getStreamingDeltaSnapshot,
  setComposerTextValue,
  setStreamingDeltaSnapshot,
  subscribeComposerText,
  subscribeStreamingDelta,
} from '../src/state/ephemeralStores';
import {
  flushPendingScrollPersistence,
  readScrollPosition,
  saveScrollPosition,
  yieldToMain,
} from '../src/utils/experienceContinuity';
import { renderInlineMarkdown } from '../src/components/MarkdownCodeAndBlocks';
import { stepStreamingMarkdownCache } from '../src/components/MarkdownView';

describe('@osmat/web v2.5.0 Rendering Isolation & Hot-Path Performance', () => {
  it('isolates composerText and streamingDelta external stores without cross-notifying unrelated subscribers', () => {
    const composerHits: string[] = [];
    const deltaHits: string[] = [];

    const unsubComposer = subscribeComposerText(() => composerHits.push(getComposerText()));
    const unsubDelta = subscribeStreamingDelta(() => deltaHits.push(getStreamingDeltaSnapshot()?.assistantText ?? ''));

    try {
      setComposerTextValue('hello');
      setComposerTextValue('hello'); // duplicate value must be a no-op
      setComposerTextValue('hello world');
      expect(composerHits).toEqual(['hello', 'hello world']);
      expect(deltaHits).toHaveLength(0);

      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: 'thinking...',
        assistantText: 'part 1',
      });
      setStreamingDeltaSnapshot({
        runId: 'r1',
        sessionId: 's1',
        thinkingText: 'thinking...',
        assistantText: 'part 1 + part 2',
      });
      expect(deltaHits).toEqual(['part 1', 'part 1 + part 2']);
      expect(composerHits).toEqual(['hello', 'hello world']);

      setStreamingDeltaSnapshot(null);
      setComposerTextValue('');
    } finally {
      unsubComposer();
      unsubDelta();
    }
  });

  it('retains the snapshot through long streams and merges late frames after the HTTP cursor once', () => {
    const frame = (cursor: number) => ({ cursor, runner_id: 'pc', payload: { type: 'event' } });
    const snapshot = { ...frame(10), payload: { event: { kind: 'history/snapshot', raw: { params: { items: [{ text: '提问' }] } } } } };
    const burst = Array.from({ length: 610 }, (_, index) => frame(12 + index));
    const live = mergeTranscriptEvents([snapshot], burst, 10);
    const merged = mergeTranscriptEvents(live, [frame(9), frame(11), frame(12)], 10);
    expect(merged[0]).toBe(snapshot);
    expect(merged.map(event => event.cursor)).toEqual(Array.from({ length: 612 }, (_, index) => index + 10));
    expect(mergeTranscriptEvents(merged, burst, 10)).toBe(merged);
  });

  it('cleans up timer bags', async () => {
    const bag = createTimerBag();
    let fired = 0;
    bag.schedule('t1', () => { fired += 1; }, 20);
    bag.schedule('t2', () => { fired += 1; }, 20);
    bag.clearAll();
    await new Promise((r) => setTimeout(r, 40));
    expect(fired).toBe(0);
  });

  it('debounces sessionStorage writes during 60Hz scroll while keeping in-memory reads instant', () => {
    const setItemSpy = vi.fn();
    const storeMap = new Map<string, string>();
    const prevWin = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      sessionStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          setItemSpy(k, v);
          storeMap.set(k, v);
        },
      },
      localStorage: { getItem: () => null, setItem: () => {} },
    };

    try {
      for (let i = 1; i <= 60; i += 1) {
        saveScrollPosition('chat:long-session', i * 10);
      }
      // Zero synchronous sessionStorage writes during rapid scroll loop
      expect(setItemSpy).toHaveBeenCalledTimes(0);
      // Immediate memory read always reflects exact latest scrollTop
      expect(readScrollPosition('chat:long-session')).toBe(600);

      flushPendingScrollPersistence();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(storeMap.get('osmat.v25.scroll-positions')).toContain('"chat:long-session":600');
    } finally {
      flushPendingScrollPersistence();
      (globalThis as Record<string, unknown>).window = prevWin;
    }
  });

  it('yields to main thread cleanly and minimizes Markdown inline DOM nodes & streaming cache recomputation', async () => {
    await expect(yieldToMain()).resolves.toBeUndefined();

    // Without findQuery, plain text segments stay raw strings (no redundant <span> wrappers)
    const nodes = renderInlineMarkdown('Hello `world.ts` and plain tail', '', 'k') as unknown[];
    expect(Array.isArray(nodes)).toBe(true);
    expect(nodes[0]).toBe('Hello ');
    expect(nodes[2]).toBe(' and plain tail');

    // Incremental streaming cache keeps settled blocks stable across appended tokens
    const step1 = stepStreamingMarkdownCache(
      { settledPrefix: '', settledBlocks: [] },
      '# Title\n\nFirst paragraph settled.\n\nSecond streaming',
    );
    expect(step1.nextCache.settledBlocks).toEqual(['# Title', 'First paragraph settled.']);
    const step2 = stepStreamingMarkdownCache(
      step1.nextCache,
      '# Title\n\nFirst paragraph settled.\n\nSecond streaming more tokens',
    );
    expect(step2.blocks).toEqual(['# Title', 'First paragraph settled.', 'Second streaming more tokens']);
  });

  it('preserves unchanged user item references in buildTurnRenderBlocks across streaming tokens and keeps remote cards memoized', () => {
    const userItem = { id: 'u-stream-1', kind: 'user' as const, text: 'Explain the rendering pipeline', turnId: 't-1' };
    const blocks1 = buildTurnRenderBlocks([
      userItem,
      { id: 'a-stream-1', kind: 'assistant' as const, text: 'First token', turnId: 't-1' },
    ]);
    const blocks2 = buildTurnRenderBlocks([
      userItem,
      { id: 'a-stream-1', kind: 'assistant' as const, text: 'First token + second token', turnId: 't-1' },
    ]);

    expect(blocks1[0]?.kind).toBe('message');
    expect(blocks2[0]?.kind).toBe('message');
    if (blocks1[0]?.kind === 'message' && blocks2[0]?.kind === 'message') {
      // Exact object identity prevents React.memo invalidation on the active turn's user card
      expect(blocks1[0].item).toBe(userItem);
      expect(blocks2[0].item).toBe(userItem);
    }

    expect((AgentHubMessageCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    expect((AgentHubActivityGroup as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));

    const activityHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [
          { type: 'tool', item: { id: 'tool-1', kind: 'tool', title: 'read_file', description: 'src/app.ts', text: '', status: 'completed' } },
        ],
        isEn: true,
        defaultExpanded: true,
      }),
    );
    expect(activityHtml).toContain('src/app.ts');
  });
});
