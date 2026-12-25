/**
 * Remote preloader HTTP 429 cooldown regression tests (`remote-preloader-rate-limit.test.ts`).
 * Verifies:
 * - 60000ms cooldown blocks remote requests from `warm`, `update`, and `accept` detail-reconcile
 *   while keeping `accept` local SSE frame merging intact.
 * - `warm` receiving HTTP 429 `Retry-After: 30` records cooldown and blocks subsequent preloads.
 * - Pure local-direct sessions (`localDirect` + `providerSessionId`) remain readable via `localOnly`
 *   during cooldown without falling back to cloud endpoints.
 * - Preloading recovers after cooldown expiry, tracker clear, or endpoint switch.
 * - Real `useAgentHubStore` + `createRemotePreloader` wiring enforces `rateLimitRef` end-to-end.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { bindRateLimitCooldown, createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import { clearCachedRemoteSessionEvents, createRemotePreloader, peekRemoteSession } from '../src/state/agentHubPreload';

type Cleanup = (() => void) | void;
interface EffectSlot {
  deps?: unknown[];
  cleanup?: Cleanup;
}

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
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    latestResult = renderFn();
    flushEffects();
    return latestResult;
  };

  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => {
      if (renderScheduled) render();
    });
  };

  return {
    reset() {
      for (const slot of effects) {
        if (slot?.cleanup) slot.cleanup();
      }
      states = [];
      refs = [];
      memos = [];
      effects = [];
      pendingEffects = [];
      renderFn = null;
      renderScheduled = false;
      latestResult = null;
    },
    mount<T>(fn: () => T): { get: () => T; rerender: () => T; unmount: () => void } {
      this.reset();
      renderFn = fn;
      render();
      return {
        get: () => latestResult as T,
        rerender: () => render() as T,
        unmount: () => this.reset(),
      };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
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
      if (!slot || depsChanged(slot.deps, deps)) {
        pendingEffects.push({ idx, fn, deps });
      }
    },
    useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const streamSpy = vi.hoisted(() => ({
  onRawFrames: null as ((frames: ReadonlyArray<{ id?: string; event?: string; data: string }>) => void) | null,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'test-id',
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

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      _afterCursor?: number,
      _onEvent?: unknown,
      _onState?: unknown,
      _onResync?: unknown,
      _onBindings?: unknown,
      _onReady?: unknown,
      onRawFrames?: (frames: ReadonlyArray<{ id?: string; event?: string; data: string }>) => void,
    ) => {
      streamSpy.onRawFrames = onRawFrames ?? null;
      return () => {
        if (streamSpy.onRawFrames === onRawFrames) streamSpy.onRawFrames = null;
      };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { useAgentHubStore } from '../src/state/useAgentHubStore';

const workspace = 'ws-test-preloader-rl';
const cloudRunner: RemoteRunnerInfo = {
  id: 'cloud-1',
  online: true,
  hostGeneration: 'gen-1',
  universalPreview: true,
  hasFullDiscovery: true,
  workspaces: [workspace],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [],
};
const localRunner: RemoteRunnerInfo = {
  ...cloudRunner,
  id: 'local-pc',
  localDirect: true,
};

function makeSession(
  runnerId: string,
  hubSessionId: string,
  opts?: { activity?: number; running?: boolean; providerSessionId?: string; gatewayHistory?: boolean },
): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    providerSessionId: opts?.providerSessionId ?? `native-${hubSessionId}`,
    agent: 'codex',
    online: true,
    controlConnected: true,
    hostGeneration: 'gen-1',
    workspacePath: workspace,
    executionState: opts?.running ? 'running' : 'idle',
    currentTurnId: opts?.running ? 'turn-1' : null,
    lastActivityAtMs: opts?.activity ?? 100,
    title: hubSessionId,
    gatewayHistory: opts?.gatewayHistory,
  };
}

function makeDetail(item: RemoteSessionInfo, cursor = 50) {
  return {
    provider: item.agent,
    cursor,
    replay_epoch: 'epoch-1',
    commands: [],
    resume: { transcript: cursor, approvals: null },
    binding: {
      hub_session_id: item.hubSessionId,
      provider_session_id: item.providerSessionId,
      execution_state: item.executionState,
      control_connected: item.controlConnected,
      current_turn_id: item.currentTurnId,
      workspace_path: item.workspacePath,
      host_generation: item.hostGeneration,
    },
  };
}

function makeSnapshot(runnerId: string, hubSessionId: string, cursor: number, text = hubSessionId) {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hubSessionId,
        raw: { params: { items: [{ kind: 'message', role: 'assistant', id: `reply-${hubSessionId}`, text }] } },
      },
    },
  };
}

function makeSseFrame(runnerId: string, hubSessionId: string, cursor: number, kind = 'item/agentMessage/delta') {
  return {
    event: 'remote',
    id: String(cursor),
    data: JSON.stringify({
      runner_id: runnerId,
      cursor,
      payload: {
        type: 'event',
        event: {
          kind,
          hub_session_id: hubSessionId,
          raw: { params: { itemId: `reply-${hubSessionId}`, delta: ' streamed' } },
        },
      },
    }),
  };
}

function setupBrowserGlobals() {
  vi.stubGlobal('window', {
    location: {
      href: 'https://osmat.example.test/',
      hostname: 'osmat.example.test',
      protocol: 'https:',
      origin: 'https://osmat.example.test',
      port: '',
      pathname: '/',
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('navigator', { onLine: true });
}

describe('Remote preloader HTTP 429 cooldown gating', () => {
  afterEach(() => {
    reactHarness.reset();
    clearCachedRemoteSessionEvents();
    streamSpy.onRawFrames = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('blocks warm, update, and accept detail-reconcile during 60000ms cooldown while preserving SSE cache merge', async () => {
    vi.useFakeTimers();
    const tracker = createRateLimitCooldownTracker();
    const endpointKey = 'hub-a::acct-1';
    const active = makeSession('cloud-1', 'active', { activity: 10, running: true });
    const live = makeSession('cloud-1', 'live', { activity: 9, running: true });
    const warmTarget = makeSession('cloud-1', 'warm-target', { activity: 8 });
    const sessions = [active, live, warmTarget];
    const source = () => ({ runners: [cloudRunner], sessions, alreadyPreviewed: new Set<string>() });

    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    tracker.record(endpointKey, 60_000);
    const loader = createRemotePreloader(source, bindRateLimitCooldown(tracker, endpointKey));

    loader.update(sessions, active);
    loader.warm(warmTarget);
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // `accept` must still merge live SSE frames into local cache while blocking the 120ms detail reconcile fetch.
    loader.accept([
      makeSseFrame('cloud-1', 'live', 21, 'item/agentMessage/delta'),
      makeSseFrame('cloud-1', 'live', 22, 'history/snapshot_updated'),
    ]);
    expect(peekRemoteSession(live)?.events.map((ev) => ev.cursor)).toEqual([21]);

    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    loader.clear();
  });

  it('records 429 Retry-After 30000ms from warm into cooldown tracker and blocks subsequent preloads', async () => {
    vi.useFakeTimers();
    const tracker = createRateLimitCooldownTracker();
    const endpointKey = 'hub-a::acct-1';
    const active = makeSession('cloud-1', 'active', { activity: 10, running: true });
    const live = makeSession('cloud-1', 'live', { activity: 9, running: true });
    const second = makeSession('cloud-1', 'second', { activity: 8 });
    const sessions = [active, live, second];
    const source = () => ({ runners: [cloudRunner], sessions, alreadyPreviewed: new Set<string>() });

    const fetchMock = vi.fn(async () =>
      Response.json(
        { ok: false, error: 'rate_limited', message: 'Too many requests' },
        { status: 429, headers: { 'Retry-After': '30' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const loader = createRemotePreloader(source, bindRateLimitCooldown(tracker, endpointKey));

    loader.warm(live);
    await vi.advanceTimersByTimeAsync(20);

    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(tracker.isCoolingDown(endpointKey)).toBe(true);
    expect(tracker.getRemainingMs(endpointKey)).toBeGreaterThan(25_000);
    expect(tracker.getRemainingMs(endpointKey)).toBeLessThanOrEqual(30_000);

    const callsAfter429 = fetchMock.mock.calls.length;
    loader.warm(second);
    loader.update(sessions, active);
    loader.resync();
    loader.accept([makeSseFrame('cloud-1', 'live', 31, 'history/snapshot_updated')]);
    await vi.advanceTimersByTimeAsync(500);

    expect(fetchMock.mock.calls.length).toBe(callsAfter429);
    loader.clear();
  });

  it('keeps pure local-direct sessions readable via localOnly during cooldown without cloud fallback', async () => {
    vi.useFakeTimers();
    const tracker = createRateLimitCooldownTracker();
    const endpointKey = 'hub-a::acct-1';
    const active = makeSession('cloud-1', 'active', { activity: 10, running: true });
    const localSession = makeSession('local-pc', 'local-chat', {
      activity: 9,
      running: true,
      providerSessionId: 'native-local-1',
      gatewayHistory: true,
    });
    const sessions = [active, localSession];
    const source = () => ({
      runners: [cloudRunner, localRunner],
      sessions,
      alreadyPreviewed: new Set<string>(),
      streamConnected: true,
    });

    let localSnapshotCalls = 0;
    let cloudCalls = 0;
    let snapshotAvailable = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.example.test');
      if (url.pathname === '/v3/remote/events' && url.searchParams.get('osmat_snapshot') === '1') {
        localSnapshotCalls += 1;
        if (!snapshotAvailable) {
          return Response.json({ ok: false, error: 'not_found' }, { status: 404 });
        }
        return Response.json({
          ok: true,
          local_direct: true,
          events: [makeSnapshot('local-pc', 'local-chat', 0, 'local snapshot ok')],
        });
      }
      cloudCalls += 1;
      return Response.json({ ok: true });
    }));

    tracker.record(endpointKey, 60_000);
    const loader = createRemotePreloader(source, bindRateLimitCooldown(tracker, endpointKey));

    loader.warm(localSession);
    await vi.advanceTimersByTimeAsync(20);
    expect(localSnapshotCalls).toBe(1);
    expect(cloudCalls).toBe(0);
    expect(peekRemoteSession(localSession)?.direct).toBe(true);
    expect(peekRemoteSession(localSession)?.prepared?.transcript.items[0]?.text).toBe('local snapshot ok');

    // Even when local snapshot returns 404 during cooldown, `localOnly` must not fall back to cloud endpoints.
    clearCachedRemoteSessionEvents();
    snapshotAvailable = false;
    loader.update(sessions, active);
    await vi.advanceTimersByTimeAsync(20);
    expect(localSnapshotCalls).toBe(2);
    expect(cloudCalls).toBe(0);

    loader.clear();
  });

  it('recovers normal preloading after cooldown expiry or endpoint switch/clear', async () => {
    vi.useFakeTimers();
    const tracker = createRateLimitCooldownTracker();
    const active = makeSession('cloud-1', 'active', { activity: 10, running: true });
    const live = makeSession('cloud-1', 'live', { activity: 9, running: true });
    const sessions = [active, live];
    const source = () => ({ runners: [cloudRunner], sessions, alreadyPreviewed: new Set<string>() });

    let detailCalls = 0;
    let eventCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.example.test');
      if (url.pathname.includes('/v3/remote/sessions/')) {
        detailCalls += 1;
        return Response.json(makeDetail(live, 40));
      }
      eventCalls += 1;
      return Response.json({ ok: true, events: [makeSnapshot('cloud-1', 'live', 40, 'recovered')], has_more: false });
    }));

    tracker.record('ep-a', 60_000);
    const loaderA = createRemotePreloader(source, bindRateLimitCooldown(tracker, 'ep-a'));
    loaderA.update(sessions, active);
    loaderA.warm(live);
    await vi.advanceTimersByTimeAsync(50);
    expect(detailCalls).toBe(0);
    expect(eventCalls).toBe(0);

    // Advance past 60s expiry -> update recovers immediately.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tracker.isCoolingDown('ep-a')).toBe(false);
    loaderA.update(sessions, active);
    await vi.advanceTimersByTimeAsync(20);
    expect(detailCalls).toBe(1);
    expect(eventCalls).toBe(1);
    expect(peekRemoteSession(live)?.prepared?.transcript.items[0]?.text).toBe('recovered');

    // Re-enter cooldown on ep-a, then switch to ep-b -> ep-b preloads immediately.
    tracker.record('ep-a', 60_000);
    loaderA.clear();
    clearCachedRemoteSessionEvents();
    const loaderB = createRemotePreloader(source, bindRateLimitCooldown(tracker, 'ep-b'));
    loaderB.warm(live);
    await vi.advanceTimersByTimeAsync(20);
    expect(detailCalls).toBe(2);
    expect(eventCalls).toBe(2);

    loaderB.clear();
  });

  it('wires useAgentHubStore rateLimitRef into real createRemotePreloader across update, warm, accept, and endpoint switch', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    let currentHub = 'https://hub-a.example.test';
    let currentAuthFp = 'fp-a';
    let hubB429 = false;
    let hubAHistoryCalls = 0;
    let hubBHistoryCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.example.test');
      if (url.pathname === '/v3/remote/sessions') {
        if (currentHub === 'https://hub-a.example.test') {
          return Response.json({
            ok: true,
            local_direct: true,
            gateway_unavailable: true,
            gateway_status: 429,
            gateway_error: 'rate_limited',
            gateway_message: 'Slow down',
            gateway_auth_error: false,
            gateway_retry_after_ms: 60_000,
            runners: [{ runner_id: 'cloud-1', online: true, has_full_discovery: true }],
            sessions: [
              {
                runner_id: 'cloud-1',
                hub_session_id: 'cloud-live',
                provider_session_id: 'native-cloud-live',
                agent: 'codex',
                online: true,
                execution_state: 'running',
                last_activity_at_ms: 200,
              },
              {
                runner_id: 'cloud-1',
                hub_session_id: 'cloud-warm',
                provider_session_id: 'native-cloud-warm',
                agent: 'codex',
                online: true,
                execution_state: 'idle',
                last_activity_at_ms: 100,
              },
            ],
          });
        }
        return Response.json({
          ok: true,
          cursor: 10,
          runners: [{ runner_id: 'cloud-b', online: true, has_full_discovery: true }],
          sessions: [
            {
              runner_id: 'cloud-b',
              hub_session_id: 'chat-b-1',
              provider_session_id: 'native-b-1',
              agent: 'codex',
              online: true,
              execution_state: 'idle',
              last_activity_at_ms: 300,
            },
            {
              runner_id: 'cloud-b',
              hub_session_id: 'chat-b-2',
              provider_session_id: 'native-b-2',
              agent: 'codex',
              online: true,
              execution_state: 'idle',
              last_activity_at_ms: 200,
            },
          ],
        });
      }
      if (url.pathname.startsWith('/v3/remote/sessions/') || url.pathname === '/v3/remote/events') {
        if (currentHub === 'https://hub-a.example.test') {
          hubAHistoryCalls += 1;
          return Response.json({ ok: false, error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } });
        }
        hubBHistoryCalls += 1;
        if (hubB429) {
          return Response.json({ ok: false, error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '30' } });
        }
        const hub = url.searchParams.get('hub') || url.pathname.split('/').at(-1) || 'chat-b-1';
        if (url.pathname.startsWith('/v3/remote/sessions/')) {
          return Response.json(makeDetail(makeSession('cloud-b', hub), 15));
        }
        return Response.json({ ok: true, events: [makeSnapshot('cloud-b', hub, 15, `loaded-${hub}`)], has_more: false });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: currentHub,
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: currentAuthFp,
      onToast: () => {},
    }));

    // Initial snapshot puts hub-a into 60s cooldown; real preloader.update must issue 0 history requests.
    await vi.advanceTimersByTimeAsync(50);
    expect(hubAHistoryCalls).toBe(0);

    // Explicit warmRemoteSession and SSE accept reconcile during cooldown also issue 0 history requests.
    mounted.get().warmRemoteSession('cloud-1', 'cloud-warm');
    streamSpy.onRawFrames?.([makeSseFrame('cloud-1', 'cloud-live', 50, 'history/snapshot_updated')]);
    await vi.advanceTimersByTimeAsync(300);
    expect(hubAHistoryCalls).toBe(0);

    // Switching endpoint resets cooldown and allows immediate preloading on hub-b.
    currentHub = 'https://hub-b.example.test';
    currentAuthFp = 'fp-b';
    mounted.rerender();
    await vi.advanceTimersByTimeAsync(50);
    expect(hubBHistoryCalls).toBeGreaterThan(0);

    // A 429 Retry-After 30s returned by warmRemoteSession on hub-b immediately blocks subsequent warms.
    clearCachedRemoteSessionEvents();
    hubB429 = true;
    const callsBeforeWarm429 = hubBHistoryCalls;
    mounted.get().warmRemoteSession('cloud-b', 'chat-b-1');
    await vi.advanceTimersByTimeAsync(30);
    expect(hubBHistoryCalls).toBeGreaterThan(callsBeforeWarm429);

    const callsAfterWarm429 = hubBHistoryCalls;
    mounted.get().warmRemoteSession('cloud-b', 'chat-b-2');
    await vi.advanceTimersByTimeAsync(300);
    expect(hubBHistoryCalls).toBe(callsAfterWarm429);

    mounted.unmount();
  });
});
