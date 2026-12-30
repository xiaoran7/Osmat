/**
 * Regression suite for Web background poller gating, guarded stream cooldown re-check loop,
 * and post-cleanup endpoint-switch auth unpause ordering (`agenthub-poller-stream-guard-gating.test.ts`).
 * Verifies:
 * 1. `useRemoteSessionTitles` emits 0/5 `/v3/remote/events` probes while auth-paused or in 429 cooldown,
 *    and reports 401/403/429 (with `Retry-After`) without permanently caching empty titles.
 * 2. `useRemotePromptQueue` emits 0 `POST .../queue` list polls while auth-paused or in 429 cooldown
 *    across 55s + `visibilitychange` / `online` / `OSMAT_POWER_RESUMED_EVENT` wakes, propagates `retryAfterMs`
 *    via `requestRemoteV3Json`, and never auto-retries write mutations on 401/403/429.
 * 3. `createGuardedStreamFetch` re-checks `isAuthPaused()` and `getRateLimitRemainingMs()` in a loop after
 *    every wakeup instead of dialing when auth pauses or cooldown extends mid-sleep.
 * 4. Switching `endpointKey` while auth-paused opens 0 SSE streams with the old endpoint's `globalCursorRef`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import { createAuthPauseGuard, createGuardedStreamFetch, HUB_TOKEN_READY_EVENT } from '../src/lib/remoteStreamGuard';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';

const { reactHarness } = await vi.hoisted(async () => {
  const { createReactHookHarness } = await import('./helpers/reactHookHarness');
  return { reactHarness: createReactHookHarness() };
});

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(),
  clear: vi.fn(),
  update: vi.fn(),
  warm: vi.fn(),
  accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

const streamSpy = vi.hoisted(() => ({
  cursors: [] as number[],
  onAuthStatus: null as ((paused: boolean) => void) | null,
  onRateLimited: null as ((retryAfterMs?: number) => void) | null,
  subscribeCount: 0,
  resetAuthBlocks: vi.fn(),
  revive: vi.fn(() => true),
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
  return {
    ...actual,
    createRemotePreloader: () => preloaderSpy,
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      afterCursor: number,
      _onEvent?: unknown,
      _onState?: unknown,
      _onResync?: unknown,
      _onBindings?: unknown,
      _onReady?: unknown,
      _onRawFrames?: unknown,
      _getSnapshotCursor?: unknown,
      onAuthStatus?: (paused: boolean) => void,
      onRateLimited?: (retryAfterMs?: number) => void,
    ) => {
      streamSpy.subscribeCount += 1;
      streamSpy.cursors.push(afterCursor);
      streamSpy.onAuthStatus = onAuthStatus ?? null;
      streamSpy.onRateLimited = onRateLimited ?? null;
      return () => {
        if (streamSpy.onAuthStatus === onAuthStatus) streamSpy.onAuthStatus = null;
        if (streamSpy.onRateLimited === onRateLimited) streamSpy.onRateLimited = null;
      };
    },
    reviveRemoteStreams: streamSpy.revive,
    resetRemoteStreamAuthBlocks: streamSpy.resetAuthBlocks,
  };
});

import {
  requestRemoteV3Json,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { createAgentHubPollerGate } from '../src/state/agentHubPollerGate';
import { startAgentHubStreamSync } from '../src/state/agentHubStreamSync';
import { createTimerBag } from '../src/state/ephemeralStores';
import { titleKey, useRemoteSessionTitles } from '../src/state/remoteSessionTitles';
import { useAgentHubStore } from '../src/state/useAgentHubStore';
import {
  executeRemoteQueueRequest,
  useRemotePromptQueue,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';
import { setupBrowserGlobals } from './helpers/agentHubAuthBrowser';

function createInteractiveDocument() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    hidden: false,
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };
}

function makeFiveCandidates(): { runners: RemoteRunnerInfo[]; sessions: RemoteSessionInfo[] } {
  const candidates = Array.from({ length: 5 }, (_, idx) => ({
    provider: 'codex',
    providerSessionId: `native-${idx + 1}`,
    workspacePath: '/repo',
  }));
  const runners: RemoteRunnerInfo[] = [{
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    codexTurnSteer: true,
    candidates,
    hasFullDiscovery: true,
  }];
  const sessions: RemoteSessionInfo[] = candidates.map((c, idx) => ({
    hubSessionId: `hub-${idx + 1}`,
    runnerId: 'runner-1',
    title: `repo · 00000${idx + 1}`,
    hasExplicitTitle: false,
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: 'gen-1',
    online: true,
    providerSessionId: c.providerSessionId,
  }));
  return { runners, sessions };
}

describe('Web poller & stream guard gating regressions', () => {
  afterEach(() => {
    reactHarness.reset();
    preloaderSpy.resync.mockReset();
    preloaderSpy.clear.mockReset();
    preloaderSpy.update.mockReset();
    streamSpy.cursors = [];
    streamSpy.onAuthStatus = null;
    streamSpy.onRateLimited = null;
    streamSpy.subscribeCount = 0;
    streamSpy.resetAuthBlocks.mockClear();
    streamSpy.revive.mockClear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1. useRemoteSessionTitles emits 0/5 probes while auth-paused or in 429 cooldown and retries uncached candidates after recovery', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    const { runners, sessions } = makeFiveCandidates();
    const authGuard = createAuthPauseGuard();
    const rateLimit = createRateLimitCooldownTracker();
    const onAuthError = vi.fn(() => authGuard.setPaused(true));
    const onRateLimited = vi.fn((ms?: number) => {
      if (typeof ms === 'number' && ms > 0) rateLimit.record('ep-1', ms);
      else rateLimit.recordFallback('ep-1');
    });
    const gate = createAgentHubPollerGate({
      endpointKey: 'ep-1',
      authGuard,
      rateLimit,
      onAuthError,
      onRateLimited,
    });

    let mode: '401' | '403' | '429' | '200' = '200';
    let eventsFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events')) {
        eventsFetches += 1;
        if (mode === '401') return Response.json({ error: 'unauthorized' }, { status: 401 });
        if (mode === '403') return Response.json({ error: 'forbidden' }, { status: 403 });
        if (mode === '429') {
          return new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
          });
        }
        return Response.json({
          events: [{
            cursor: 1,
            payload: {
              event: {
                kind: 'history/snapshot',
                raw: { params: { items: [{ role: 'user', text: 'Recovered title prompt' }] } },
              },
            },
          }],
        }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    // (a) Pre-paused auth: 0/5 probes over 10s
    const peekNone = () => undefined;
    authGuard.setPaused(true);
    const mounted = reactHarness.mount(() => useRemoteSessionTitles(
      'ep-1', sessions, runners, !authGuard.isPaused(), peekNone, null, gate,
    ));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(eventsFetches).toBe(0);

    // (b) Pre-cooled 429: 0/5 probes over 10s
    authGuard.setPaused(false);
    rateLimit.record('ep-1', 30_000);
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(eventsFetches).toBe(0);

    // (c) Cooldown expires, first probe hits 401 -> notifies onAuthError, does NOT cache empty title
    rateLimit.clear('ep-1');
    mode = '401';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(eventsFetches).toBe(1);
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(authGuard.isPaused()).toBe(true);
    expect(mounted.get().has(titleKey('runner-1', 'native-1'))).toBe(false);

    // Further timers while paused emit 0 extra requests
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(eventsFetches).toBe(1);

    // (d) Unpause, probe hits 403 -> notifies onAuthError again without caching empty title
    authGuard.setPaused(false);
    mode = '403';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(eventsFetches).toBe(2);
    expect(onAuthError).toHaveBeenCalledTimes(2);
    expect(mounted.get().has(titleKey('runner-1', 'native-1'))).toBe(false);
    // Mirror useSyncExternalStore commit when authPaused flips true
    mounted.rerender();

    // (e) Unpause, probe hits 429 with Retry-After: 30 -> notifies onRateLimited(30_000), does NOT cache empty title
    authGuard.setPaused(false);
    mode = '429';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(eventsFetches).toBe(3);
    expect(onRateLimited).toHaveBeenCalledWith(30_000);
    expect(rateLimit.isCoolingDown('ep-1')).toBe(true);
    expect(mounted.get().has(titleKey('runner-1', 'native-1'))).toBe(false);

    // While cooling down, 0 additional probes fire
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(eventsFetches).toBe(3);

    // (f) After 30s cooldown expires and backend recovers -> candidate retries cleanly and populates title
    mode = '200';
    await vi.advanceTimersByTimeAsync(2_000);
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(900);
    expect(eventsFetches).toBe(4);
    expect(mounted.get().get(titleKey('runner-1', 'native-1'))).toBe('Recovered title prompt');
  });

  it('2a. requestRemoteV3Json propagates retryAfterMs and useRemotePromptQueue emits 0 list polls while auth-paused or cooling down', async () => {
    vi.useFakeTimers();
    const mockWin = setupBrowserGlobals();
    const mockDoc = createInteractiveDocument();
    vi.stubGlobal('document', mockDoc);

    let queueListCount = 0;
    let queueStatus = 429;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/queue')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
        if (body.action === 'list') queueListCount += 1;
        if (queueStatus === 429) {
          return new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '45' },
          });
        }
        return Response.json({ revision: 'r1', items: [] }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    // Verify requestRemoteV3Json attaches retryAfterMs on 429 error
    await expect(
      requestRemoteV3Json('/sessions/runner-1/hub-1/queue', { action: 'list' }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });
    queueListCount = 0;

    const authGuard = createAuthPauseGuard();
    const rateLimit = createRateLimitCooldownTracker();
    const onAuthError = vi.fn(() => authGuard.setPaused(true));
    const onRateLimited = vi.fn((ms?: number) => {
      if (typeof ms === 'number' && ms > 0) rateLimit.record('ep-q', ms);
      else rateLimit.recordFallback('ep-q');
    });
    const gate = createAgentHubPollerGate({
      endpointKey: 'ep-q',
      authGuard,
      rateLimit,
      onAuthError,
      onRateLimited,
    });
    const activeSession = makeFiveCandidates().sessions[0]!;

    // SSE-triggered 401 pauses auth -> 0 queue list POSTs across 55s + visibilitychange + online + power-resumed
    const noopToast = () => {};
    const emptyPrompts: never[] = [];
    authGuard.setPaused(true);
    const mounted = reactHarness.mount(() => useRemotePromptQueue(
      'ep-q',
      !authGuard.isPaused(),
      activeSession,
      emptyPrompts,
      noopToast,
      false,
      gate,
    ));
    await vi.advanceTimersByTimeAsync(55_000);
    mockDoc.dispatchEvent(new Event('visibilitychange'));
    mockWin.dispatchEvent(new Event('online'));
    mockWin.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queueListCount).toBe(0);

    // Auth resumes, first list poll hits 429 -> feeds onRateLimited(45_000), then 0 polls across 44s + wake events
    authGuard.setPaused(false);
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(0);
    expect(queueListCount).toBe(1);
    expect(onRateLimited).toHaveBeenCalledWith(45_000);

    await vi.advanceTimersByTimeAsync(40_000);
    mockDoc.dispatchEvent(new Event('visibilitychange'));
    mockWin.dispatchEvent(new Event('online'));
    mockWin.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(queueListCount).toBe(1);

    // After 45s cooldown expires and gateway recovers, polling resumes cleanly
    queueStatus = 200;
    await vi.advanceTimersByTimeAsync(18_500);
    expect(queueListCount).toBe(2);
  });

  it('2b. executeRemoteQueueRequest notifies guards on 401/403/429 and never auto-retries write mutations', async () => {
    const onAuthError = vi.fn();
    const onRateLimited = vi.fn();
    const toasts: string[] = [];

    for (const status of [401, 403, 429] as const) {
      const scope: RemoteQueueScope = { key: `k-${status}`, revision: 'rev-1', loading: false, writing: false };
      const calls: Array<{ path: string; body: unknown }> = [];
      const requestJson = vi.fn(async (path: string, body?: unknown) => {
        calls.push({ path, body });
        const err = Object.assign(
          new Error(status === 429 ? 'HTTP_429' : 'authentication_required'),
          { status, ...(status === 429 ? { retryAfterMs: 25_000 } : {}) },
        );
        throw err;
      }) as unknown as typeof requestRemoteV3Json;

      const ok = await executeRemoteQueueRequest(
        '/sessions/r1/h1/queue',
        scope,
        { action: 'enqueue', id: `cmd-${status}`, command: { action: 'send_prompt', text: 'hi' } },
        {
          isCurrentScope: () => true,
          onSnapshot: () => {},
          onAuthError,
          onRateLimited,
          toast: (msg) => toasts.push(msg),
          requestJson,
        },
      );

      expect(ok).toBe(false);
      // Strictly 1 POST .../queue write attempt: 0 retries and 0 follow-up list calls
      expect(calls).toHaveLength(1);
    }

    expect(onAuthError).toHaveBeenCalledTimes(2);
    expect(onRateLimited).toHaveBeenCalledTimes(1);
    expect(onRateLimited).toHaveBeenCalledWith(25_000);
    expect(toasts).toHaveLength(3);
  });

  it('3. createGuardedStreamFetch re-checks authPaused and extended external 429 cooldown in a loop after every wakeup', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const mockWin = setupBrowserGlobals();

    let authPaused = false;
    let externalRemainingMs = 0;
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
    const guarded = createGuardedStreamFetch(baseFetch, {
      isAuthPaused: () => authPaused,
      getRateLimitRemainingMs: () => externalRemainingMs,
    });

    // (a) Enter 5s external 429 cooldown; mid-sleep, authPaused flips true -> must NOT dial when 5s expires
    externalRemainingMs = 5_000;
    const ctrl1 = new AbortController();
    const attempt1 = guarded('/v3/remote/stream', { signal: ctrl1.signal });
    await vi.advanceTimersByTimeAsync(2_000);
    authPaused = true;
    externalRemainingMs = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // Aborting while paused rejects immediately with AbortError
    ctrl1.abort();
    await expect(attempt1).rejects.toMatchObject({ name: 'AbortError' });
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // (b) Enter 5s external 429 cooldown; mid-sleep, cooldown is extended by another 8s -> keeps sleeping
    authPaused = false;
    const nowStart = Date.now();
    let externalDeadline = nowStart + 5_000;
    const guarded2 = createGuardedStreamFetch(baseFetch, {
      isAuthPaused: () => authPaused,
      getRateLimitRemainingMs: () => Math.max(0, externalDeadline - Date.now()),
    });
    const attempt2 = guarded2('/v3/remote/stream');
    await vi.advanceTimersByTimeAsync(3_000);
    externalDeadline = Date.now() + 8_000; // extended to t = 11_000ms
    await vi.advanceTimersByTimeAsync(7_999);
    expect(baseFetch).toHaveBeenCalledTimes(0);

    // At t = 11_000ms, cooldown fully expired -> dials exactly once
    await vi.advanceTimersByTimeAsync(1);
    const res = await attempt2;
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // (c) token-ready wakes cooldown sleep and aborts cleanly so caller rebuilds headers
    externalDeadline = Date.now() + 30_000;
    const attempt3 = guarded2('/v3/remote/stream');
    await vi.advanceTimersByTimeAsync(500);
    mockWin.dispatchEvent(new Event(HUB_TOKEN_READY_EVENT));
    await expect(attempt3).rejects.toMatchObject({ name: 'AbortError' });
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('4. endpoint switch while auth-paused opens 0 SSE streams with stale globalCursorRef', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    // (a) Direct activeEndpointKeyRef fence test on startAgentHubStreamSync
    const authGuard = createAuthPauseGuard();
    authGuard.setPaused(true);
    const rateLimit = createRateLimitCooldownTracker();
    const activeEndpointKeyRef = { current: '0' };
    const globalCursorRef = { current: 42 };
    const timersRef = { current: createTimerBag() };

    const stopSync = startAgentHubStreamSync({
      endpointKey: '0',
      activeEndpointKeyRef,
      globalCursorRef,
      snapshotCursorRef: { current: 0 },
      cursorRegressionRef: { current: { armed: false, regressedWatermark: null } },
      activeTargetRef: { current: null },
      activeEventsRef: { current: [] },
      activeEventsOwnerKeyRef: { current: null },
      streamStateRef: { current: 'disconnected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef: { current: authGuard },
      rateLimitRef: { current: rateLimit },
      timersRef,
      preloader: preloaderSpy as unknown as Parameters<typeof startAgentHubStreamSync>[0]['preloader'],
      applyBindings: () => {},
      commitActiveEvents: () => {},
      hydrateRunnerHello: () => {},
      refreshSnapshot: async () => {},
      refreshActiveHistory: async () => {},
      setStreamState: () => {},
      setOptimisticPrompts: () => {},
      setGlobalApprovals: () => {},
      setGlobalQuestions: () => {},
    });

    expect(streamSpy.cursors).toEqual([]);

    // Endpoint changes to '1' BEFORE old stream sync cleanup runs, and auth unpauses -> stale instance must NOT dial
    activeEndpointKeyRef.current = '1';
    authGuard.setPaused(false);
    expect(streamSpy.cursors).toEqual([]);
    stopSync();

    // (b) End-to-end useAgentHubStore endpoint switch while auth-paused with cursor 42
    let hubUrl = 'https://hub-a.example.test';
    let sessionMode: '401' | '200' = '200';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        if (sessionMode === '401') {
          return Response.json({ error: 'unauthorized' }, { status: 401 });
        }
        return Response.json({ ok: true, cursor: 42, runners: [], sessions: [] }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: hubUrl,
      hasAgentHubAuth: true,
      onToast: () => {},
    }));
    await vi.advanceTimersByTimeAsync(0);

    // Advance cursor to 42 via snapshot, then pause auth via 401
    sessionMode = '401';
    await mounted.get().refreshSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    streamSpy.cursors = [];

    // Switch endpoint while auth-paused: new SSE stream MUST open only with cursor 0 (0 stale cursor 42 opens)
    hubUrl = 'https://hub-b.example.test';
    sessionMode = '200';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(0);

    expect(streamSpy.cursors).not.toContain(42);
    expect(streamSpy.cursors).toEqual([0]);
  });
});
