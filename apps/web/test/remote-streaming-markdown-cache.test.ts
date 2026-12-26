/**
 * Osmat — Regression tests & 180-delta streaming benchmark for decoupling remote assistant
 * streaming state from active plan/tool progress (`remote-streaming-markdown-cache.test.ts`).
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  refIdx: number;
  memoIdx: number;
}

const instrumentation = vi.hoisted(() => ({
  harness: null as HookHarness | null,
  splitCalls: 0,
  highlightCalls: 0,
}));

vi.mock('../src/components/MarkdownExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/MarkdownExtras')>();
  return {
    ...actual,
    splitMarkdownBlocks: (content: string) => {
      instrumentation.splitCalls += 1;
      return actual.splitMarkdownBlocks(content);
    },
    highlightCodeTokens: (code: string, cleanLang: string) => {
      instrumentation.highlightCalls += 1;
      return actual.highlightCodeTokens(code, cleanLang);
    },
  };
});

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = instrumentation.harness;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = instrumentation.harness;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
  };
});

import { AgentHubMainStage, type AgentHubMainStageProps } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { FencedCodeBlock } from '../src/components/MarkdownCodeAndBlocks';
import { MarkdownView } from '../src/components/MarkdownView';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  isStreamingTailAssistantBlock,
  type TurnRenderBlock,
} from '../src/lib/agenthubTurnBlocks';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS, type OsmatChatUiPrefs } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

type AnyEl = ReactElement<Record<string, unknown>>;

const RawMainStage = (
  AgentHubMainStage as unknown as { type: (props: AgentHubMainStageProps) => ReactNode }
).type;

const RawMarkdownView = (
  MarkdownView as unknown as {
    type: (props: { content: string; isStreaming?: boolean; keyPrefix?: string }) => ReactNode;
  }
).type;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, acc: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as AnyEl;
  if (predicate(el)) acc.push(el);
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function makeHub(
  activeItems: MergedRemoteTranscriptItem[],
  overrides: Partial<AgentHubGlobalStore> = {},
): AgentHubGlobalStore {
  return {
    configured: true,
    browserOnline: true,
    streamState: 'connected',
    controlPhase: 'controlled',
    cmdBusy: false,
    loadingHistory: false,
    hasPendingOptimisticPrompt: false,
    runners: [{ id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' }],
    sessions: [],
    activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' },
    activeItems,
    activePlanSteps: [],
    activePendingApprovals: [],
    activePendingQuestions: [],
    queue: { items: [], attachments: [], setAttachments: () => {} },
    resolvingIds: new Set<string>(),
    pendingCountForSession: () => 0,
    refreshActiveHistory: async () => {},
    sendOptimisticPrompt: async () => true,
    sendSessionCommand: async () => true,
    resolveApproval: async () => true,
    answerQuestion: async () => true,
    retryOptimisticPrompt: async () => true,
    dismissOptimisticPrompt: () => {},
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-stream-1',
    title: 'Remote Streaming Session',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'running',
    currentTurnId: 'turn-1',
    controlConnected: true,
    hostGeneration: 'g1',
    online: true,
    ...overrides,
  };
}

function inspectMainStage(
  agentHub: AgentHubGlobalStore,
  session: RemoteSessionInfo,
  chatPrefs: OsmatChatUiPrefs = { ...DEFAULT_UI_PREFS.chat, showReasoning: true, suggestedReplies: true },
  locale: 'en' | 'zh' = 'en',
): { tree: ReactNode; html: string } {
  let tree: ReactNode = null;
  function Inspector() {
    tree = RawMainStage({ agentHub, session, isMobile: false, chatPrefs });
    return null;
  }
  renderToStaticMarkup(
    createElement(I18nProvider, { locale, setLocale: () => {} }, createElement(Inspector)),
  );
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(AgentHubMainStage, { agentHub, session, isMobile: false, chatPrefs }),
    ),
  );
  return { tree, html };
}

function buildStreamingDeltas(
  totalDeltas = 180,
  runTag = 'run',
): { deltas: string[]; openFenceDeltaCount: number } {
  const proseChunks: string[] = [];
  for (let i = 0; i < 70; i += 1) {
    proseChunks.push(
      i % 10 === 9
        ? `Summary bullet ${i} (${runTag}) with \`inline_symbol_${i}\` and **details**.\n\n`
        : `Token_${i}_${runTag} explains step ${i} of the remote streaming pipeline. `,
    );
  }
  const codeLines: string[] = ['```ts\n'];
  for (let i = 0; i < totalDeltas - proseChunks.length - 1; i += 1) {
    codeLines.push(`export const line_${i}: number = computeStep(${i}, "${runTag}_delta_${i}");\n`);
  }
  const chunks = [...proseChunks, ...codeLines];
  const deltas: string[] = [];
  let acc = '';
  for (const chunk of chunks) {
    acc += chunk;
    deltas.push(acc);
  }
  return { deltas, openFenceDeltaCount: codeLines.length };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

afterEach(() => {
  instrumentation.harness = null;
  vi.restoreAllMocks();
});

describe('isStreamingTailAssistantBlock pure helper', () => {
  const userBlock: TurnRenderBlock = {
    kind: 'message',
    key: 'u1',
    item: { id: 'u1', kind: 'user', text: 'Run checks' },
  };
  const earlierAssistantBlock: TurnRenderBlock = {
    kind: 'message',
    key: 'a1',
    item: { id: 'a1', kind: 'assistant', text: 'Earlier note' },
  };
  const activityBlock: TurnRenderBlock = {
    kind: 'activity',
    key: 'g:t1',
    entries: [{ type: 'tool', item: { id: 't1', kind: 'tool', title: 'bash', text: 'running', status: 'running' } }],
  };
  const tailAssistantBlock: TurnRenderBlock = {
    kind: 'message',
    key: 'a2',
    item: { id: 'a2', kind: 'assistant', text: 'Streaming output' },
  };
  const systemBlock: TurnRenderBlock = {
    kind: 'system',
    id: 'sys1',
    text: 'Notice',
    informational: true,
  };

  it('returns true only for the trailing assistant message in the last running turn without retry text', () => {
    const blocks = [userBlock, earlierAssistantBlock, activityBlock, tailAssistantBlock];
    expect(
      isStreamingTailAssistantBlock(tailAssistantBlock, blocks, {
        isLastTurn: true,
        isRemoteRunning: true,
        retryingText: null,
      }),
    ).toBe(true);
    expect(
      isStreamingTailAssistantBlock(tailAssistantBlock, blocks, {
        isLastTurn: true,
        isRemoteRunning: true,
        retryingText: '',
      }),
    ).toBe(true);
  });

  it('returns false for non-tail blocks, user/system/activity blocks, non-last turns, idle turns, and retry state', () => {
    const blocks = [userBlock, earlierAssistantBlock, activityBlock, tailAssistantBlock];
    expect(
      isStreamingTailAssistantBlock(earlierAssistantBlock, blocks, {
        isLastTurn: true,
        isRemoteRunning: true,
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(userBlock, [userBlock], {
        isLastTurn: true,
        isRemoteRunning: true,
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(activityBlock, [userBlock, activityBlock], {
        isLastTurn: true,
        isRemoteRunning: true,
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(systemBlock, [userBlock, systemBlock], {
        isLastTurn: true,
        isRemoteRunning: true,
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(tailAssistantBlock, blocks, {
        isLastTurn: false,
        isRemoteRunning: true,
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(tailAssistantBlock, blocks, {
        isLastTurn: true,
        isRemoteRunning: false,
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(tailAssistantBlock, blocks, {
        isLastTurn: true,
        isRemoteRunning: true,
        retryingText: 'Reconnecting 1/3',
      }),
    ).toBe(false);
    expect(
      isStreamingTailAssistantBlock(undefined, [], {
        isLastTurn: true,
        isRemoteRunning: true,
      }),
    ).toBe(false);
  });
});

describe('AgentHubMainStage streaming state gating & rendered markup', () => {
  const longOpenCodeReply = [
    'Drafting the patch while checks run:',
    '',
    '```ts',
    ...Array.from({ length: 42 }, (_, idx) => `const row_${idx} = ${idx};`),
  ].join('\n');

  it('passes isStreaming=true to tail assistant card when a plan step is in_progress and preserves LiveTurnProgress', () => {
    const hub = makeHub(
      [
        { id: 'u1', kind: 'user', text: 'Implement fix' },
        { id: 'a1', kind: 'assistant', text: longOpenCodeReply },
      ],
      {
        activePlanSteps: [
          { step: 'Inspect stage gating', status: 'completed' },
          { step: 'Stream implementation', status: 'in_progress' },
        ],
      },
    );

    const { tree, html } = inspectMainStage(hub, makeSession({ executionState: 'running' }));
    const cards = collectElements(tree, (el) => el.type === AgentHubMessageCard);
    expect(cards).toHaveLength(2);
    expect(cards[0]!.props.isStreaming).toBe(false); // user card
    expect(cards[1]!.props.isStreaming).toBe(true); // tail assistant card

    const progressEls = collectElements(tree, (el) => el.type === LiveTurnProgress);
    expect(progressEls).toHaveLength(1);
    expect(progressEls[0]!.props.eventPlanSteps).toHaveLength(2);

    expect(html).toContain('remote-md-content is-streaming');
    expect(html).toContain('· streaming…');
    expect(html).not.toContain('>Expand<');
    expect(html).not.toContain('timeline-followup-row');
  });

  it('passes isStreaming=true to tail assistant card when turn.items has a running tool and keeps thinking live shimmer', () => {
    const hub = makeHub([
      { id: 'u1', kind: 'user', text: 'Analyze and stream' },
      { id: 't1', kind: 'tool', title: 'run_tests', text: 'running...', status: 'running' },
      {
        id: 'a1',
        kind: 'assistant',
        text: 'Streaming answer:\n\n<thinking>Checking active tool output while streaming',
      },
    ]);

    const { tree, html } = inspectMainStage(
      hub,
      makeSession({ executionState: 'running' }),
      { ...DEFAULT_UI_PREFS.chat, showReasoning: true, showToolActivity: true, mergeAdjacentTools: false, suggestedReplies: true },
    );
    const cards = collectElements(tree, (el) => el.type === AgentHubMessageCard);
    expect(cards).toHaveLength(2);
    expect(cards[0]!.props.isStreaming).toBe(false);
    expect(cards[1]!.props.isStreaming).toBe(true);

    // Unclosed <thinking> inside the tail assistant card keeps live shimmer.
    expect(html).toContain('remote-text-shimmer');
    expect(html).toContain('>Thinking<');
    expect(html).not.toContain('timeline-followup-row');
  });

  it('passes isStreaming=false for user blocks, non-tail assistant blocks, reconnect retry state, and completed turns', () => {
    // 1. Multi-turn + non-tail assistant block in last running turn
    const multiHub = makeHub([
      { id: 'u0', kind: 'user', text: 'Earlier turn' },
      { id: 'a0', kind: 'assistant', text: 'Earlier answer' },
      { id: 'u1', kind: 'user', text: 'Current turn' },
      { id: 'a1', kind: 'assistant', text: 'Intermediate update', phase: 'commentary' },
      { id: 't1', kind: 'tool', title: 'read_file', text: 'ok', status: 'completed' },
      { id: 'a2', kind: 'assistant', text: 'Tail streaming answer', phase: 'final_answer' },
    ]);
    const { tree: multiTree } = inspectMainStage(multiHub, makeSession({ executionState: 'running' }));
    const multiCards = collectElements(multiTree, (el) => el.type === AgentHubMessageCard);
    expect(multiCards.map((c) => c.props.isStreaming)).toEqual([false, false, false, false, true]);

    // 2. Trailing user message while running
    const userTailHub = makeHub([{ id: 'u1', kind: 'user', text: 'Waiting for first token' }]);
    const { tree: userTailTree } = inspectMainStage(userTailHub, makeSession({ executionState: 'running' }));
    const userTailCards = collectElements(userTailTree, (el) => el.type === AgentHubMessageCard);
    expect(userTailCards).toHaveLength(1);
    expect(userTailCards[0]!.props.isStreaming).toBe(false);

    // 3. Reconnect retry state (`retryingText` present)
    const retryHub = makeHub(
      [
        { id: 'u1', kind: 'user', text: 'Stream with retry' },
        { id: 'a1', kind: 'assistant', text: longOpenCodeReply },
      ],
      {
        activeRetry: { cursor: 10, sinceMs: 1_000, attempt: '1/3', pausedMs: 0 },
      },
    );
    const { tree: retryTree, html: retryHtml } = inspectMainStage(retryHub, makeSession({ executionState: 'running' }));
    const retryCards = collectElements(retryTree, (el) => el.type === AgentHubMessageCard);
    expect(retryCards.map((c) => c.props.isStreaming)).toEqual([false, false]);
    expect(retryHtml).not.toContain('remote-md-content is-streaming');
    expect(retryHtml).not.toContain('timeline-followup-row');

    // 4. Completed turn (`executionState: 'idle'`) settles code block, enables Expand, and shows follow-ups
    const settledHub = makeHub([
      { id: 'u1', kind: 'user', text: 'Implement fix' },
      { id: 'a1', kind: 'assistant', text: `${longOpenCodeReply}\n\`\`\`` },
    ]);
    const { tree: settledTree, html: settledHtml } = inspectMainStage(
      settledHub,
      makeSession({ executionState: 'idle' }),
    );
    const settledCards = collectElements(settledTree, (el) => el.type === AgentHubMessageCard);
    expect(settledCards.map((c) => c.props.isStreaming)).toEqual([false, false]);
    expect(settledHtml).not.toContain('· streaming…');
    expect(settledHtml).toContain('>Expand<');
    expect(settledHtml).toContain('timeline-followup-row');
  });
});

describe('180-delta remote streaming benchmark (before vs after)', () => {
  function runStreamScenario(isStreamingDuringDeltas: boolean): {
    medianCpuMs: number;
    streamingSplitCalls: number;
    markdownCacheEvictions: number;
    streamingHighlightCalls: number;
    settlementHighlightCalls: number;
    highlightCacheEvictions: number;
  } {
    const scenarioTag = isStreamingDuringDeltas ? 'after' : 'before';
    const historyDocs = Array.from(
      { length: 200 },
      (_, idx) => `# History ${idx}\n\nSettled message ${idx} (${scenarioTag}).`,
    );
    const historyCodeSnippets = Array.from(
      { length: 100 },
      (_, idx) => `const cachedSnippet_${scenarioTag}_${idx} = ${idx};`,
    );

    const runOnce = (iteration: number, measureCaches: boolean) => {
      const { deltas } = buildStreamingDeltas(180, `${scenarioTag}_${iteration}`);
      const settledDoc = `${deltas.at(-1)!}\`\`\``;
      if (measureCaches) {
        for (const doc of historyDocs) {
          renderToStaticMarkup(createElement(MarkdownView, { content: doc, isStreaming: false }));
        }
        for (const snippet of historyCodeSnippets) {
          renderToStaticMarkup(
            createElement(
              I18nProvider,
              { locale: 'en', setLocale: () => {} },
              createElement(FencedCodeBlock, { lang: 'ts', code: snippet, isStreaming: false, findQuery: '' }),
            ),
          );
        }
      }

      const harness: HookHarness = { refs: [], memos: [], refIdx: 0, memoIdx: 0 };
      instrumentation.splitCalls = 0;
      instrumentation.highlightCalls = 0;

      const t0 = performance.now();
      for (let i = 0; i < deltas.length; i += 1) {
        harness.refIdx = 0;
        harness.memoIdx = 0;
        instrumentation.harness = harness;
        const viewEl = RawMarkdownView({
          content: deltas[i]!,
          isStreaming: isStreamingDuringDeltas,
          keyPrefix: 'bench',
        });
        instrumentation.harness = null;

        // Render the active tail block (where the open code fence lives) through real React SSR
        // to match React.memo skipping settled sibling MarkdownBlockItem re-renders.
        const blockEls = collectElements(viewEl, (el) => typeof el.props.block === 'string');
        const tailBlockEl = blockEls.at(-1);
        if (tailBlockEl) {
          renderToStaticMarkup(
            createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, tailBlockEl),
          );
        }
      }
      const cpuMs = performance.now() - t0;
      const streamingSplitCalls = instrumentation.splitCalls;
      const streamingHighlightCalls = instrumentation.highlightCalls;

      // Settlement render when turn finishes (`isStreaming = false`)
      instrumentation.highlightCalls = 0;
      harness.refIdx = 0;
      harness.memoIdx = 0;
      instrumentation.harness = harness;
      const settledEl = RawMarkdownView({ content: settledDoc, isStreaming: false, keyPrefix: 'bench' });
      instrumentation.harness = null;
      const settledTail = collectElements(settledEl, (el) => typeof el.props.block === 'string').at(-1);
      if (settledTail) {
        renderToStaticMarkup(
          createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, settledTail),
        );
      }
      const settlementHighlightCalls = instrumentation.highlightCalls;

      let markdownCacheEvictions = 0;
      let highlightCacheEvictions = 0;
      if (measureCaches) {
        // Probe MRU-first so surviving entries hit before any evicted entry re-inserts and cascades.
        instrumentation.splitCalls = 0;
        for (let idx = historyDocs.length - 1; idx >= 0; idx -= 1) {
          renderToStaticMarkup(createElement(MarkdownView, { content: historyDocs[idx]!, isStreaming: false }));
        }
        markdownCacheEvictions = instrumentation.splitCalls;

        instrumentation.highlightCalls = 0;
        for (let idx = historyCodeSnippets.length - 1; idx >= 0; idx -= 1) {
          renderToStaticMarkup(
            createElement(
              I18nProvider,
              { locale: 'en', setLocale: () => {} },
              createElement(FencedCodeBlock, {
                lang: 'ts',
                code: historyCodeSnippets[idx]!,
                isStreaming: false,
                findQuery: '',
              }),
            ),
          );
        }
        highlightCacheEvictions = instrumentation.highlightCalls;
      }

      return {
        cpuMs,
        streamingSplitCalls,
        markdownCacheEvictions,
        streamingHighlightCalls,
        settlementHighlightCalls,
        highlightCacheEvictions,
      };
    };

    const measured = runOnce(0, true);
    const samples = [measured.cpuMs];
    for (let run = 1; run <= 4; run += 1) {
      samples.push(runOnce(run, false).cpuMs);
    }

    return {
      medianCpuMs: median(samples),
      streamingSplitCalls: measured.streamingSplitCalls,
      markdownCacheEvictions: measured.markdownCacheEvictions,
      streamingHighlightCalls: measured.streamingHighlightCalls,
      settlementHighlightCalls: measured.settlementHighlightCalls,
      highlightCacheEvictions: measured.highlightCacheEvictions,
    };
  }

  it('eliminates full Markdown reparses, open-fence sync highlights, and LRU evictions during 180 streaming deltas', () => {
    // Verify AgentHubMainStage actually drives isStreaming=true with an in_progress plan step
    const stageHub = makeHub(
      [
        { id: 'u1', kind: 'user', text: 'Stream benchmark' },
        { id: 'a1', kind: 'assistant', text: 'Streaming...' },
      ],
      { activePlanSteps: [{ step: 'Active step', status: 'in_progress' }] },
    );
    const { tree } = inspectMainStage(stageHub, makeSession({ executionState: 'running' }));
    const tailCard = collectElements(tree, (el) => el.type === AgentHubMessageCard).at(-1);
    const stageStreamingFlag = Boolean(tailCard?.props.isStreaming);
    expect(stageStreamingFlag).toBe(true);

    const before = runStreamScenario(false);
    const after = runStreamScenario(stageStreamingFlag);

    // Baseline (old gating forced isStreaming=false): full reparses, sync highlights, and LRU thrashing
    expect(before.streamingSplitCalls).toBe(180);
    expect(before.markdownCacheEvictions).toBeGreaterThan(100);
    expect(before.streamingHighlightCalls).toBe(110);
    expect(before.highlightCacheEvictions).toBeGreaterThan(70);

    // After fix (isStreaming=true during deltas, false on settlement): zero reparses & zero evictions
    expect(after.streamingSplitCalls).toBe(0);
    expect(after.markdownCacheEvictions).toBe(0);
    expect(after.streamingHighlightCalls).toBe(0);
    expect(after.settlementHighlightCalls).toBe(1);
    expect(after.highlightCacheEvictions).toBe(0);
    expect(after.medianCpuMs).toBeLessThan(before.medianCpuMs);
  });
});
