/**
 * Regression tests for deferring partial multi-page history retries until HTTP 429
 * `Retry-After` cooldown expires instead of dropping them (`agentHubHistory.ts` & `useAgentHubStore.ts`).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Cleanup = (() => void) | void;
interface EffectSlot { deps?: unknown[]; cleanup?: Cleanup; }

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const reactHarness = vi.hoisted(() => {
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  let effects: EffectSlot[] = [];
  let pendingEffects: Array<{ idx: number; fn: () => Cleanup; deps?: unknown[] }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let renderScheduled = false;
  let latestResult: unknown = null;

  const flushEffects = () => {
    const batch = pendingEffects;
    pendingEffects = [];
    for (const item of batch) {
      const slot = effects[item.idx];
      if (slot?.cleanup) slot.cleanup();
      effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
    }
  };
  const render = () => {
    renderScheduled = false;
    if (!renderFn) return latestResult;
    stateIdx = 0; refIdx = 0; memoIdx = 0; effectIdx = 0;
    latestResult = renderFn();
    flushEffects();
    return latestResult;
  };
  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => { if (renderScheduled) render(); });
  };
  return {
    reset() {
      for (const slot of effects) if (slot?.cleanup) slot.cleanup();
      states = []; refs = []; memos = []; effects = []; pendingEffects = [];
      renderFn = null; renderScheduled = false; latestResult = null;
    },
    mount<T>(fn: () => T) {
      this.reset();
      renderFn = fn;
      render();
      return { get: () => latestResult as T, rerender: () => render() as T, unmount: () => this.reset() };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        states[idx] = resolved;
        scheduleRender();
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const idx = memoIdx++;
      const slot = memos[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      }
      return slot.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return this.useMemo(() => fn, deps);
    },
    useEffect(fn: () => Cleanup, deps?: unknown[]) {
      const idx = effectIdx++;
      const slot = effects[idx];
      if (!slot || depsChanged(slot.deps, deps)) pendingEffects.push({ idx, fn, deps });
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return { ...actual, createRemotePreloader: () => preloaderSpy };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: vi.fn(() => () => {}),
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { applyHistoryRetryDecision, resolveFailedHistoryRetry } from '../src/state/agentHubHistory';
import { clearCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'desk-429';
const HUB_A = 'hub-session-a';
const HUB_B = 'hub-session-b';
const WORKSPACE = 'ws-429-test';

function setupBrowserGlobals() {
  const ls = new Map<string, string>();
  const storage = {
    getItem: (key: string) => ls.get(key) ?? null,
    setItem: (key: string, value: string) => { ls.set(key, String(value)); },
    removeItem: (key: string) => { ls.delete(key); },
    clear: () => { ls.clear(); },
  };
  const win = {
    location: {
      origin: 'https://osmat.test',
      href: 'https://osmat.test/',
      protocol: 'https:',
      hostname: 'osmat.test',
      port: '',
      pathname: '/',
      search: '',
      hash: '',
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    localStorage: storage,
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', { visibilityState: 'visible', hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
}

function makeDetail(hubId: string) {
  return {
    provider: 'codex',
    cursor: 20,
    replay_epoch: 'epoch-429',
    commands: [],
    resume: { transcript: 0, approvals: null },
    binding: {
      hub_session_id: hubId,
      provider_session_id: `native-${hubId}`,
      execution_state: 'idle',
      control_connected: true,
      workspace_path: WORKSPACE,
      host_generation: 'gen-1',
    },
  };
}

function makeMessageEvent(hubId: string, cursor: number, turnId: string, itemId: string, text: string) {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: hubId,
        raw: {
          params: {
            turnId,
            item: { type: 'agentMessage', id: itemId, text, phase: 'final_answer' },
          },
        },
      },
    },
  };
}

function makeSnapshotResponse() {
  return Response.json({
    cursor: 20,
    runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1', workspaces: [WORKSPACE], candidates: [] }],
    sessions: [HUB_A, HUB_B].map((hubId) => ({
      runner_id: RUNNER_ID,
      hub_session_id: hubId,
      provider: 'codex',
      online: true,
      binding: {
        provider_session_id: `native-${hubId}`,
        execution_state: 'idle',
        control_connected: true,
        workspace_path: WORKSPACE,
        host_generation: 'gen-1',
      },
    })),
  });
}

describe('applyHistoryRetryDecision cooldown floor', () => {
  it('applies Math.max(decision.retry.delayMs, minDelayMs) and cancels on reset', () => {
    const scheduled: Array<{ key: string; delayMs: number }> = [];
    const cancelled: string[] = [];
    const timers = {
      schedule: (key: string, _fn: () => void, ms: number) => { scheduled.push({ key, delayMs: ms }); },
      cancel: (key: string) => { cancelled.push(key); },
    };
    const retryRef = { current: { key: '', count: 0 } };
    const key = `${RUNNER_ID}::${HUB_A}`;
    const decision = resolveFailedHistoryRetry(retryRef.current, key, true);

    applyHistoryRetryDecision(decision, retryRef, timers, key, () => {}, 5_000);
    expect(scheduled.at(-1)).toEqual({ key: `pending-hist:${key}`, delayMs: 5_000 });
    expect(retryRef.current).toEqual({ key, count: 1 });

    applyHistoryRetryDecision(decision, retryRef, timers, key, () => {}, 250);
    expect(scheduled.at(-1)).toEqual({ key: `pending-hist:${key}`, delayMs: 900 });

    applyHistoryRetryDecision(decision, retryRef, timers, key, () => {}, Number.NaN);
    expect(scheduled.at(-1)).toEqual({ key: `pending-hist:${key}`, delayMs: 900 });

    applyHistoryRetryDecision({ reset: true }, retryRef, timers, key, () => {}, 5_000);
    expect(cancelled).toEqual([`pending-hist:${key}`]);
    expect(retryRef.current).toEqual({ key: '', count: 0 });
  });
});

describe('useAgentHubStore multi-page history 429 cooldown deferral', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T00:00:00.000Z'));
    setupBrowserGlobals();
    clearCachedRemoteSessionEvents();
  });

  afterEach(() => {
    reactHarness.reset();
    clearCachedRemoteSessionEvents();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('defers background retry until Retry-After expires after page 1 onPage commit + page 2 HTTP 429 and converges cleanly', async () => {
    const eventCalls: Array<{ hub: string; after: number; atMs: number }> = [];
    let page2Attempts = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes(`/sessions/${RUNNER_ID}/`)) {
        const hubId = url.pathname.split('/').pop()!;
        return Response.json(makeDetail(hubId));
      }
      if (url.pathname.includes('/events')) {
        const hub = url.searchParams.get('hub') ?? '';
        const after = Number(url.searchParams.get('after') ?? '0');
        eventCalls.push({ hub, after, atMs: Date.now() });
        if (after === 0) {
          return Response.json({
            cursor: 10,
            has_more: true,
            events: [makeMessageEvent(hub, 10, 't-1', 'msg-1', 'Page 1 message')],
          });
        }
        page2Attempts += 1;
        if (page2Attempts === 1) {
          return new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'Retry-After': '5', 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          cursor: 20,
          has_more: false,
          events: [makeMessageEvent(hub, 20, 't-2', 'msg-2', 'Page 2 tail message')],
        });
      }
      return makeSnapshotResponse();
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: RUNNER_ID, hubSessionId: HUB_A },
      onToast: vi.fn(),
    }));

    await vi.advanceTimersByTimeAsync(20);
    mounted.rerender();

    // Page 1 was committed via onPage, page 2 hit 429 with Retry-After: 5s.
    expect(eventCalls.map((c) => c.after)).toEqual([0, 10]);
    expect(mounted.get().loadingHistory).toBe(false);
    expect(mounted.get().historyFailed).toBe(false);
    expect(mounted.get().activeItems.map((it) => it.text)).toEqual(['Page 1 message']);

    // Before 5s cooldown expires: zero additional /events requests.
    await vi.advanceTimersByTimeAsync(4_900);
    expect(eventCalls).toHaveLength(2);

    // After 5s cooldown expires: exactly one background retry fetches page 1 + page 2 and converges.
    await vi.advanceTimersByTimeAsync(200);
    mounted.rerender();

    expect(eventCalls.map((c) => c.after)).toEqual([0, 10, 0, 10]);
    expect(mounted.get().historyFailed).toBe(false);
    expect(mounted.get().activeItems.map((it) => it.text)).toEqual([
      'Page 1 message',
      'Page 2 tail message',
    ]);
  });

  it('re-defers when a second HTTP 429 extends cooldown while pending-hist timer is waiting', async () => {
    const eventCalls: Array<{ after: number; atMs: number }> = [];
    let page2Attempts = 0;
    let snapshot429Pending = false;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes(`/sessions/${RUNNER_ID}/`)) {
        return Response.json(makeDetail(HUB_A));
      }
      if (url.pathname.includes('/events')) {
        const after = Number(url.searchParams.get('after') ?? '0');
        eventCalls.push({ after, atMs: Date.now() });
        if (after === 0) {
          return Response.json({
            cursor: 10,
            has_more: true,
            events: [makeMessageEvent(HUB_A, 10, 't-1', 'msg-1', 'Page 1')],
          });
        }
        page2Attempts += 1;
        if (page2Attempts === 1) {
          return new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'Retry-After': '4', 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          cursor: 20,
          has_more: false,
          events: [makeMessageEvent(HUB_A, 20, 't-2', 'msg-2', 'Page 2 after extension')],
        });
      }
      if (snapshot429Pending) {
        snapshot429Pending = false;
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'Retry-After': '5', 'Content-Type': 'application/json' },
        });
      }
      return makeSnapshotResponse();
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: RUNNER_ID, hubSessionId: HUB_A },
      onToast: vi.fn(),
    }));

    await vi.advanceTimersByTimeAsync(20);
    expect(eventCalls.map((c) => c.after)).toEqual([0, 10]);

    // At t=3s, a snapshot call receives HTTP 429 with Retry-After: 5s (extends cooldown to t=8s).
    await vi.advanceTimersByTimeAsync(3_000);
    snapshot429Pending = true;
    await mounted.get().refreshSnapshot({ silent: true });

    // At t=4.2s (past original 4s cooldown) and t=7.8s (just before extended 8s cooldown): still zero /events retries.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(eventCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(eventCalls).toHaveLength(2);

    // Past extended 8s cooldown: retry fires and converges.
    await vi.advanceTimersByTimeAsync(400);
    mounted.rerender();
    expect(eventCalls.map((c) => c.after)).toEqual([0, 10, 0, 10]);
    expect(mounted.get().activeItems.map((it) => it.text)).toEqual([
      'Page 1',
      'Page 2 after extension',
    ]);
  });

  it('cancels the deferred pending-hist timer on session switch during cooldown with zero stale requests', async () => {
    const eventCalls: Array<{ hub: string; after: number }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes(`/sessions/${RUNNER_ID}/`)) {
        const hubId = url.pathname.split('/').pop()!;
        return Response.json(makeDetail(hubId));
      }
      if (url.pathname.includes('/events')) {
        const hub = url.searchParams.get('hub') ?? '';
        const after = Number(url.searchParams.get('after') ?? '0');
        eventCalls.push({ hub, after });
        if (hub === HUB_A) {
          if (after === 0) {
            return Response.json({
              cursor: 10,
              has_more: true,
              events: [makeMessageEvent(HUB_A, 10, 't-1', 'msg-a1', 'Session A page 1')],
            });
          }
          return new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'Retry-After': '5', 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          cursor: 15,
          has_more: false,
          events: [makeMessageEvent(HUB_B, 15, 't-b1', 'msg-b1', 'Session B complete')],
        });
      }
      return makeSnapshotResponse();
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: RUNNER_ID, hubSessionId: HUB_A },
      onToast: vi.fn(),
    }));

    await vi.advanceTimersByTimeAsync(20);
    expect(eventCalls).toEqual([
      { hub: HUB_A, after: 0 },
      { hub: HUB_A, after: 10 },
    ]);

    // Switch to Session B during Session A's 5s cooldown.
    await vi.advanceTimersByTimeAsync(1_000);
    mounted.get().selectRemoteSession(RUNNER_ID, HUB_B);
    await vi.advanceTimersByTimeAsync(20);
    mounted.rerender();

    expect(mounted.get().activeItems.map((it) => it.text)).toEqual(['Session B complete']);

    // Advance well past Session A's 5s cooldown -> zero stale requests for Session A.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(eventCalls.filter((c) => c.hub === HUB_A)).toHaveLength(2);
  });

  it('bounds deferred retries to planHistoryRetry cap (count <= 5) under persistent 429s', async () => {
    let page2Attempts = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes(`/sessions/${RUNNER_ID}/`)) {
        return Response.json(makeDetail(HUB_A));
      }
      if (url.pathname.includes('/events')) {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (after === 0) {
          return Response.json({
            cursor: 10,
            has_more: true,
            events: [makeMessageEvent(HUB_A, 10, 't-1', 'msg-1', 'Page 1')],
          });
        }
        page2Attempts += 1;
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'Retry-After': '2', 'Content-Type': 'application/json' },
        });
      }
      return makeSnapshotResponse();
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: RUNNER_ID, hubSessionId: HUB_A },
      onToast: vi.fn(),
    }));

    // Initial attempt (1) + 5 bounded retries = 6 total page-2 attempts.
    await vi.advanceTimersByTimeAsync(20);
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(2_100);
    }
    mounted.rerender();

    expect(page2Attempts).toBe(6);
    expect(mounted.get().historyFailed).toBe(true);

    // Further time elapsing must not schedule any extra pending-hist retries.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page2Attempts).toBe(6);
  });
});
