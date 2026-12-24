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
import { ToolGroupCard, type MergedToolItem } from '../src/components/TimelineToolGroupCard';
import { I18nProvider } from '../src/i18n/messages';
import { extractAllToolDiffs, type DiffableToolItem } from '../src/lib/universalDiffParser';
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

  it('caches extractAllToolDiffs per immutable tool reference across repeated ToolActivityPanel appends', () => {
    const samplePatch = [
      '--- a/src/cache-target.ts',
      '+++ b/src/cache-target.ts',
      '@@ -1,2 +1,3 @@',
      ' export const a = 1;',
      '-export const b = 2;',
      '+export const b = 3;',
      '+export const c = 4;',
    ].join('\n');

    let diffStatReads = 0;
    const diffItem: MergedToolItem = {
      id: 't-diff-1',
      toolName: 'edit_file',
      category: 'edit',
      argSummary: 'src/cache-target.ts',
      outputText: 'Updated',
      status: 'completed',
      get diffStat() {
        diffStatReads += 1;
        return { additions: 2, deletions: 1, patch: samplePatch };
      },
    };

    let cmdOutputReads = 0;
    const cmdItem: DiffableToolItem & { id: string; toolName: string; category: 'command'; argSummary: string; status: 'completed' } = {
      id: 't-cmd-1',
      toolName: 'exec_shell',
      category: 'command',
      argSummary: 'npm test',
      status: 'completed',
      get outputText() {
        cmdOutputReads += 1;
        return 'all tests passed';
      },
    };

    const first = extractAllToolDiffs(diffItem);
    const readsAfterFirstDiff = diffStatReads;
    const second = extractAllToolDiffs(diffItem);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(diffStatReads).toBe(readsAfterFirstDiff);

    expect(extractAllToolDiffs(cmdItem)).toBeNull();
    const readsAfterFirstCmd = cmdOutputReads;
    expect(extractAllToolDiffs(cmdItem)).toBeNull();
    expect(cmdOutputReads).toBe(readsAfterFirstCmd);

    // Repeated ToolActivityPanel renders appending new tools must not re-parse earlier cached items
    const renderNative = (items: MergedToolItem[]) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(ToolGroupCard, { items, defaultExpanded: true, onQuote: () => {} }),
        ),
      );

    renderNative([diffItem, cmdItem as MergedToolItem]);
    renderNative([
      diffItem,
      cmdItem as MergedToolItem,
      { id: 't-cmd-2', toolName: 'exec_shell', category: 'command', argSummary: 'ls', outputText: 'ok', status: 'completed' },
    ]);
    expect(diffStatReads).toBe(readsAfterFirstDiff);

    // A fresh object reference with updated patch re-parses cleanly
    const updatedItem: MergedToolItem = {
      ...diffItem,
      diffStat: {
        additions: 1,
        deletions: 0,
        patch: '--- a/src/cache-target.ts\n+++ b/src/cache-target.ts\n@@ -1,1 +1,2 @@\n export const a = 1;\n+export const d = 5;',
      },
    };
    const updated = extractAllToolDiffs(updatedItem);
    expect(updated).not.toBe(first);
    expect(updated?.diffs[0]?.added).toBe(1);
    expect(updated?.diffs[0]?.removed).toBe(0);
  });

  it('keeps Changed files tab badge visible while lazy-unmounting .ah-diff-file-list and closed native .ah-tool-body', () => {
    const patch = [
      '--- a/src/lazy-demo.ts',
      '+++ b/src/lazy-demo.ts',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 20;',
      '+const z = 30;',
    ].join('\n');

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const nativeHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(ToolGroupCard, {
            defaultExpanded: true,
            onQuote: () => {},
            items: [
              {
                id: 'n-edit-1',
                toolName: 'edit_file',
                category: 'edit',
                argSummary: 'src/lazy-demo.ts',
                rawInput: { path: 'src/lazy-demo.ts', old_string: 'const y = 2;', new_string: 'const y = 20;' },
                outputText: 'ok',
                status: 'completed',
                diffStat: { additions: 2, deletions: 1, patch },
              },
              {
                id: 'n-cmd-1',
                toolName: 'exec_shell',
                category: 'command',
                argSummary: 'npm run test',
                rawInput: { command: 'npm run test', cwd: '/repo' },
                outputText: 'PASS',
                status: 'completed',
              },
            ],
          }),
        ),
      );

      // Changed files tab count and +N/-M badges remain visible on Steps tab
      expect(nativeHtml).toContain('Changed files (1)');
      expect(nativeHtml).toContain('+2');
      expect(nativeHtml).toContain('-1');
      expect(nativeHtml).toContain('lazy-demo.ts');
      expect(nativeHtml).toContain('data-message-id="tool:n-edit-1"');
      expect(nativeHtml).toContain('aria-expanded="false"');
      // Hidden diff tabpanel and closed row bodies stay unmounted
      expect(nativeHtml).not.toContain('ah-diff-file-list');
      expect(nativeHtml).not.toContain('ah-diff-viewer-wrap');
      expect(nativeHtml).not.toContain('ah-tool-body');
      expect(nativeHtml).not.toContain('remote-card-mini-copy');
      // Closed native rows defer JSON.stringify formatting
      expect(stringifySpy).not.toHaveBeenCalled();

      // Remote AgentHubActivityGroup also keeps Changed files badge while unmounting .ah-diff-file-list on Steps tab
      const remoteHtml = renderToStaticMarkup(
        createElement(AgentHubActivityGroup, {
          isEn: true,
          defaultExpanded: true,
          entries: [
            {
              type: 'tool',
              item: {
                id: 'r-edit-1',
                kind: 'tool',
                title: 'edit_file: src/lazy-demo.ts',
                text: '',
                diff: patch,
                status: 'completed',
              },
            },
          ],
        }),
      );
      expect(remoteHtml).toContain('Changed files (1)');
      expect(remoteHtml).toContain('+2');
      expect(remoteHtml).toContain('-1');
      expect(remoteHtml).not.toContain('ah-diff-file-list');
      expect(remoteHtml).not.toContain('ah-diff-viewer-wrap');
      expect(remoteHtml).not.toContain('ah-tool-body');
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
