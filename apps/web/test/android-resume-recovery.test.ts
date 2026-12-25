import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { listNativeApprovals, type NativeApprovalMap } from '../src/state/nativeApprovalStore';
import {
  getAndroidLoopbackToken,
  resetAndroidLoopbackTokenCacheForTest,
  withAndroidLoopbackAuth,
} from '../src/state/productAndroidBridge';
import {
  DEFAULT_PRODUCT_SETTINGS,
  fetchProductBootstrap,
  fetchProductJson,
} from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import {
  attachActiveProductRunStream,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import type { ReplayGapInfo } from '../src/state/productSseRecovery';

const encoder = new TextEncoder();

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const chunk of chunks) ctrl.enqueue(encoder.encode(chunk));
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function installAndroidWindow(getLoopbackToken: () => string) {
  const dispatched: string[] = [];
  const storage = createMockStorage();
  const win = {
    location: {
      origin: 'http://127.0.0.1:4391',
      hostname: '127.0.0.1',
      protocol: 'http:',
      port: '4391',
      pathname: '/',
      search: '',
      hash: '',
    },
    history: { state: null, replaceState: vi.fn() },
    localStorage: storage,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
    dispatchEvent: vi.fn((ev: Event) => {
      dispatched.push(ev.type);
      return true;
    }),
    OsmatAndroidBridge: { getLoopbackToken },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', win);
  return { win, storage, dispatched };
}

afterEach(() => {
  resetAndroidLoopbackTokenCacheForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Android loopback token forceRefresh & 401 LOOPBACK_TOKEN_REQUIRED retry', () => {
  it('re-reads bridge.getLoopbackToken() on forceRefresh, updates cache, and dispatches osmat:hub-token-ready only on change', () => {
    let currentToken = 'token-v1-before-restart';
    const getToken = vi.fn(() => currentToken);
    const { dispatched } = installAndroidWindow(getToken);

    expect(getAndroidLoopbackToken()).toBe('token-v1-before-restart');
    expect(getAndroidLoopbackToken()).toBe('token-v1-before-restart');
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(dispatched).toEqual([]);

    // Forced refresh with unchanged token does not dispatch event
    expect(getAndroidLoopbackToken(true)).toBe('token-v1-before-restart');
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(dispatched).toEqual([]);

    // Keep-alive service restarts and rotates token
    currentToken = 'token-v2-after-restart';
    expect(getAndroidLoopbackToken()).toBe('token-v1-before-restart');
    expect(getAndroidLoopbackToken(true)).toBe('token-v2-after-restart');
    expect(getToken).toHaveBeenCalledTimes(3);
    expect(dispatched).toEqual(['osmat:hub-token-ready']);

    // Subsequent default reads return the updated cached token without extra JNI calls
    expect(getAndroidLoopbackToken()).toBe('token-v2-after-restart');
    expect(getToken).toHaveBeenCalledTimes(3);

    // withAndroidLoopbackAuth(url, init, true) overwrites stale X-Osmat-Token header
    currentToken = 'token-v3-rotated';
    const refreshedInit = withAndroidLoopbackAuth(
      'http://127.0.0.1:4391/v1/sessions',
      { headers: { 'X-Osmat-Token': 'token-v2-after-restart' } },
      true,
    );
    expect(new Headers(refreshedInit.headers).get('X-Osmat-Token')).toBe('token-v3-rotated');
    expect(dispatched).toEqual(['osmat:hub-token-ready', 'osmat:hub-token-ready']);
  });

  it('retries fetchProductJson once on Android loopback 401 LOOPBACK_TOKEN_REQUIRED when token rotates, and stops when unchanged or still 401', async () => {
    let bridgeToken = 'tok-stale';
    const getToken = vi.fn(() => bridgeToken);
    installAndroidWindow(getToken);

    // Prime cache with stale token
    expect(getAndroidLoopbackToken()).toBe('tok-stale');
    bridgeToken = 'tok-fresh';

    const seenTokens: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      seenTokens.push(tok);
      if (tok === 'tok-stale') {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return makeJsonResponse({ ok: true, value: 42 }, 200);
    }));

    const okRes = await fetchProductJson('http://127.0.0.1:4391/v1/android/status');
    expect(okRes).toEqual({ ok: true, status: 200, data: { ok: true, value: 42 } });
    expect(seenTokens).toEqual(['tok-stale', 'tok-fresh']);

    // When bridge token does not change, fetchProductJson must NOT retry
    const unchangedCalls: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      unchangedCalls.push(new Headers(init?.headers).get('X-Osmat-Token'));
      return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
    }));
    const failSame = await fetchProductJson('http://127.0.0.1:4391/v1/android/status');
    expect(failSame.ok).toBe(false);
    expect(failSame.status).toBe(401);
    expect(unchangedCalls).toEqual(['tok-fresh']);

    // Even if token changes, retry is strictly bounded to one shot
    bridgeToken = 'tok-still-rejected';
    const boundedCalls: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      boundedCalls.push(new Headers(init?.headers).get('X-Osmat-Token'));
      return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
    }));
    const failBounded = await fetchProductJson('http://127.0.0.1:4391/v1/android/status');
    expect(failBounded.ok).toBe(false);
    expect(failBounded.status).toBe(401);
    expect(boundedCalls).toEqual(['tok-fresh', 'tok-still-rejected']);
  });

  it('refreshes stale loopback token once in attachActiveProductRunStream on HTTP 401 LOOPBACK_TOKEN_REQUIRED', async () => {
    let bridgeToken = 'tok-sse-v1';
    installAndroidWindow(() => bridgeToken);
    expect(getAndroidLoopbackToken()).toBe('tok-sse-v1');
    bridgeToken = 'tok-sse-v2';

    const seenTokens: Array<string | null> = [];
    const events: NormalizedRunStreamEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      seenTokens.push(tok);
      if (tok === 'tok-sse-v1') {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return makeSseResponse([
        'id: 5\nevent: text_delta\ndata: {"runId":"run-1","sessionId":"s1","turn":1,"delta":"resumed"}\n\n',
        'id: 6\nevent: run_done\ndata: {"runId":"run-1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"m1"}\n\n',
      ]);
    }));

    const ok = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-1/events?after=4',
      sessionId: 's1',
      modelId: 'm1',
      signal: new AbortController().signal,
      initialLastSeq: 4,
      onEvent: (ev) => events.push(ev),
    });

    expect(ok).toBe(true);
    expect(seenTokens).toEqual(['tok-sse-v1', 'tok-sse-v2']);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);
  });
});

describe('HTTP 410 replay_gap recovery and reattachActiveSessionRun cursor seeding', () => {
  it('recovers from HTTP 410 replay_gap via onReplayGap resync and oldestRetainedSeq - 1 cursor resume', async () => {
    installAndroidWindow(() => 'tok-gap');
    const requested: Array<{ url: string; lastEventId: string | null }> = [];
    const gaps: ReplayGapInfo[] = [];
    const events: NormalizedRunStreamEvent[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requested.push({ url, lastEventId: new Headers(init?.headers).get('Last-Event-ID') });
      if (requested.length === 1) {
        return makeJsonResponse(
          {
            ok: false,
            error: 'replay_gap',
            resyncRequired: true,
            runId: 'run-long',
            afterSeq: 10,
            oldestRetainedSeq: 277,
            latestSeq: 1300,
          },
          410,
        );
      }
      return makeSseResponse([
        'id: 277\nevent: text_delta\ndata: {"runId":"run-long","sessionId":"s1","turn":1,"delta":"after gap"}\n\n',
        'id: 278\nevent: run_done\ndata: {"runId":"run-long","sessionId":"s1","turnsExecuted":1,"resolvedModel":"m1"}\n\n',
      ]);
    }));

    const ok = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-long/events?after=10',
      sessionId: 's1',
      modelId: 'm1',
      signal: new AbortController().signal,
      initialLastSeq: 10,
      onReplayGap: (gap) => { gaps.push(gap); },
      onEvent: (ev) => events.push(ev),
    });

    expect(ok).toBe(true);
    expect(gaps).toEqual([
      expect.objectContaining({
        runId: 'run-long',
        oldestRetainedSeq: 277,
        latestSeq: 1300,
        finished: false,
        nextAfterSeq: 276,
      }),
    ]);
    expect(requested).toEqual([
      { url: 'http://127.0.0.1:4391/v1/runs/run-long/events?after=10', lastEventId: '10' },
      { url: 'http://127.0.0.1:4391/v1/runs/run-long/events?after=276', lastEventId: '276' },
    ]);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);
  });

  it('falls back to latestSeq when oldestRetainedSeq is omitted and stops cleanly on finished: true or repeated 410s', async () => {
    installAndroidWindow(() => 'tok-gap-2');

    // 1. Falls back to latestSeq when oldestRetainedSeq is absent
    const fallbackUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      fallbackUrls.push(String(input));
      if (fallbackUrls.length === 1) {
        return makeJsonResponse({ ok: false, error: 'replay_gap', latestSeq: 1500 }, 410);
      }
      return makeSseResponse([
        'id: 1501\nevent: run_done\ndata: {"runId":"run-f","sessionId":"s1","turnsExecuted":1,"resolvedModel":"m1"}\n\n',
      ]);
    }));
    expect(
      await attachActiveProductRunStream({
        eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-f/events?after=0',
        sessionId: 's1',
        modelId: 'm1',
        signal: new AbortController().signal,
        onEvent: () => {},
      }),
    ).toBe(true);
    expect(fallbackUrls).toEqual([
      'http://127.0.0.1:4391/v1/runs/run-f/events?after=0',
      'http://127.0.0.1:4391/v1/runs/run-f/events?after=1500',
    ]);

    // 2. Stops cleanly on finished: true after invoking onReplayGap
    let finishedResyncs = 0;
    let finishedFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      finishedFetches += 1;
      return makeJsonResponse(
        { ok: false, error: 'replay_gap', oldestRetainedSeq: 400, latestSeq: 1423, finished: true },
        410,
      );
    }));
    expect(
      await attachActiveProductRunStream({
        eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-fin/events?after=0',
        sessionId: 's1',
        modelId: 'm1',
        signal: new AbortController().signal,
        onReplayGap: () => { finishedResyncs += 1; },
        onEvent: () => {},
      }),
    ).toBe(false);
    expect(finishedResyncs).toBe(1);
    expect(finishedFetches).toBe(1);

    // 3. Repeated replay_gap responses are bounded (no infinite loop)
    let evictingAttempts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      evictingAttempts += 1;
      return makeJsonResponse(
        { ok: false, error: 'replay_gap', oldestRetainedSeq: evictingAttempts * 1000, latestSeq: evictingAttempts * 1000 + 500 },
        410,
      );
    }));
    expect(
      await attachActiveProductRunStream({
        eventsUrl: 'http://127.0.0.1:4391/v1/runs/run-loop/events?after=0',
        sessionId: 's1',
        modelId: 'm1',
        signal: new AbortController().signal,
        onEvent: () => {},
      }),
    ).toBe(false);
    expect(evictingAttempts).toBe(3);
  });

  it('seeds reattachActiveSessionRun with live.lastSeq, resyncs session on HTTP 410 replay_gap, and preserves pending approvals', async () => {
    installAndroidWindow(() => 'tok-reattach-gap');
    const eventUrls: Array<{ url: string; lastEventId: string | null }> = [];
    let sessionFetchCount = 0;
    let eventsCalls = 0;

    const syncedSession = {
      id: 'sess-long',
      title: 'Long Android Run',
      modelId: 'gpt-5.4',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'run long task' },
        { id: 'a_mid', parentId: 'u1', timestamp: '2026-12-25T00:01:00Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'persisted progress' },
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/android/status')) {
        return makeJsonResponse({ ok: true, version: '2.11.1', terminal: { ready: true, engine: 'posix', workspaceRoot: '/ws' }, config: {} });
      }
      if (url.includes('/v1/sessions?includeArchived=1')) return makeJsonResponse({ ok: true, sessions: [] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/skills')) return makeJsonResponse({ ok: true, skills: [] });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [] });
      if (url.includes('/v1/runs/active')) {
        return makeJsonResponse({
          ok: true,
          runs: [{
            runId: 'run-long-1',
            sessionId: 'sess-long',
            startedAt: '2026-12-25T00:00:00Z',
            finished: false,
            lastSeq: 1200,
            pendingApproval: {
              approvalId: 'appr-long-1',
              toolCallId: 'tc-long',
              toolName: 'exec_shell',
              code: 'HIGH_RISK',
              reason: 'Confirm shell command',
              risk: 'high',
            },
          }],
        });
      }
      if (url.includes('/v1/runs/run-long-1/events')) {
        eventsCalls += 1;
        eventUrls.push({ url, lastEventId: new Headers(init?.headers).get('Last-Event-ID') });
        if (eventsCalls === 1) {
          return makeJsonResponse(
            { ok: false, error: 'replay_gap', runId: 'run-long-1', afterSeq: 1200, oldestRetainedSeq: 1500, latestSeq: 2523 },
            410,
          );
        }
        return makeSseResponse([
          'id: 1500\nevent: text_delta\ndata: {"runId":"run-long-1","sessionId":"sess-long","turn":3,"delta":"final tail"}\n\n',
          'id: 1501\nevent: run_done\ndata: {"runId":"run-long-1","sessionId":"sess-long","turnsExecuted":3,"resolvedModel":"gpt-5.4","text":"final tail"}\n\n',
        ]);
      }
      if (url.endsWith('/v1/sessions/sess-long')) {
        sessionFetchCount += 1;
        return makeJsonResponse({ ok: true, session: syncedSession });
      }
      return makeJsonResponse({ ok: false }, 404);
    }));

    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');

    let approvalMap: NativeApprovalMap = {};
    const approvalDuringResync: number[] = [];
    let sessionsState: PersistentChatSession[] = [{
      sessionId: 'sess-long',
      title: 'Long Android Run',
      createdAt: '2026-12-25T00:00:00Z',
      updatedAt: '2026-12-25T00:00:00Z',
      pinned: false,
      archived: false,
      workspaceLabel: '',
      modelId: 'gpt-5.4',
      agentId: 'osmat',
      harnessMode: 'pi-sovereign',
      executionPlane: 'phone-direct-api',
      activeLeafId: 'u1',
      entries: [
        { id: 'u1', parentId: null, kind: 'user', timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign', content: 'run long task' },
      ],
      todos: [],
    }];
    const sessionsRef = { current: sessionsState };

    const deps: ProductRunActionsDeps = {
      connectionMode: 'android-standalone',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'android', workspaceRoot: '/ws' },
      models: [],
      selectedWorkspacePath: '/ws',
      selectedAgentId: 'osmat',
      strengthProfile: 'strong-pi',
      selectedModelId: 'gpt-5.4',
      harnessMode: 'pi-sovereign',
      executionPlane: 'phone-direct-api',
      effortLevel: 'medium',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      pendingApproval: null,
      pendingApprovals: [],
      setPendingApprovals: (updater) => {
        approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
      },
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        sessionsRef.current = sessionsState;
        if (sessionFetchCount === 1) {
          approvalDuringResync.push(listNativeApprovals(approvalMap).length);
        }
      },
      setStreamingRun: vi.fn(),
      setLastRunAborted: vi.fn(),
      setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(),
      removeQueuedPrompt: vi.fn(),
      pushToast: vi.fn(),
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: 'sess-long' },
      sessionsRef,
      streamingRunRef: { current: null },
      queuedBySessionRef: { current: {} },
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      startingRunRef: { current: false },
      runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: async () => false },
    };

    let reattach!: (sid: string) => Promise<boolean>;
    function Harness() {
      const actions = useProductRunActions(deps);
      reattach = actions.reattachActiveSessionRun;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    expect(await reattach('sess-long')).toBe(true);
    expect(eventUrls).toEqual([
      { url: '/v1/runs/run-long-1/events?after=1200', lastEventId: '1200' },
      { url: '/v1/runs/run-long-1/events?after=1499', lastEventId: '1499' },
    ]);
    // Called once during onReplayGap resync and once on terminal canonical sync
    expect(sessionFetchCount).toBe(2);
    // Pending approval remained intact during replay-gap reconciliation
    expect(approvalDuringResync[0]).toBe(1);
    expect(sessionsState[0]?.entries.some((e) => e.content === 'persisted progress')).toBe(true);
  });
});
