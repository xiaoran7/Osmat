/**
 * Osmat — Remote Chat Reading & Active-Turn Streaming Performance Regression Suite (`chat-reading-perf.test.ts`).
 * Verifies:
 * 1. `buildTurnRenderBlocks` reconciles unchanged activity block `entries` references against `previousBlocks`
 *    without mutating `previousBlocks`, while returning fresh arrays on any tool/thinking/preference change.
 * 2. `AgentHubMainStage` keeps completed active-turn `AgentHubActivityGroup` cards at 0 shallow `React.memo`
 *    busts and 0 redundant `aggregateFileDiffs` runs across 100 trailing assistant streaming tokens.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null, aggregateDiffCalls: 0 }));

vi.mock('../src/lib/universalDiffParser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/universalDiffParser')>();
  const aggregateFileDiffs: typeof actual.aggregateFileDiffs = (diffs) => {
    harnessBox.aggregateDiffCalls += 1;
    return actual.aggregateFileDiffs(diffs);
  };
  return { ...actual, aggregateFileDiffs };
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
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps as never);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current ? (typeof document !== 'undefined' ? getSnap() : (getServer ?? getSnap)()) : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
  };
});

import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubMainStage, type AgentHubMainStageProps } from '../src/components/AgentHubMainStage';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks, type TurnRenderBlock } from '../src/lib/agenthubTurnBlocks';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

type AnyEl = ReactElement<Record<string, unknown>>;

const RawMainStage = (AgentHubMainStage as unknown as { type: (props: AgentHubMainStageProps) => ReactNode }).type;

function createHarness(): HookHarness {
  return { states: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0 };
}

function renderWithHarness<P>(fn: (props: P) => ReactNode, props: P, harness: HookHarness): ReactNode {
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.memoIdx = 0;
  harness.effectIdx = 0;
  harnessBox.current = harness;
  try {
    return fn(props);
  } finally {
    harnessBox.current = null;
  }
}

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

function shallowPropsEqual(prev: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (!Object.prototype.hasOwnProperty.call(next, key) || !Object.is(prev[key], next[key])) {
      return false;
    }
  }
  return true;
}

function makeEditDiff(fileIndex: number): string {
  const lines = [
    `--- a/src/module-${fileIndex}.ts`,
    `+++ b/src/module-${fileIndex}.ts`,
    '@@ -1,6 +1,8 @@',
    ` export const moduleId = ${fileIndex};`,
    '-export const version = 1;',
    '+export const version = 2;',
    `+export function compute_${fileIndex}(x: number): number { return x * ${fileIndex + 1}; }`,
  ];
  return lines.join('\n');
}

function makeEditTool(id: string, fileIndex: number, turnId: string): MergedRemoteTranscriptItem {
  return {
    id,
    kind: 'tool',
    turnId,
    title: `edit_file: src/module-${fileIndex}.ts`,
    text: `Updated src/module-${fileIndex}.ts`,
    diff: makeEditDiff(fileIndex),
    status: 'completed',
  };
}

function makeHub(activeItems: MergedRemoteTranscriptItem[]): AgentHubGlobalStore {
  return {
    configured: true,
    browserOnline: true,
    streamState: 'connected',
    controlPhase: 'controlled',
    cmdBusy: false,
    loadingHistory: false,
    hasPendingOptimisticPrompt: false,
    activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' },
    activeItems,
    activePlanSteps: [],
    activePendingApprovals: [],
    activePendingQuestions: [],
    queue: { items: [], attachments: [], setAttachments: () => {} },
    resolvingIds: new Set<string>(),
    pendingCountForSession: () => 0,
    runners: [{ id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' }],
    sessions: [],
    refreshActiveHistory: async () => {},
    sendOptimisticPrompt: async () => true,
    sendSessionCommand: async () => true,
    resolveApproval: async () => true,
    answerQuestion: async () => true,
    retryOptimisticPrompt: async () => true,
    dismissOptimisticPrompt: () => {},
  } as unknown as AgentHubGlobalStore;
}

function makeRunningSession(): RemoteSessionInfo {
  return {
    runnerId: 'r1',
    hubSessionId: 's-perf',
    title: 'Active Streaming Perf',
    agent: 'codex',
    workspacePath: 'D:/DemoSpace/Osmat',
    executionState: 'running',
    currentTurnId: 'turn-30',
    controlConnected: true,
    hostGeneration: 'g1',
    online: true,
  };
}

function findActivityBlock(blocks: ReadonlyArray<TurnRenderBlock>, key?: string) {
  return blocks.find(
    (block): block is Extract<TurnRenderBlock, { kind: 'activity' }> =>
      block.kind === 'activity' && (key === undefined || block.key === key),
  );
}

afterEach(() => {
  harnessBox.current = null;
  harnessBox.aggregateDiffCalls = 0;
});

describe('buildTurnRenderBlocks activity reference reconciliation & active-turn streaming perf', () => {
  it('reuses unchanged activity entries references without mutating previousBlocks and allocates fresh arrays on any change', () => {
    const user: MergedRemoteTranscriptItem = { id: 'u1', kind: 'user', turnId: 't1', text: 'Refactor modules' };
    const tool1 = makeEditTool('tool-1', 1, 't1');
    const tool2 = makeEditTool('tool-2', 2, 't1');
    const settledThinking: MergedRemoteTranscriptItem = {
      id: 'th-1',
      kind: 'assistant',
      turnId: 't1',
      text: '<thinking>Checked module 1 and module 2.</thinking>',
    };
    const replyV1: MergedRemoteTranscriptItem = {
      id: 'a1',
      kind: 'assistant',
      turnId: 't1',
      text: 'Working on it',
      phase: 'final_answer',
    };
    const replyV2: MergedRemoteTranscriptItem = {
      ...replyV1,
      text: 'Working on it — step 1 complete.',
    };

    const opts = { mergeAdjacentTools: true, showReasoning: true, showToolActivity: true, isStreaming: true };
    const blocks1 = buildTurnRenderBlocks([user, tool1, tool2, settledThinking, replyV1], opts);
    const act1 = findActivityBlock(blocks1);
    expect(act1).toBeDefined();
    const prevSnapshot = [...act1!.entries];

    // 1) Trailing assistant token arrives with previousBlocks -> exact same `entries` array reference
    const blocks2 = buildTurnRenderBlocks([user, tool1, tool2, settledThinking, replyV2], {
      ...opts,
      previousBlocks: blocks1,
    });
    const act2 = findActivityBlock(blocks2, act1!.key);
    expect(act2).toBeDefined();
    expect(act2!.entries).toBe(act1!.entries);
    expect(act1!.entries).toEqual(prevSnapshot);

    // 2) Omitting previousBlocks preserves baseline fresh-array behavior
    const blocksWithoutPrev = buildTurnRenderBlocks([user, tool1, tool2, settledThinking, replyV2], opts);
    const actWithoutPrev = findActivityBlock(blocksWithoutPrev, act1!.key);
    expect(actWithoutPrev).toBeDefined();
    expect(actWithoutPrev!.entries).not.toBe(act1!.entries);
    expect(actWithoutPrev!.entries).toEqual(act1!.entries);

    // 3) Tool item reference changes -> fresh `entries` reference (no stale tool card)
    const tool2Updated: MergedRemoteTranscriptItem = { ...tool2, text: 'Updated again' };
    const blocksToolChanged = buildTurnRenderBlocks([user, tool1, tool2Updated, settledThinking, replyV2], {
      ...opts,
      previousBlocks: blocks2,
    });
    const actToolChanged = findActivityBlock(blocksToolChanged, act1!.key);
    expect(actToolChanged).toBeDefined();
    expect(actToolChanged!.entries).not.toBe(act2!.entries);

    // 4) Entry count changes (extra tool added) -> fresh `entries` reference & previousBlocks untouched
    const tool3 = makeEditTool('tool-3', 3, 't1');
    const blocksCountChanged = buildTurnRenderBlocks([user, tool1, tool2, tool3, settledThinking, replyV2], {
      ...opts,
      previousBlocks: blocks2,
    });
    const actCountChanged = findActivityBlock(blocksCountChanged, act1!.key);
    expect(actCountChanged).toBeDefined();
    expect(actCountChanged!.entries).not.toBe(act2!.entries);
    expect(actCountChanged!.entries.length).toBe(act2!.entries.length + 1);
    expect(act2!.entries).toEqual(prevSnapshot);

    // 5) Thinking text or `unclosed` changes -> fresh `entries` reference
    const liveThinkingV1: MergedRemoteTranscriptItem = {
      id: 'th-live',
      kind: 'assistant',
      turnId: 't1',
      text: '<thinking>Analyzing diff',
    };
    const liveThinkingV2: MergedRemoteTranscriptItem = {
      ...liveThinkingV1,
      text: '<thinking>Analyzing diff line 2',
    };
    const liveBlocks1 = buildTurnRenderBlocks([user, liveThinkingV1], opts);
    const liveAct1 = findActivityBlock(liveBlocks1);
    expect(liveAct1?.entries[0]).toMatchObject({ type: 'thinking', unclosed: true });

    const liveBlocksTextChanged = buildTurnRenderBlocks([user, liveThinkingV2], {
      ...opts,
      previousBlocks: liveBlocks1,
    });
    expect(findActivityBlock(liveBlocksTextChanged)?.entries).not.toBe(liveAct1!.entries);

    // Closing stream flips `unclosed: true` -> `unclosed: false`, requiring a fresh `entries` array
    const settledLiveBlocks = buildTurnRenderBlocks([user, liveThinkingV1], {
      ...opts,
      isStreaming: false,
      previousBlocks: liveBlocks1,
    });
    const settledLiveAct = findActivityBlock(settledLiveBlocks);
    expect(settledLiveAct?.entries[0]).toMatchObject({ type: 'thinking', unclosed: false });
    expect(settledLiveAct?.entries).not.toBe(liveAct1!.entries);

    // 6) Display preference toggles (`showReasoning`, `showToolActivity`, `mergeAdjacentTools`)
    const hideReasoningBlocks = buildTurnRenderBlocks([user, tool1, tool2, settledThinking, replyV2], {
      ...opts,
      showReasoning: false,
      previousBlocks: blocks2,
    });
    expect(findActivityBlock(hideReasoningBlocks)?.entries).not.toBe(act2!.entries);
    expect(findActivityBlock(hideReasoningBlocks)?.entries.every(e => e.type === 'tool')).toBe(true);

    const hideToolsBlocks = buildTurnRenderBlocks([user, tool1, tool2, settledThinking, replyV2], {
      ...opts,
      showToolActivity: false,
      previousBlocks: blocks2,
    });
    expect(findActivityBlock(hideToolsBlocks)?.entries).not.toBe(act2!.entries);
    expect(findActivityBlock(hideToolsBlocks)?.entries.every(e => e.type === 'thinking')).toBe(true);

    const unmergedBlocks = buildTurnRenderBlocks([user, tool1, tool2, settledThinking, replyV2], {
      ...opts,
      mergeAdjacentTools: false,
      previousBlocks: blocks2,
    });
    const unmergedActivities = unmergedBlocks.filter(b => b.kind === 'activity');
    expect(unmergedActivities.length).toBe(3);
    expect(unmergedActivities[0]?.entries).not.toBe(act2!.entries);
  });

  it('keeps completed active-turn AgentHubActivityGroup at 0 memo busts and 0 aggregateFileDiffs runs over 100 tokens (30 turns, 10 edit tools)', () => {
    const historicalItems: MergedRemoteTranscriptItem[] = [];
    for (let turn = 1; turn <= 29; turn += 1) {
      historicalItems.push(
        { id: `u-${turn}`, kind: 'user', turnId: `turn-${turn}`, text: `Turn ${turn} prompt` },
        { id: `a-${turn}`, kind: 'assistant', turnId: `turn-${turn}`, text: `Turn ${turn} completed answer.`, phase: 'final_answer' },
      );
    }

    const activeTurnUser: MergedRemoteTranscriptItem = {
      id: 'u-30',
      kind: 'user',
      turnId: 'turn-30',
      text: 'Apply 10 module updates and summarize.',
    };
    const activeTurnTools: MergedRemoteTranscriptItem[] = Array.from({ length: 10 }, (_, idx) =>
      makeEditTool(`t-30-${idx + 1}`, idx + 1, 'turn-30'),
    );
    const activeTurnPrefix: MergedRemoteTranscriptItem[] = [...historicalItems, activeTurnUser, ...activeTurnTools];

    const session = makeRunningSession();
    const chatPrefs = { ...DEFAULT_UI_PREFS.chat, mergeAdjacentTools: true, showToolActivity: true, showReasoning: true };
    const harness = createHarness();

    const prevActivityProps = new Map<string, Record<string, unknown>>();
    const renderStageAndCheckActivityGroups = (items: MergedRemoteTranscriptItem[], countMetrics: boolean): number => {
      const tree = renderWithHarness(
        RawMainStage,
        { agentHub: makeHub(items), session, isMobile: false, chatPrefs },
        harness,
      );
      const groups = collectElements(tree, el => el.type === AgentHubActivityGroup);
      expect(groups.length).toBe(1);
      let busts = 0;
      for (const el of groups) {
        const key = String(el.key ?? '');
        const prev = prevActivityProps.get(key);
        const memoHit = prev !== undefined && shallowPropsEqual(prev, el.props);
        if (!memoHit) {
          if (countMetrics) busts += 1;
          prevActivityProps.set(key, el.props);
          // Execute expanded AgentHubActivityGroup so ToolActivityPanel runs aggregateFileDiffs on every mount/bust.
          renderToStaticMarkup(createElement(AgentHubActivityGroup, { ...(el.props as never), defaultExpanded: true }));
        }
      }
      return busts;
    };

    // Initial mount frame (populates turnBlocksCacheRef and mounts the completed 10-tool activity group)
    renderStageAndCheckActivityGroups(
      [...activeTurnPrefix, { id: 'a-30', kind: 'assistant', turnId: 'turn-30', text: 'Summary:', phase: 'final_answer' }],
      false,
    );
    expect(harnessBox.aggregateDiffCalls).toBe(1);

    // Stream 100 trailing assistant tokens on turn 30
    harnessBox.aggregateDiffCalls = 0;
    const frameDurationsMs: number[] = [];
    const heapBefore = process.memoryUsage().heapUsed;
    let totalMemoBusts = 0;
    let streamedText = 'Summary:';

    for (let token = 1; token <= 100; token += 1) {
      streamedText += ` token_${token}`;
      const frameItems: MergedRemoteTranscriptItem[] = [
        ...activeTurnPrefix,
        { id: 'a-30', kind: 'assistant', turnId: 'turn-30', text: streamedText, phase: 'final_answer' },
      ];
      const t0 = performance.now();
      totalMemoBusts += renderStageAndCheckActivityGroups(frameItems, true);
      frameDurationsMs.push(performance.now() - t0);
    }

    const heapDeltaKb = Math.round((process.memoryUsage().heapUsed - heapBefore) / 1024);
    const sortedMs = [...frameDurationsMs].sort((a, b) => a - b);
    const medianMs = sortedMs[Math.floor(sortedMs.length * 0.5)] ?? 0;
    const p95Ms = sortedMs[Math.min(sortedMs.length - 1, Math.floor(sortedMs.length * 0.95))] ?? 0;

    if (process.env.OSMAT_BENCH_LOG === '1') {
      console.log(
        `[chat-reading-perf] tokens=100 memoBusts=${totalMemoBusts} (${(totalMemoBusts / 100).toFixed(2)}/token) ` +
        `aggregateFileDiffs=${harnessBox.aggregateDiffCalls} medianMs=${medianMs.toFixed(3)} p95Ms=${p95Ms.toFixed(3)} heapDeltaKb=${heapDeltaKb}`,
      );
    }

    expect(totalMemoBusts).toBe(0);
    expect(harnessBox.aggregateDiffCalls).toBe(0);
  });
});
