/**
 * Behavioral regression tests for multi-page remote history partial-page caching
 * and bounded background retry on later-page HTTP failure.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, mockSubscribeRemoteStream, resetHooks } = vi.hoisted(() => {
  type Cleanup = (() => void) | void;
  const states: Array<{ value: unknown; setter: (next: unknown) => void }> = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ value: unknown; deps: unknown[] | undefined }> = [];
  const effects: Array<{ fn: () => Cleanup; deps: unknown[] | undefined; cleanup?: Cleanup }> = [];
  let sIdx = 0;
  let rIdx = 0;
  let mIdx = 0;
  let eIdx = 0;

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  };

  return {
    hookState: {
      states,
      refs,
      memos,
      effects,
      depsChanged,
      beginRender: () => { sIdx = 0; rIdx = 0; mIdx = 0; eIdx = 0; },
      nextState: () => sIdx++,
      nextRef: () => rIdx++,
      nextMemo: () => mIdx++,
      nextEffect: () => eIdx++,
      unmount: () => {
        for (const eff of effects) {
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = undefined;
        }
      },
    },
    mockSubscribeRemoteStream: vi.fn(() => () => {}),
    resetHooks: () => {
      for (const eff of effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      states.length = 0;
      refs.length = 0;
      memos.length = 0;
      effects.length = 0;
      sIdx = 0; rIdx = 0; mIdx = 0; eIdx = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const runEffect = (fn: () => (() => void) | void, deps?: unknown[]) => {
    const idx = hookState.nextEffect();
    const prev = hookState.effects[idx];
    if (!prev || hookState.depsChanged(prev.deps, deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = fn();
      hookState.effects[idx] = { fn, deps, cleanup };
    }
  };
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hookState.nextState();
      if (!hookState.states[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function'
              ? (updater as (p: unknown) => unknown)(slot.value)
              : updater;
          },
        };
        hookState.states[idx] = slot;
      }
      return [hookState.states[idx]!.value as T, hookState.states[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = hookState.nextRef();
      if (!hookState.refs[idx]) hookState.refs[idx] = { current: initial };
      return hookState.refs[idx] as { current: T };
    },
    useMemo: <T>(factory: () => T, deps?: unknown[]) => {
      const idx = hookState.nextMemo();
      const prev = hookState.memos[idx];
      if (!prev || hookState.depsChanged(prev.deps, deps)) {
        const value = factory();
        hookState.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = hookState.nextMemo();
      const prev = hookState.memos[idx];
      if (!prev || hookState.depsChanged(prev.deps, deps)) {
        hookState.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useContext: <T>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
    useSyncExternalStore: <T>(_subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T) => getSnapshot(),
    useLayoutEffect: runEffect,
    useEffect: runEffect,
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
  return {
    ...actual,
    subscribeRemoteStream: (...args: unknown[]) => mockSubscribeRemoteStream(...args),
  };
});

import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  clearCachedRemoteSessionEvents, createRemotePreloader, peekRemoteSession,
} from '../src/state/agentHubPreload';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'desk-1';
const HUB_ID = 'hub-multi';
const WORKSPACE = 'ws-test-multi';

const runner: RemoteRunnerInfo = {
  id: RUNNER_ID, online: true, hostGeneration: 'gen-1', universalPreview: true, hasFullDiscovery: true,
  workspaces: [WORKSPACE], workspaceLabels: {}, remoteFsSupported: true, candidates: [],
};

const session: RemoteSessionInfo = {
  runnerId: RUNNER_ID, hubSessionId: HUB_ID, providerSessionId: 'native-multi', agent: 'codex',
  online: true, controlConnected: true, hostGeneration: 'gen-1', workspacePath: WORKSPACE,
  executionState: 'idle', currentTurnId: null, lastActivityAtMs: 1_000, title: 'Multi-page session',
};

function makeMessageEvent(cursor: number, id: string, text: string, turnId: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: HUB_ID,
        raw: {
          params: {
            turnId,
            item: { type: 'agentMessage', id, text, phase: 'final_answer' },
          },
        },
      },
    },
  };
}

function makeDetailResponse(cursor = 400) {
  return {
    provider: 'codex',
    cursor,
    replay_epoch: 'epoch-1',
    commands: [],
    resume: { transcript: null, approvals: null },
    binding: {
      hub_session_id: HUB_ID,
      provider_session_id: 'native-multi',
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
      workspace_path: WORKSPACE,
      host_generation: 'gen-1',
    },
  };
}

function makeSessionsSnapshot() {
  return {
    cursor: 400,
    runners: [{
      runner_id: RUNNER_ID,
      online: true,
      host_generation: 'gen-1',
      universal_preview: true,
      workspaces: [WORKSPACE],
      candidates: [],
    }],
    sessions: [{
      runner_id: RUNNER_ID,
      hub_session_id: HUB_ID,
      provider_session_id: 'native-multi',
      provider: 'codex',
      online: true,
      control_connected: true,
      host_generation: 'gen-1',
      workspace_path: WORKSPACE,
      execution_state: 'idle',
      current_turn_id: null,
      last_activity_at_ms: 1_000,
      title: 'Multi-page session',
    }],
  };
}

function installBrowserStubs() {
  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('localStorage', localStorageStub);
  vi.stubGlobal('window', {
    localStorage: localStorageStub,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    location: { origin: 'https://osmat.test', href: 'https://osmat.test/', protocol: 'https:', port: '', hostname: 'osmat.test', pathname: '/' },
  });
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function renderStore(initialTarget = { runnerId: RUNNER_ID, hubSessionId: HUB_ID }) {
  hookState.beginRender();
  return useAgentHubStore({
    agentHubBaseUrl: 'https://hub.test',
    hasAgentHubAuth: true,
    initialTarget,
    onToast: () => {},
  });
}

describe('Partial-page cache state and multi-page history retry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
    resetHooks();
    clearCachedRemoteSessionEvents();
    installBrowserStubs();
    mockSubscribeRemoteStream.mockClear();
  });

  afterEach(() => {
    hookState.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearCachedRemoteSessionEvents();
  });

  it('preserves cursorMeta and fetchedAt on page-2 HTTP 502 and completes page 2 automatically on retry without duplicates', async () => {
    const page1Events = [
      makeMessageEvent(100, 'msg-1', 'Page 1 message A', 'turn-1'),
      makeMessageEvent(200, 'msg-2', 'Page 1 message B', 'turn-2'),
    ];
    const page2Events = [
      makeMessageEvent(300, 'msg-3', 'Page 2 message C', 'turn-3'),
      makeMessageEvent(400, 'msg-4', 'Page 2 message D', 'turn-4'),
    ];

    let page2FailuresRemaining = 1;
    let page2Requests = 0;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(400));
      }
      if (url.pathname.includes('/events')) {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (after === 0) {
          return Response.json({ cursor: 400, has_more: true, events: page1Events });
        }
        page2Requests += 1;
        if (page2FailuresRemaining > 0) {
          page2FailuresRemaining -= 1;
          return new Response('Bad Gateway', { status: 502 });
        }
        return Response.json({ cursor: 400, has_more: false, events: page2Events });
      }
      return Response.json(makeSessionsSnapshot());
    });
    vi.stubGlobal('fetch', fetchMock);

    const target = { runnerId: RUNNER_ID, hubSessionId: HUB_ID };
    let store = renderStore(target);
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore(target);

    // Page 1 rendered progressively without white-flash, while cache cursor & fetchedAt remain unstamped.
    expect(store.activeItems.map(item => item.text)).toEqual(['Page 1 message A', 'Page 1 message B']);
    const partialCache = peekRemoteSession(target);
    expect(partialCache).toBeDefined();
    expect(partialCache?.cursorMeta.cursor).toBe(0);
    expect(partialCache?.fetchedAt).toBe(0);
    expect(page2Requests).toBe(1);

    // Advance past first retry backoff (900ms) -> retry succeeds and loads page 2 without duplicating page 1.
    await vi.advanceTimersByTimeAsync(950);
    store = renderStore(target);

    expect(page2Requests).toBe(2);
    expect(store.activeItems.map(item => item.text)).toEqual([
      'Page 1 message A',
      'Page 1 message B',
      'Page 2 message C',
      'Page 2 message D',
    ]);
    const finalCache = peekRemoteSession(target);
    expect(finalCache?.cursorMeta.cursor).toBe(400);
    expect(finalCache?.fetchedAt).toBeGreaterThan(0);
    expect(store.historyFailed).toBe(false);
  });

  it('allows preloader.warm() to refetch after partial page-1 display instead of skipping for 15 seconds', async () => {
    const page1Events = [makeMessageEvent(100, 'msg-1', 'Page 1 warm check', 'turn-1')];
    const page2Events = [makeMessageEvent(300, 'msg-2', 'Page 2 warm recovered', 'turn-2')];
    let page2FailuresRemaining = 1;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(400));
      }
      if (url.pathname.includes('/events')) {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (after === 0) return Response.json({ cursor: 400, has_more: true, events: page1Events });
        if (page2FailuresRemaining > 0) {
          page2FailuresRemaining -= 1;
          return new Response('Bad Gateway', { status: 502 });
        }
        return Response.json({ cursor: 400, has_more: false, events: page2Events });
      }
      return Response.json(makeSessionsSnapshot());
    });
    vi.stubGlobal('fetch', fetchMock);

    const target = { runnerId: RUNNER_ID, hubSessionId: HUB_ID };
    renderStore(target);
    await vi.advanceTimersByTimeAsync(10);

    const partialCache = peekRemoteSession(target);
    expect(partialCache?.cursorMeta.cursor).toBe(0);
    expect(partialCache?.fetchedAt).toBe(0);

    const warmLoader = createRemotePreloader(() => ({
      runners: [runner],
      sessions: [session],
      alreadyPreviewed: new Set<string>(),
    }));
    const fetchCountBeforeWarm = fetchMock.mock.calls.length;
    warmLoader.warm(target);
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(fetchCountBeforeWarm);
    expect(peekRemoteSession(target)?.cursorMeta.cursor).toBe(300);
    expect(peekRemoteSession(target)?.fetchedAt).toBeGreaterThan(0);
    warmLoader.clear();
  });

  it('transitions to historyFailed after 5 exhausted retries while keeping page-1 turns visible, then recovers on manual reload', async () => {
    const page1Events = [makeMessageEvent(100, 'msg-1', 'Page 1 preserved', 'turn-1')];
    const page2Events = [makeMessageEvent(400, 'msg-2', 'Page 2 manually recovered', 'turn-2')];
    let page2ShouldFail = true;
    let page2Requests = 0;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(400));
      }
      if (url.pathname.includes('/events')) {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (after === 0) {
          return Response.json({ cursor: 400, has_more: true, events: page1Events });
        }
        page2Requests += 1;
        if (page2ShouldFail) return new Response('Bad Gateway', { status: 502 });
        return Response.json({ cursor: 400, has_more: false, events: page2Events });
      }
      return Response.json(makeSessionsSnapshot());
    });
    vi.stubGlobal('fetch', fetchMock);

    const target = { runnerId: RUNNER_ID, hubSessionId: HUB_ID };
    let store = renderStore(target);
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore(target);

    expect(page2Requests).toBe(1);
    expect(store.activeItems.map(item => item.text)).toEqual(['Page 1 preserved']);
    expect(store.historyFailed).toBe(false);

    // Advance through all 5 bounded retries: 900ms + 4 * 1500ms = 6900ms.
    await vi.advanceTimersByTimeAsync(7_500);
    store = renderStore(target);

    expect(page2Requests).toBe(6); // initial + 5 retries
    expect(store.historyFailed).toBe(true);
    expect(store.loadingHistory).toBe(false);
    expect(store.activeItems.map(item => item.text)).toEqual(['Page 1 preserved']);
    expect(peekRemoteSession(target)?.cursorMeta.cursor).toBe(0);
    expect(peekRemoteSession(target)?.fetchedAt).toBe(0);

    // Backend recovers -> user triggers manual reload (forceFull = true).
    page2ShouldFail = false;
    const reloadPromise = store.refreshActiveHistory(true);
    await vi.advanceTimersByTimeAsync(600);
    await reloadPromise;
    store = renderStore(target);

    expect(page2Requests).toBe(7);
    expect(store.historyFailed).toBe(false);
    expect(store.loadingHistory).toBe(false);
    expect(store.activeItems.map(item => item.text)).toEqual([
      'Page 1 preserved',
      'Page 2 manually recovered',
    ]);
    expect(peekRemoteSession(target)?.cursorMeta.cursor).toBe(400);
    expect(peekRemoteSession(target)?.fetchedAt).toBeGreaterThan(0);
  });

  it('does not schedule retries or mutate historyState when aborted by switching sessions mid-load', async () => {
    const page1Events = [makeMessageEvent(100, 'msg-1', 'Old session page 1', 'turn-1')];
    let rejectPage2!: (reason?: unknown) => void;
    let page2Started = false;
    let oldHubEventCalls = 0;

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://osmat.test');
      const hub = url.searchParams.get('hub');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(400));
      }
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith('/hub-other')) {
        return Response.json({
          ...makeDetailResponse(10),
          binding: { ...makeDetailResponse(10).binding, hub_session_id: 'hub-other', provider_session_id: 'native-other' },
        });
      }
      if (url.pathname.includes('/events')) {
        if (hub === HUB_ID) {
          oldHubEventCalls += 1;
          const after = Number(url.searchParams.get('after') ?? '0');
          if (after === 0) return Response.json({ cursor: 400, has_more: true, events: page1Events });
          page2Started = true;
          return await new Promise<Response>((_resolve, reject) => {
            rejectPage2 = reject;
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        return Response.json({
          cursor: 10,
          has_more: false,
          events: [{
            cursor: 10,
            runner_id: RUNNER_ID,
            payload: {
              type: 'event',
              event: {
                kind: 'item/completed',
                hub_session_id: 'hub-other',
                raw: { params: { turnId: 't-other', item: { type: 'agentMessage', id: 'm-other', text: 'Other session', phase: 'final_answer' } } },
              },
            },
          }],
        });
      }
      return Response.json(makeSessionsSnapshot());
    });
    vi.stubGlobal('fetch', fetchMock);

    const targetA = { runnerId: RUNNER_ID, hubSessionId: HUB_ID };
    let store = renderStore(targetA);
    await vi.advanceTimersByTimeAsync(10);
    expect(page2Started).toBe(true);

    // Switch to another session while targetA's page 2 is still in flight.
    store.selectRemoteSession(RUNNER_ID, 'hub-other');
    store = renderStore(targetA);
    rejectPage2?.(new DOMException('Aborted', 'AbortError'));
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore(targetA);

    const callsAfterSwitch = oldHubEventCalls;
    await vi.advanceTimersByTimeAsync(5_000);
    store = renderStore(targetA);

    expect(oldHubEventCalls).toBe(callsAfterSwitch);
    expect(store.historyFailed).toBe(false);
    expect(store.activeItems.map(item => item.text)).toEqual(['Other session']);
  });

  it('cancels an armed old retry timer immediately when switching sessions', async () => {
    const page1Events = [makeMessageEvent(100, 'msg-1', 'Session A page 1', 'turn-1')];
    let oldHubPage2Calls = 0;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      const hub = url.searchParams.get('hub');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(400));
      }
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith('/hub-other')) {
        return Response.json({
          ...makeDetailResponse(10),
          binding: { ...makeDetailResponse(10).binding, hub_session_id: 'hub-other', provider_session_id: 'native-other' },
        });
      }
      if (url.pathname.includes('/events')) {
        if (hub === HUB_ID) {
          const after = Number(url.searchParams.get('after') ?? '0');
          if (after === 0) return Response.json({ cursor: 400, has_more: true, events: page1Events });
          oldHubPage2Calls += 1;
          return new Response('Bad Gateway', { status: 502 });
        }
        return Response.json({
          cursor: 10,
          has_more: false,
          events: [{
            cursor: 10,
            runner_id: RUNNER_ID,
            payload: {
              type: 'event',
              event: {
                kind: 'item/completed',
                hub_session_id: 'hub-other',
                raw: { params: { turnId: 't-other', item: { type: 'agentMessage', id: 'm-other', text: 'Session B ready', phase: 'final_answer' } } },
              },
            },
          }],
        });
      }
      return Response.json(makeSessionsSnapshot());
    });
    vi.stubGlobal('fetch', fetchMock);

    const targetA = { runnerId: RUNNER_ID, hubSessionId: HUB_ID };
    let store = renderStore(targetA);
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore(targetA);
    expect(oldHubPage2Calls).toBe(1);

    // Retry timer (900ms) for targetA is now armed while no request is in flight.
    const retryTimerIdx = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 900);
    expect(retryTimerIdx).toBeGreaterThanOrEqual(0);
    const retryTimerId = setTimeoutSpy.mock.results[retryTimerIdx]?.value;
    expect(retryTimerId).toBeDefined();

    store.selectRemoteSession(RUNNER_ID, 'hub-other');
    store = renderStore(targetA);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(retryTimerId);

    // Let Session B load and any immediate background preload settle, then verify no retry fires over 2.5s.
    await vi.advanceTimersByTimeAsync(10);
    const callsAfterSwitch = oldHubPage2Calls;
    await vi.advanceTimersByTimeAsync(2_500);
    store = renderStore(targetA);

    expect(oldHubPage2Calls).toBe(callsAfterSwitch);
    expect(store.historyFailed).toBe(false);
    expect(store.activeItems.map(item => item.text)).toEqual(['Session B ready']);
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });

  it('preserves failure exits for initial snapshot HTTP failure and empty snapshot timeout without staying stuck loading', async () => {
    // 1) Initial snapshot HTTP 502 (no partial page) -> immediate historyFailed, never stuck loading.
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(400));
      }
      if (url.pathname.includes('/events')) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return Response.json(makeSessionsSnapshot());
    }));

    const target = { runnerId: RUNNER_ID, hubSessionId: HUB_ID };
    let store = renderStore(target);
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore(target);

    expect(store.loadingHistory).toBe(false);
    expect(store.historyFailed).toBe(true);

    // 2) Bound session returning empty events exhausts 5 retries -> exits loading with timeout error.
    hookState.unmount();
    resetHooks();
    clearCachedRemoteSessionEvents();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeDetailResponse(0));
      }
      if (url.pathname.includes('/events')) {
        return Response.json({ cursor: 0, has_more: false, events: [] });
      }
      return Response.json(makeSessionsSnapshot());
    }));

    store = renderStore(target);
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore(target);
    expect(store.loadingHistory).toBe(true);
    expect(store.historyFailed).toBe(false);

    await vi.advanceTimersByTimeAsync(7_500);
    store = renderStore(target);
    expect(store.loadingHistory).toBe(false);
    expect(store.historyFailed).toBe(true);
    expect(store.historyError).toBe('等待工作站同步会话超时，请重试');
  });
});
