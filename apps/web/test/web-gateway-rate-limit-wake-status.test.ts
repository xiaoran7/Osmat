/**
 * Regression tests for Web gateway headerless HTTP 429 backoff, SSE 401/403 auth propagation,
 * wake burst coalescing + pageshow + post-wake reconnect gating, and server-hub degraded status
 * + offline_cached bilingual banner (`web-gateway-rate-limit-wake-status.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openContentStream } from '@xiaoran7/agenthub-remote-core/transport';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { resolveSidebarStatusBanner } from '../src/components/SidebarStatusBanner';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import {
  bindRateLimitCooldown,
  computeHeaderlessRateLimitBackoffMs,
  createRateLimitCooldownTracker,
  DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS,
  syncRateLimitFromFeedback,
} from '../src/lib/rateLimitCooldown';
import {
  createAuthPauseGuard,
  createGuardedStreamFetch,
  startAuthGuardedInterval,
  startAuthGuardedPoller,
} from '../src/lib/remoteStreamGuard';
import { deriveGatewayPhase, type AgentHubGatewayPhase } from '../src/state/agentHubFsm';
import { parseSnapshotGateway, resolveGatewaySnapshotFeedback } from '../src/state/agentHubGatewayFeedback';
import { startAgentHubStreamSync, WAKE_RESYNC_GATE_WINDOW_MS } from '../src/state/agentHubStreamSync';
import { createAgentHubWakeController, type WakeExecutionContext } from '../src/state/agentHubWake';
import { createTimerBag } from '../src/state/ephemeralStores';
import { createRunnerHelloTracker } from '../src/state/agentHubHelloTracker';
import { readRemoteHistory } from '../src/state/agentHubHistory';
import { hydrateRunnersHello, type RunnerHelloHydrationDeps } from '../src/state/agentHubRunnerHello';
import { extractSidebarAgentHubSlice, extractSidebarProductSlice } from '../src/state/sidebarStoreSlice';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { formatGatewayPhaseLabel } from '../src/utils/copyLabels';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';

const CJK_RE = /[\u4e00-\u9fff]/;

function createEventTargetHost() {
  const listeners = new Map<string, Set<{ fn: EventListener; once: boolean }>>();
  return {
    addEventListener(type: string, fn: EventListener, opts?: boolean | AddEventListenerOptions) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add({ fn, once: typeof opts === 'object' ? Boolean(opts?.once) : false });
    },
    removeEventListener(type: string, fn: EventListener) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of set) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    dispatchEvent(event: Event) {
      const set = listeners.get(event.type);
      if (!set) return true;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(event);
      }
      return true;
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function setupDom(origin = 'https://gateway.example.test') {
  const winHost = createEventTargetHost();
  const docHost = createEventTargetHost();
  let hidden = false;
  const mockWin = {
    ...winHost,
    location: { href: `${origin}/`, hostname: new URL(origin).hostname, protocol: 'https:', origin, port: '', pathname: '/' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
  };
  const mockDoc = {
    ...docHost,
    get hidden() {
      return hidden;
    },
    setHidden(next: boolean) {
      hidden = next;
      docHost.dispatchEvent(new Event('visibilitychange'));
    },
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('document', mockDoc);
  vi.stubGlobal('navigator', { onLine: true });
  return { mockWin, mockDoc };
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    connectionLabel: '远程服务已连接',
    gatewayBaseUrl: 'https://hub.example.test',
    androidStatus: null,
    magpieConnected: false,
    drawerOpen: false,
    sidebarCollapsed: false,
    sidebarWidth: 280,
    sessions: [],
    activeSession: null,
    activeSessionId: '',
    sessionFilter: 'all',
    sessionSearchQuery: '',
    pendingApproval: null,
    pendingApprovals: [],
    pendingApprovalsBySession: {},
    settings: { agentHubBaseUrl: 'https://hub.example.test' },
    setDrawerOpen: () => {},
    toggleSidebarCollapsed: () => {},
    setSidebarWidth: () => {},
    setCommandPaletteOpen: () => {},
    setSettingsOpen: () => {},
    selectSession: () => {},
    openWelcome: () => {},
    refreshBootstrap: async () => {},
    resolvePendingApproval: async () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    configured: true,
    loading: false,
    error: '',
    streamState: 'disconnected',
    browserOnline: true,
    gatewayPhase: 'live',
    runners: [],
    onlineRunners: [],
    sessions: [],
    activeTarget: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    refreshSnapshot: async () => {},
    clearRemoteTarget: () => {},
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Area 1: Headerless HTTP 429 bounded exponential backoff', () => {
  it('applies bounded exponential backoff in rateLimitCooldown.ts, preserves longer cooldowns, and resets on recovery', () => {
    const tracker = createRateLimitCooldownTracker(DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS);
    let now = 1_000_000;

    // 5s -> 10s -> 20s -> 40s -> 80s -> 160s -> 300s cap
    expect(computeHeaderlessRateLimitBackoffMs(0)).toBe(DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS);
    expect(computeHeaderlessRateLimitBackoffMs(1)).toBe(10_000);
    expect(computeHeaderlessRateLimitBackoffMs(6)).toBe(DEFAULT_RATE_LIMIT_COOLDOWN_CAP_MS);

    expect(tracker.recordFallback('ep-1', now)).toBe(now + 5_000);
    expect(tracker.isCoolingDown('ep-1', now + 4_999)).toBe(true);

    now += 5_000;
    expect(tracker.recordFallback('ep-1', now)).toBe(now + 10_000);

    // Existing longer explicit cooldown (60s) must NOT be shortened or cleared by headerless fallback
    expect(tracker.record('ep-1', 60_000, now)).toBe(now + 60_000);
    expect(tracker.recordFallback('ep-1', now + 1_000)).toBe(now + 60_000);
    expect(tracker.isCoolingDown('ep-1', now + 59_000)).toBe(true);

    // Clear resets backoff counter back to 5s base
    tracker.clear('ep-1');
    expect(tracker.isCoolingDown('ep-1', now)).toBe(false);
    expect(tracker.recordFallback('ep-1', now)).toBe(now + 5_000);

    // bindRateLimitCooldown supports headerless onRateLimited(undefined)
    const bound = bindRateLimitCooldown(tracker, 'ep-bound');
    expect(bound.onRateLimited(undefined)).not.toBeNull();
    expect(bound.isCoolingDown()).toBe(true);
  });

  it('records fallback cooldown from headerless HTTP 429 snapshot feedback and clears on healthy snapshot', () => {
    const tracker = createRateLimitCooldownTracker();
    const now = 2_000_000;

    const gateway = parseSnapshotGateway({
      gateway_unavailable: true,
      gateway_status: 429,
      gateway_error: 'rate_limited',
      gateway_auth_error: false,
    });
    const feedback = resolveGatewaySnapshotFeedback({
      gateway,
      currentBackoffAttempt: 0,
      currentGlobalCursor: 10,
      currentSnapshotCursor: 10,
      incomingCursor: 0,
    });
    expect(feedback.rateLimited).toBe(true);
    expect(feedback.retryAfterMs).toBeUndefined();

    syncRateLimitFromFeedback(tracker, 'ep-snap', feedback, now);
    expect(tracker.isCoolingDown('ep-snap', now)).toBe(true);
    expect(tracker.getRemainingMs('ep-snap', now)).toBe(5_000);

    // Second headerless 429 doubles to 10s
    syncRateLimitFromFeedback(tracker, 'ep-snap', feedback, now + 5_000);
    expect(tracker.getRemainingMs('ep-snap', now + 5_000)).toBe(10_000);

    // Healthy snapshot clears cooldown and resets backoff
    syncRateLimitFromFeedback(tracker, 'ep-snap', { pending: false, offline: false }, now + 6_000);
    expect(tracker.isCoolingDown('ep-snap', now + 6_000)).toBe(false);
    syncRateLimitFromFeedback(tracker, 'ep-snap', feedback, now + 6_000);
    expect(tracker.getRemainingMs('ep-snap', now + 6_000)).toBe(5_000);
  });

  it('bounds headerless HTTP 429 SSE retries in createGuardedStreamFetch instead of 41 req/min and preserves active cooldowns', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    setupDom();

    let hits = 0;
    const baseFetch = vi.fn<typeof fetch>(async () => {
      hits += 1;
      return new Response('Too Many Requests', { status: 429 });
    });

    const handle = openContentStream({
      gatewayBase: '',
      event: '*',
      headers: () => ({ authorization: 'Bearer acct-a' }),
      fetchImpl: createGuardedStreamFetch(baseFetch),
      onChange: () => {},
    });

    // Over 60s, headerless 429 backoff (5s, 10s, 20s, 40s) caps traffic to <= 5 req/min (down from 41 req/min)
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hits).toBeLessThanOrEqual(5);
    expect(hits).toBeGreaterThanOrEqual(2);
    handle.close();

    // Headerless 429 must never reset an existing longer Retry-After cooldown, and resets on 200 or auth change
    let call = 0;
    const preserveFetch = vi.fn<typeof fetch>(async () => {
      call += 1;
      if (call === 1) return new Response('rate limited', { status: 429, headers: { 'Retry-After': '60' } });
      if (call === 2) return new Response('rate limited', { status: 429 });
      return new Response('ok', { status: 200 });
    });
    const guarded = createGuardedStreamFetch(preserveFetch);
    expect((await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer a' } })).status).toBe(429);

    // Switching auth header immediately clears cooldown and resets backoff
    expect((await guarded('/v3/remote/stream', { headers: { authorization: 'Bearer b' } })).status).toBe(429);
    const waitAfterHeaderless = guarded('/v3/remote/stream', { headers: { authorization: 'Bearer b' } });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(preserveFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await waitAfterHeaderless).status).toBe(200);
    expect(preserveFetch).toHaveBeenCalledTimes(3);
  });
});

describe('Area 2: SSE HTTP 401/403 propagation to authGuardRef and gatewayPhase', () => {
  it.each([401, 403])('propagates SSE HTTP %i to authGuardRef, pauses pollers, and drives gatewayPhase to auth_required', async (status) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockWin } = setupDom();

    let authRestored = false;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/v3/remote/stream')) {
        if (!authRestored) return new Response('Auth failed', { status });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('id: 1\nevent: message\ndata: {"cursor":1,"runner_id":"r1","payload":{"ok":true}}\n\n'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ ok: true });
    }));

    const authGuardRef = { current: createAuthPauseGuard() };
    const timersRef = { current: createTimerBag() };
    let pollHits = 0;
    let intervalHits = 0;
    const stopPoller = startAuthGuardedPoller(authGuardRef.current, {
      getDelayMs: () => 1_000,
      isBackground: () => false,
      onPoll: async () => { pollHits += 1; },
    });
    const stopInterval = startAuthGuardedInterval(authGuardRef.current, 1_000, () => {
      intervalHits += 1;
    });

    const stopSync = startAgentHubStreamSync({
      endpointKey: 'ep-auth',
      globalCursorRef: { current: 0 },
      snapshotCursorRef: { current: 0 },
      cursorRegressionRef: { current: { armed: false, regressedWatermark: null } },
      activeTargetRef: { current: null },
      activeEventsRef: { current: [] },
      activeEventsOwnerKeyRef: { current: null },
      streamStateRef: { current: 'disconnected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef,
      rateLimitRef: { current: createRateLimitCooldownTracker() },
      timersRef,
      preloader: { resync: vi.fn(), accept: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), waitInFlight: vi.fn(async () => false) },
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

    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(authGuardRef.current.isPaused()).toBe(true);
      expect(deriveGatewayPhase({
        configured: true,
        browserOnline: true,
        loading: false,
        error: '',
        streamState: 'disconnected',
        hasCachedData: true,
        authPaused: authGuardRef.current.isPaused(),
      })).toBe('auth_required');

      // Background pollers must remain paused while SSE auth is blocked
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollHits).toBe(0);
      expect(intervalHits).toBe(0);

      // osmat:hub-token-ready clears auth pause and recovers stream cleanly
      authRestored = true;
      mockWin.dispatchEvent(new Event('osmat:hub-token-ready'));
      await vi.advanceTimersByTimeAsync(100);
      expect(authGuardRef.current.isPaused()).toBe(false);
    } finally {
      stopSync();
      stopPoller();
      stopInterval();
      timersRef.current.clearAll();
    }
  });
});

describe('Area 3: Wake burst coalescing (1.00x), pageshow restore, and post-wake reconnect gating', () => {
  it('coalesces 20 multi-event wake bursts to 1.00x (20 wakes instead of 40) and handles persisted pageshow only', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { mockWin, mockDoc } = setupDom();

    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => mockDoc.hidden,
      onWake: (ctx) => wakes.push(ctx),
    });
    const detach = wake.attach(mockDoc as unknown as Document, mockWin as unknown as Window);

    try {
      expect(mockWin.listenerCount('pageshow')).toBe(1);

      for (let i = 0; i < 20; i += 1) {
        mockWin.dispatchEvent(new Event('online'));
        mockDoc.dispatchEvent(new Event('visibilitychange'));
        mockWin.dispatchEvent(new Event(OSMAT_POWER_RESUMED_EVENT));
        expect(wake.hasPendingTrailingWake()).toBe(false);
        await vi.advanceTimersByTimeAsync(1_500);
      }
      expect(wakes).toHaveLength(20);

      // Non-persisted pageshow (normal navigation) is ignored
      const nonPersisted = Object.assign(new Event('pageshow'), { persisted: false });
      mockWin.dispatchEvent(nonPersisted);
      expect(wakes).toHaveLength(20);

      // Persisted pageshow (bfcache restore) triggers forceRevive wake
      const persisted = Object.assign(new Event('pageshow'), { persisted: true });
      mockWin.dispatchEvent(persisted);
      expect(wakes).toHaveLength(21);
      expect(wakes[20]).toMatchObject({ reason: 'pageshow', forceRevive: true, staleThresholdMs: 0 });
    } finally {
      detach();
      expect(mockWin.listenerCount('pageshow')).toBe(0);
    }
  });

  it('gates immediate post-wake replayable (after>0) reconnect callbacks inside wake window without blocking post-window resyncs', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { mockDoc } = setupDom('https://wake-gate.example.test');

    const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/v3/remote/stream')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ ok: true });
    }));

    const preloader = { resync: vi.fn(), accept: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), waitInFlight: vi.fn(async () => false) };
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const timersRef = { current: createTimerBag() };

    const stop = startAgentHubStreamSync({
      endpointKey: 'ep-wake',
      globalCursorRef: { current: 100 },
      snapshotCursorRef: { current: 100 },
      cursorRegressionRef: { current: { armed: false, regressedWatermark: null } },
      activeTargetRef: { current: { runnerId: 'r1', hubSessionId: 'hub-1' } },
      activeEventsRef: { current: [] },
      activeEventsOwnerKeyRef: { current: null },
      streamStateRef: { current: 'disconnected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef: { current: createAuthPauseGuard() },
      rateLimitRef: { current: createRateLimitCooldownTracker() },
      timersRef,
      preloader,
      applyBindings: () => {},
      commitActiveEvents: () => {},
      hydrateRunnerHello: () => {},
      refreshSnapshot,
      refreshActiveHistory,
      setStreamState: () => {},
      setOptimisticPrompts: () => {},
      setGlobalApprovals: () => {},
      setGlobalQuestions: () => {},
    });

    try {
      await vi.advanceTimersByTimeAsync(20);
      preloader.resync.mockClear();
      refreshSnapshot.mockClear();
      refreshActiveHistory.mockClear();

      // Wake triggers revive with after=100 -> replayableReconnect arrives inside wakeResyncWindowUntilMs -> 1.0x (no double resync)
      mockDoc.setHidden(true);
      await vi.advanceTimersByTimeAsync(4_000);
      mockDoc.setHidden(false);
      await vi.advanceTimersByTimeAsync(50);

      expect(preloader.resync).toHaveBeenCalledTimes(1);
      expect(refreshSnapshot).toHaveBeenCalledTimes(1);
      expect(refreshActiveHistory).toHaveBeenCalledTimes(1);

      // Post-window reconnect still triggers full resync
      await vi.advanceTimersByTimeAsync(WAKE_RESYNC_GATE_WINDOW_MS + 500);
      controllers[controllers.length - 1]?.close();
      await vi.advanceTimersByTimeAsync(1_200);
      expect(preloader.resync).toHaveBeenCalledTimes(2);
      expect(refreshSnapshot).toHaveBeenCalledTimes(2);
      expect(refreshActiveHistory).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      timersRef.current.clearAll();
    }
  });
});

describe('Area 4: server-hub degraded status accuracy and offline_cached bilingual banner', () => {
  const degradedPhases: ReadonlyArray<Exclude<AgentHubGatewayPhase, 'live' | 'unconfigured' | 'connecting'>> = [
    'offline',
    'offline_cached',
    'auth_required',
    'reconnecting',
    'error',
  ];

  it.each(degradedPhases)(
    'honors gatewayPhase="%s" in configured server-hub mode (inactive dot + localized label in zh/en)',
    (phase) => {
      for (const locale of ['zh', 'en'] as const) {
        const html = renderToStaticMarkup(
          createElement(
            I18nProvider,
            { locale, setLocale: () => {} },
            createElement(OsmatRemoteSidebar, {
              store: makeStore({ connectionMode: 'server-hub', connectionLabel: '远程服务已连接' }),
              agentHub: makeAgentHub({ configured: true, gatewayPhase: phase, streamState: 'disconnected' }),
              isMobile: false,
            }),
          ),
        );
        const btnMatch = html.match(/<button[^>]*class="sidebar-quiet-status"[^>]*>([\s\S]*?)<\/button>/);
        expect(btnMatch).not.toBeNull();
        const dotMatch = btnMatch![0].match(/class="([^"]*remote-status-dot[^"]*)"/);
        const spanMatch = btnMatch![0].match(/<\/span><span>([^<]*)<\/span>/);
        expect((dotMatch?.[1] ?? '').split(/\s+/)).not.toContain('online');
        expect(spanMatch?.[1]).toBe(formatGatewayPhaseLabel(phase, locale));
        if (locale === 'en') {
          expect(CJK_RE.test(spanMatch?.[1] ?? '')).toBe(false);
        }
      }
    },
  );

  it('shows green online dot in configured server-hub mode when gatewayPhase is live', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteSidebar, {
          store: makeStore({ connectionMode: 'server-hub', connectionLabel: '远程服务已连接' }),
          agentHub: makeAgentHub({ configured: true, gatewayPhase: 'live', streamState: 'connected' }),
          isMobile: false,
        }),
      ),
    );
    const btnMatch = html.match(/<button[^>]*class="sidebar-quiet-status"[^>]*>([\s\S]*?)<\/button>/);
    expect(btnMatch?.[0]).toContain('remote-status-dot online');
    expect(btnMatch?.[0]).toContain('远程服务已连接');
  });

  it('surfaces gatewayPhase in sidebarStoreSlice and renders bilingual offline_cached banner when hub.error is empty', () => {
    const hub = makeAgentHub({ gatewayPhase: 'offline_cached', error: '' });
    const slice = extractSidebarAgentHubSlice(hub);
    expect(slice.gatewayPhase).toBe('offline_cached');

    expect(resolveSidebarStatusBanner('', 'offline_cached', false)).toEqual({
      kind: 'offline',
      summary: '当前离线 · 正在显示已缓存会话',
      detail: '',
    });
    expect(resolveSidebarStatusBanner('', 'offline_cached', true)).toEqual({
      kind: 'offline',
      summary: 'Offline · showing cached sessions',
      detail: '',
    });
    expect(resolveSidebarStatusBanner('', 'live', false)).toBeNull();

    for (const locale of ['zh', 'en'] as OsmatLocale[]) {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(SidebarAgentHubPanel, {
            productSlice: extractSidebarProductSlice(makeStore()),
            agentHubSlice: slice,
            isMobile: false,
          }),
        ),
      );
      expect(html).toContain('ah-sb-offline-card');
      expect(html).toContain('role="status"');
      if (locale === 'zh') {
        expect(html).toContain('当前离线 · 正在显示已缓存会话');
      } else {
        expect(html).toContain('Offline · showing cached sessions');
        expect(CJK_RE.test(html)).toBe(false);
      }
    }
  });
});

describe('5. No duplicate fetches during HTTP 429 / 401 / 403 across history, /hello, and SSE', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('aborts readRemoteHistory immediately on gateway 429/401/403 without local fallback or duplicate readEvents', async () => {
    const requestedUrls: string[] = [];
    let detailStatus: number = 429;
    let detailRetryAfter: string | null = '15';
    let eventsStatus: number = 200;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/v3/remote/sessions/')) {
        if (detailStatus !== 200) {
          const headers = new Headers({ 'content-type': 'application/json' });
          if (detailRetryAfter) headers.set('retry-after', detailRetryAfter);
          return new Response(JSON.stringify({ error: `http_${detailStatus}` }), { status: detailStatus, headers });
        }
        return Response.json({
          provider: 'codex',
          cursor: 10,
          replay_epoch: 'ep-1',
          binding: { hub_session_id: 'h1', provider_session_id: 'prov-1', host_generation: 'g1' },
          commands: [],
        });
      }
      if (url.includes('/v3/remote/events')) {
        return new Response(JSON.stringify({ error: `http_${eventsStatus}` }), {
          status: eventsStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ ok: true });
    }));

    const source = () => ({
      runners: [{
        id: 'r1', online: true, localDirect: true, hostGeneration: 'g1', workspaces: ['/w'],
        workspaceLabels: { '/w': 'w' }, remoteFsSupported: true, codexTurnSteer: false,
        candidates: [], pendingApprovals: [], pendingQuestions: [], hasFullDiscovery: true,
      }],
      sessions: [{
        hubSessionId: 'h1', runnerId: 'r1', title: 'S1', agent: 'codex', workspacePath: '/w',
        executionState: 'idle', controlConnected: true, hostGeneration: 'g1', online: true,
        gatewayHistory: true, providerSessionId: 'prov-1',
      }],
      alreadyPreviewed: new Set<string>(),
      streamConnected: true,
    });
    const freshCache = {
      events: [{ cursor: 1, runner_id: 'r1', payload: { event: { kind: 'history/snapshot', raw: { params: { items: [{ role: 'user', text: 'hi' }] } } } } }],
      commands: [],
      cursor: 1,
      cursorMeta: { cursor: 1, lastPolledGlobalCursor: 0 },
      fetchedAt: Date.now(),
      direct: false,
    };

    // Headered 429 on detail -> 1 request only, no fallback detail or events call
    const onRateLimited = vi.fn();
    const onAuthError = vi.fn();
    const res429 = await readRemoteHistory(
      { runnerId: 'r1', hubSessionId: 'h1' }, freshCache, new AbortController().signal, source,
      undefined, false, false, false, { onRateLimited, onAuthError },
    );
    expect(res429).toBeNull();
    expect(requestedUrls).toHaveLength(1);
    expect(onRateLimited).toHaveBeenCalledWith(15_000);
    expect(onAuthError).not.toHaveBeenCalled();

    // Headerless 429 on detail -> 1 request only
    requestedUrls.length = 0;
    onRateLimited.mockClear();
    detailRetryAfter = null;
    const res429NoHeader = await readRemoteHistory(
      { runnerId: 'r1', hubSessionId: 'h1' }, freshCache, new AbortController().signal, source,
      undefined, false, false, false, { onRateLimited, onAuthError },
    );
    expect(res429NoHeader).toBeNull();
    expect(requestedUrls).toHaveLength(1);
    expect(onRateLimited).toHaveBeenCalledWith(DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS);

    // 401 on detail -> 1 request only, triggers onAuthError
    requestedUrls.length = 0;
    detailStatus = 401;
    const res401 = await readRemoteHistory(
      { runnerId: 'r1', hubSessionId: 'h1' }, freshCache, new AbortController().signal, source,
      undefined, false, false, false, { onRateLimited, onAuthError },
    );
    expect(res401).toBeNull();
    expect(requestedUrls).toHaveLength(1);
    expect(onAuthError).toHaveBeenCalledWith(401);

    // 429 on readEvents -> stops immediately after detail + events (2 requests, no gateway=false retry)
    requestedUrls.length = 0;
    onRateLimited.mockClear();
    detailStatus = 200;
    eventsStatus = 429;
    const resEvents429 = await readRemoteHistory(
      { runnerId: 'r1', hubSessionId: 'h1' }, freshCache, new AbortController().signal, source,
      undefined, false, false, false, { onRateLimited, onAuthError },
    );
    expect(resEvents429).toBeNull();
    expect(requestedUrls).toHaveLength(2);
    expect(onRateLimited).toHaveBeenCalledTimes(1);
  });

  it('guards hydrateRunnersHello and SSE createGuardedStreamFetch on 429/401 to prevent duplicate fetches', async () => {
    let helloCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      helloCalls += 1;
      return new Response(JSON.stringify({ error: 'rate_limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
      });
    }));

    const tracker = createRateLimitCooldownTracker();
    const authGuard = createAuthPauseGuard();
    const timers = createTimerBag();
    const deps: RunnerHelloHydrationDeps = {
      helloEpochRef: { current: 1 },
      helloTrackerRef: { current: createRunnerHelloTracker(1_500, 20_000) },
      timersRef: { current: timers },
      runnersRef: {
        current: [{
          id: 'r-cloud', online: true, hostGeneration: 'g1', workspaces: [], workspaceLabels: {},
          remoteFsSupported: true, codexTurnSteer: false, candidates: [], pendingApprovals: [],
          pendingQuestions: [], hasFullDiscovery: true,
        }],
      },
      sessionsRef: { current: [] },
      globalCursorRef: { current: 0 },
      fromCacheRef: { current: false },
      shouldSkipRemote: () => authGuard.isPaused() || tracker.isCoolingDown('ep-1'),
      onAuthError: () => authGuard.setPaused(true),
      onRateLimited: (ms) => { bindRateLimitCooldown(tracker, 'ep-1').onRateLimited(ms); },
      setRunners: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      writeCache: vi.fn(),
    };

    hydrateRunnersHello(['r-cloud'], false, false, deps);
    hydrateRunnersHello(['r-cloud'], false, false, deps);
    await new Promise((r) => setTimeout(r, 25));
    expect(tracker.isCoolingDown('ep-1')).toBe(true);
    expect(tracker.getRemainingMs('ep-1')).toBeGreaterThan(25_000);
    for (let i = 0; i < 5; i += 1) hydrateRunnersHello(['r-cloud'], true, false, deps);
    await new Promise((r) => setTimeout(r, 20));
    expect(helloCalls).toBe(1);
    timers.clearAll();

    // SSE 429 notifies onRateLimited -> marks store tracker cooling down
    const sseTracker = createRateLimitCooldownTracker();
    const bound = bindRateLimitCooldown(sseTracker, 'ep-sse');
    const guarded = createGuardedStreamFetch(
      vi.fn(async () => new Response('too many requests', { status: 429, headers: { 'retry-after': '20' } })),
      { onRateLimited: (ms) => { bound.onRateLimited(ms); } },
    );
    const sseRes = await guarded('https://hub.example/v3/remote/stream');
    expect(sseRes.status).toBe(429);
    expect(sseTracker.isCoolingDown('ep-sse')).toBe(true);
    expect(sseTracker.getRemainingMs('ep-sse')).toBeGreaterThan(15_000);
  });
});
