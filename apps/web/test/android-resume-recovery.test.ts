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
  fetchActiveProductRuns,
  steerActiveProductRun,
  streamProductRun,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';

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

    expect(getAndroidLoopbackToken(true)).toBe('token-v1-before-restart');
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(dispatched).toEqual([]);

    currentToken = 'token-v2-after-restart';
    expect(getAndroidLoopbackToken()).toBe('token-v1-before-restart');
    expect(getAndroidLoopbackToken(true)).toBe('token-v2-after-restart');
    expect(getToken).toHaveBeenCalledTimes(3);
    expect(dispatched).toEqual(['osmat:hub-token-ready']);

    expect(getAndroidLoopbackToken()).toBe('token-v2-after-restart');
    expect(getToken).toHaveBeenCalledTimes(3);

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
    installAndroidWindow(() => bridgeToken);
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

    const unchangedCalls: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      unchangedCalls.push(new Headers(init?.headers).get('X-Osmat-Token'));
      return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
    }));
    const failSame = await fetchProductJson('http://127.0.0.1:4391/v1/android/status');
    expect(failSame.ok).toBe(false);
    expect(failSame.status).toBe(401);
    expect(unchangedCalls).toEqual(['tok-fresh']);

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

  it('retries streamProductRun, steerActiveProductRun, and fetchActiveProductRuns once on 401 LOOPBACK_TOKEN_REQUIRED', async () => {
    let bridgeToken = 'tok-stream-v1';
    installAndroidWindow(() => bridgeToken);
    expect(getAndroidLoopbackToken()).toBe('tok-stream-v1');
    bridgeToken = 'tok-stream-v2';

    const streamTokens: Array<string | null> = [];
    const events: NormalizedRunStreamEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      streamTokens.push(tok);
      if (tok === 'tok-stream-v1') {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return makeSseResponse([
        'id: 1\nevent: text_delta\ndata: {"runId":"run-s1","sessionId":"s1","turn":1,"delta":"hello"}\n\n',
        'id: 2\nevent: run_done\ndata: {"runId":"run-s1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"m1"}\n\n',
      ], { 'X-Osmat-Run-Id': 'run-s1', 'X-Osmat-Session-Id': 's1' });
    }));

    await streamProductRun({
      connectionMode: 'android-standalone',
      streamUrl: 'http://127.0.0.1:4391/v1/runs/stream',
      runId: 'run-s1',
      sessionId: 's1',
      prompt: 'hi',
      modelId: 'm1',
      harnessMode: 'pi-sovereign',
      executionPlane: 'phone-direct-api',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'android', workspaceRoot: '/ws' },
      models: [],
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    expect(streamTokens).toEqual(['tok-stream-v1', 'tok-stream-v2']);
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'run_done']);

    // Rotate again and verify steerActiveProductRun + fetchActiveProductRuns
    bridgeToken = 'tok-stream-v3';
    const steerTokens: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      steerTokens.push(tok);
      if (tok === 'tok-stream-v2') {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return makeJsonResponse({ ok: true }, 200);
    }));
    expect(await steerActiveProductRun('http://127.0.0.1:4391', 'android-standalone', 'run-s1', 'follow up')).toBe(true);
    expect(steerTokens).toEqual(['tok-stream-v2', 'tok-stream-v3']);

    bridgeToken = 'tok-stream-v4';
    const activeTokens: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      activeTokens.push(tok);
      if (tok === 'tok-stream-v3') {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return makeJsonResponse({ ok: true, runs: [{ runId: 'run-s1', sessionId: 's1', startedAt: '', finished: false, lastSeq: 3 }] }, 200);
    }));
    const active = await fetchActiveProductRuns('http://127.0.0.1:4391', 's1', true);
    expect(active).toHaveLength(1);
    expect(activeTokens).toEqual(['tok-stream-v3', 'tok-stream-v4']);
  });

  it('recovers reattachActiveSessionRun across rotated loopback token 401 and HTTP 410 replay_gap while preserving pending approvals', async () => {
    let bridgeToken = 'tok-reattach-v1';
    installAndroidWindow(() => bridgeToken);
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
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      if (url.endsWith('/v1/android/status')) {
        return makeJsonResponse({ ok: true, version: '2.11.1', terminal: { ready: true, engine: 'posix', workspaceRoot: '/ws' }, config: {} });
      }
      if (url.includes('/v1/sessions?includeArchived=1')) return makeJsonResponse({ ok: true, sessions: [] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/skills')) return makeJsonResponse({ ok: true, skills: [] });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [] });
      if (url.includes('/v1/runs/active')) {
        if (tok === 'tok-reattach-v1') {
          return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
        }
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
            { ok: false, error: 'replay_gap', resyncRequired: true, runId: 'run-long-1', afterSeq: 0, oldestRetainedSeq: 177, latestSeq: 1200 },
            410,
          );
        }
        return makeSseResponse([
          'id: 1201\nevent: text_delta\ndata: {"runId":"run-long-1","sessionId":"sess-long","turn":3,"delta":"final tail"}\n\n',
          'id: 1202\nevent: run_done\ndata: {"runId":"run-long-1","sessionId":"sess-long","turnsExecuted":3,"resolvedModel":"gpt-5.4","text":"final tail"}\n\n',
        ]);
      }
      if (url.endsWith('/v1/sessions/sess-long')) {
        sessionFetchCount += 1;
        return makeJsonResponse({ ok: true, session: syncedSession });
      }
      return makeJsonResponse({ ok: false }, 404);
    }));

    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');
    // Simulate keep-alive service restart rotating token while app was backgrounded
    bridgeToken = 'tok-reattach-v2';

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
      { url: '/v1/runs/run-long-1/events?after=0', lastEventId: null },
      { url: '/v1/runs/run-long-1/events?after=1200', lastEventId: '1200' },
    ]);
    expect(sessionFetchCount).toBe(2);
    expect(approvalDuringResync[0]).toBe(1);
    expect(sessionsState[0]?.entries.some((e) => e.content === 'persisted progress')).toBe(true);
  });
});
