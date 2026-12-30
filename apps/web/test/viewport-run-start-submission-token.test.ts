/**
 * Regression tests: decouple viewport scroll-to-bottom trigger from `run_start` `userEntryId` reconciliation.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;
function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/utils/useChatViewportStage', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/useChatViewportStage')>('../src/utils/useChatViewportStage');
  return {
    ...actual,
    useOsmatChatViewportStage: vi.fn(actual.useOsmatChatViewportStage),
  };
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { I18nProvider } from '../src/i18n/messages';
import { useProductRunActions } from '../src/state/productRunActions';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import {
  DEFAULT_PRODUCT_SETTINGS,
  normalizeIncomingFrame,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';
import { resetScrollMapCacheForTest } from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

function createMockScrollHost(initial: { clientHeight: number; scrollHeight: number; scrollTop: number }) {
  let scrollHeight = initial.scrollHeight;
  let scrollTop = initial.scrollTop;
  const listeners: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];
  const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = [];

  return {
    clientHeight: initial.clientHeight,
    clientWidth: 1000,
    offsetWidth: 1000,
    scrollCalls,
    get scrollHeight() { return scrollHeight; },
    set scrollHeight(v: number) { scrollHeight = v; },
    get scrollTop() { return scrollTop; },
    set scrollTop(v: number) {
      const maxTop = Math.max(0, scrollHeight - initial.clientHeight);
      scrollTop = Math.max(0, Math.min(v, maxTop));
    },
    scrollTo(opts: ScrollToOptions | number, y?: number) {
      const top = typeof opts === 'number' ? (y ?? 0) : (opts.top ?? scrollTop);
      const behavior = typeof opts === 'number' ? undefined : opts.behavior;
      scrollCalls.push({ top, behavior });
      const maxTop = Math.max(0, scrollHeight - initial.clientHeight);
      scrollTop = Math.max(0, Math.min(top, maxTop));
    },
    style: { overflowAnchor: '', setProperty: () => {} },
    getBoundingClientRect: () => ({ top: 0, bottom: initial.clientHeight, height: initial.clientHeight }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions) {
      listeners.push({ type, fn, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture) });
    },
    removeEventListener(type: string, fn: (e: Event) => void, opts?: boolean | EventListenerOptions) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const idx = listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    dispatchBubble(type: string) {
      const evt = { target: this } as unknown as Event;
      for (const l of listeners) {
        if (l.type === type && !l.capture) l.fn(evt);
      }
    },
  };
}

function mountViewportStage(host: ReturnType<typeof createMockScrollHost>, sessionScopeKey: string) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const getScrollHost = () => host as unknown as HTMLElement;

  const render = (args: { contentVersion: string | number; submission?: string | number }) => {
    activeHarness = harness;
    harness.cursor = 0;
    harness.pendingEffects = [];
    try {
      const call = () => useOsmatChatViewportStage({
        getScrollHost,
        sessionScopeKey,
        hasItems: true,
        isLoading: false,
        contentVersion: args.contentVersion,
        submission: args.submission,
      });
      const result = call();
      const prevStates = [...harness.states];
      for (const eff of harness.pendingEffects) {
        const prev = harness.effects[eff.index];
        if (!prev || depsChanged(prev.deps, eff.deps)) {
          prev?.cleanup?.();
          const cleanup = eff.create();
          harness.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      }
      if (harness.states.some((v, i) => !Object.is(v, prevStates[i]))) {
        harness.cursor = 0;
        harness.pendingEffects = [];
        return call();
      }
      return result;
    } finally {
      activeHarness = null;
    }
  };

  const unmount = () => {
    for (const eff of harness.effects) eff?.cleanup?.();
  };

  return { render, unmount };
}

function makeSession(sessionId: string, entries: SessionTreeEntry[]): PersistentChatSession {
  return {
    sessionId,
    title: 'Viewport Submission Token Test',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    entries,
    activeLeafId: entries.at(-1)?.id ?? null,
    todos: [],
  };
}

function createRunActionHarness(session: PersistentChatSession) {
  let sessions: PersistentChatSession[] = [session];
  const sessionsRef = { current: sessions };
  const streamingRunRef = { current: null as ActiveStreamingRun | null };
  const setStreamingRunSnapshots: Array<ActiveStreamingRun | null> = [];
  const runEpochRef = { current: 1 };

  let actions!: ReturnType<typeof useProductRunActions>;
  renderToStaticMarkup(createElement(function Harness() {
    actions = useProductRunActions({
      connectionMode: 'server-hub',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      models: [],
      selectedWorkspacePath: '',
      selectedAgentId: 'osmat',
      strengthProfile: 'strong-pi',
      selectedModelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      effortLevel: 'medium',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      pendingApproval: null,
      pendingApprovals: [],
      setPendingApprovals: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: (u) => {
        sessions = typeof u === 'function' ? u(sessions) : u;
        sessionsRef.current = sessions;
      },
      setStreamingRun: (u) => {
        const next = typeof u === 'function' ? u(streamingRunRef.current) : u;
        streamingRunRef.current = next;
        setStreamingRunSnapshots.push(next);
      },
      setLastRunAborted: vi.fn(),
      setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setPromptSuggestion: vi.fn(),
      setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(),
      removeQueuedPrompt: vi.fn(),
      pushToast: vi.fn(),
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: session.sessionId },
      sessionsRef,
      streamingRunRef,
      startingRunRef: { current: false },
      queuedBySessionRef: { current: {} },
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      runEpochRef,
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef: { current: new Set<string>() },
      sendPromptRef: { current: async () => false },
    });
    return null;
  }));

  return {
    actions,
    getSession: () => sessions[0]!,
    getStreamingRun: () => streamingRunRef.current,
    getSnapshots: () => setStreamingRunSnapshots,
    sessionsRef,
    streamingRunRef,
    runEpochRef,
  };
}

describe('@osmat/web viewport submission token stability across run_start reconciliation', () => {
  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps scrollTop at 400 (0px yank) when run_start reconciles runId and userEntryId, while still scrolling to bottom on the next manual submission', async () => {
    const sid = 'sess-j5-run-start-no-yank';
    const history: SessionTreeEntry[] = [
      { id: 'u0', parentId: null, timestamp: '2026-12-28T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old Q' },
      { id: 'a0', parentId: 'u0', timestamp: '2026-12-28T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Old A' },
    ];
    const runHarness = createRunActionHarness(makeSession(sid, history));

    // Hold the first SSE fetch open so we can inspect initRun, scroll up, and drive run_start reconciliation.
    let releaseFirstStream!: () => void;
    const firstStreamBarrier = new Promise<void>((resolve) => { releaseFirstStream = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => {
      await firstStreamBarrier;
      return new Response(
        `event: run_done\ndata: ${JSON.stringify({ type: 'run_done', runId: 'srv_run_1', sessionId: sid, turnsExecuted: 1 })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }));

    const host = createMockScrollHost({ clientHeight: 600, scrollHeight: 3000, scrollTop: 2400 });
    const stage = mountViewportStage(host, `local:${sid}`);
    stage.render({ contentVersion: '2:0:0:a0', submission: undefined });

    // 1. User manually submits turn 1.
    const send1Promise = runHarness.actions.sendPrompt('First question', sid);
    await Promise.resolve();
    const initRun1 = runHarness.getStreamingRun();
    expect(initRun1).not.toBeNull();
    expect(initRun1!.submissionToken).toBeTruthy();
    expect(initRun1!.submittedEntryId).toBe(`${initRun1!.runId}_user`);
    const initialToken1 = initRun1!.submissionToken!;
    const optimisticUserId1 = initRun1!.submittedEntryId!;

    stage.render({ contentVersion: '3:0:1:u1', submission: initRun1!.submissionToken });
    expect(host.scrollTop).toBe(2400);

    // 2. Before run_start arrives, user scrolls up to read history at scrollTop = 400.
    host.scrollTop = 400;
    host.dispatchBubble('scroll');
    const readingState = stage.render({ contentVersion: '3:0:1:u1', submission: initRun1!.submissionToken });
    expect(host.scrollTop).toBe(400);
    expect(readingState.showScrollToBottom).toBe(true);

    // 3. Server SSE run_start arrives and reconciles both runId and submittedEntryId.
    const processor = createRunStreamEventProcessor(
      {
        runEpochRef: runHarness.runEpochRef,
        deletedSessionIdsRef: { current: new Set<string>() },
        sessionsRef: runHarness.sessionsRef,
        streamingRunRef: runHarness.streamingRunRef,
        liveEntriesRef: { current: [] },
        manualAbortedRef: { current: false },
        setSessions: (u) => {
          runHarness.sessionsRef.current = typeof u === 'function' ? u(runHarness.sessionsRef.current) : u;
        },
        setStreamingRun: (u) => {
          runHarness.streamingRunRef.current = typeof u === 'function' ? u(runHarness.streamingRunRef.current) : u;
        },
        setLastRunAborted: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setPendingApprovals: vi.fn(),
        pushToast: vi.fn(),
      },
      {
        sid,
        initialRunId: initRun1!.runId,
        myEpoch: runHarness.runEpochRef.current,
        initialModel: 'anthropic/claude-opus-4-6',
        initialMode: 'pi-sovereign',
        initialEntries: [runHarness.sessionsRef.current[0]!.entries.at(-1)!],
      },
    );
    const emitted: NormalizedRunStreamEvent[] = [];
    normalizeIncomingFrame(
      'run_start',
      {
        type: 'run_start',
        runId: 'srv_run_1',
        sessionId: sid,
        userEntryId: 'srv_user_1',
        modelId: 'anthropic/claude-opus-4-6',
        resolvedMode: 'pi-sovereign',
        executionPlane: 'cloud-hub',
        timestamp: '2026-12-28T00:00:02.000Z',
      },
      sid,
      'anthropic/claude-opus-4-6',
      (ev) => emitted.push(ev),
    );
    for (const ev of emitted) processor.handleEvent(ev);

    const reconciledRun1 = runHarness.getStreamingRun()!;
    // Canonical runId, submittedEntryId, and session tree entry ID are reconciled as expected.
    expect(reconciledRun1.runId).toBe('srv_run_1');
    expect(reconciledRun1.submittedEntryId).toBe('srv_user_1');
    expect(reconciledRun1.submittedEntryId).not.toBe(optimisticUserId1);
    expect(runHarness.sessionsRef.current[0]!.entries.some((e) => e.id === 'srv_user_1')).toBe(true);
    // Immutable submissionToken stays identical across run_start reconciliation.
    expect(reconciledRun1.submissionToken).toBe(initialToken1);

    // Viewport re-renders with reconciled contentVersion & unchanged submissionToken -> 0px yank!
    const postReconcileState = stage.render({ contentVersion: '3:0:1:srv_user_1', submission: reconciledRun1.submissionToken });
    expect(host.scrollTop).toBe(400);
    expect(postReconcileState.showScrollToBottom).toBe(true);

    // Finish turn 1.
    releaseFirstStream();
    await send1Promise;
    stage.render({ contentVersion: '4:0:0:srv_a1', submission: undefined });
    expect(host.scrollTop).toBe(400);

    // 4. User submits a brand-new manual message -> new submissionToken -> viewport scrolls smoothly to bottom.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `event: run_done\ndata: ${JSON.stringify({ type: 'run_done', runId: 'srv_run_2', sessionId: sid, turnsExecuted: 1 })}\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )));
    const send2Promise = runHarness.actions.sendPrompt('Second manual question', sid);
    await Promise.resolve();
    const initRun2 = runHarness.getSnapshots().findLast((r) => r !== null && r.submissionToken !== initialToken1);
    expect(initRun2).toBeDefined();
    expect(initRun2!.submissionToken).toBeTruthy();
    expect(initRun2!.submissionToken).not.toBe(initialToken1);

    stage.render({ contentVersion: '5:0:1:u2', submission: initRun2!.submissionToken });
    expect(host.scrollTop).toBe(2400);
    await send2Promise;
    stage.unmount();
  });

  it('does not set submissionToken or yank scrollTop for queued auto-continuation submissions', async () => {
    const sid = 'sess-j5-queued-no-yank';
    const history: SessionTreeEntry[] = [
      { id: 'u0', parentId: null, timestamp: '2026-12-28T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old Q' },
      { id: 'a0', parentId: 'u0', timestamp: '2026-12-28T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Old A' },
    ];
    const runHarness = createRunActionHarness(makeSession(sid, history));

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      [
        `event: run_start\ndata: ${JSON.stringify({ type: 'run_start', runId: 'srv_q_run', sessionId: sid, userEntryId: 'srv_q_user', modelId: 'anthropic/claude-opus-4-6', resolvedMode: 'pi-sovereign', executionPlane: 'cloud-hub', timestamp: '2026-12-28T00:00:02.000Z' })}`,
        `event: run_done\ndata: ${JSON.stringify({ type: 'run_done', runId: 'srv_q_run', sessionId: sid, turnsExecuted: 1 })}`,
      ].join('\n\n') + '\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )));

    const host = createMockScrollHost({ clientHeight: 600, scrollHeight: 3000, scrollTop: 2400 });
    const stage = mountViewportStage(host, `local:${sid}`);
    stage.render({ contentVersion: '2:0:0:a0', submission: undefined });

    // User scrolls up to scrollTop = 400.
    host.scrollTop = 400;
    host.dispatchBubble('scroll');
    stage.render({ contentVersion: '2:0:0:a0', submission: undefined });
    expect(host.scrollTop).toBe(400);

    // Queued auto-continuation fires with opts.queuedId.
    await runHarness.actions.sendPrompt('Queued follow-up', sid, { queuedId: 'q-1' });
    const nonNullRuns = runHarness.getSnapshots().filter((r): r is ActiveStreamingRun => r !== null);
    expect(nonNullRuns.length).toBeGreaterThan(0);
    for (const run of nonNullRuns) {
      expect(run.submissionToken).toBeUndefined();
      expect(run.submittedEntryId).toBeUndefined();
      stage.render({ contentVersion: `3:0:1:${run.runId}`, submission: run.submissionToken });
      expect(host.scrollTop).toBe(400);
    }
    stage.unmount();
  });

  it('wires OsmatRemoteTimeline to pass immutable submissionToken rather than mutable submittedEntryId', () => {
    const spy = vi.mocked(useOsmatChatViewportStage);
    spy.mockClear();
    const session = makeSession('sess-timeline-wire', [
      { id: 'u1', parentId: null, timestamp: '2026-12-28T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Hello' },
    ]);
    const renderWithRun = (streamingRun: ActiveStreamingRun | null) =>
      renderToStaticMarkup(createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteTimeline, {
          store: {
            activeSession: session,
            models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6' }],
            streamingRun,
            sessionHistory: 'ready',
            findInChatOpen: false,
            findInChatQuery: '',
            setFindInChatOpen: () => {},
            addQuote: () => {},
            sendPrompt: async () => false,
            selectSession: () => {},
          } as unknown as OsmatProductStore,
          isMobile: false,
        }),
      ));

    renderWithRun({
      runId: 'srv_run_9',
      submittedEntryId: 'srv_user_9',
      submissionToken: 'run_client_9',
      sessionId: session.sessionId,
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ submission: 'run_client_9' }));

    renderWithRun({
      runId: 'srv_run_10',
      submittedEntryId: 'srv_user_10',
      sessionId: session.sessionId,
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ submission: undefined }));
  });
});
