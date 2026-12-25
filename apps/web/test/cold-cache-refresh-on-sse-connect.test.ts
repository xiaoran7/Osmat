/**
 * Behavioral regression tests for cold-start `fromCache` lifecycle in `useAgentHubStore`:
 * - SSE `connected` arriving before `/v3/remote/sessions` resolves must NOT prematurely clear
 *   `fromCache`, so an unchanged live snapshot still refreshes `cachedAt` via `writeCache` and
 *   unverified cached runners do not trigger preloader/title requests early.
 * - `resolveInitialStreamAfterCursor` retains non-zero cursors and `sanitizeColdCachedSessions`
 *   retains live `running` state across subsequent cold starts within TTL.
 * - `deriveGatewayPhase` remains `'live'` when `streamState === 'connected'` even while `fromCache` is true.
 * - Transient initial snapshot failures followed by SSE `onResync` still converge cleanly without
 *   blocking incoming active-session SSE frames.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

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

const streamSpy = vi.hoisted(() => ({
  afterCursors: [] as number[],
  onStatus: null as ((state: 'connected' | 'disconnected') => void) | null,
  onResync: null as (() => void) | null,
  onRawFrames: null as ((frames: Array<Record<string, unknown>>) => void) | null,
}));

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
    subscribeRemoteStream: (
      after: number,
      _onEvent: (env: Record<string, unknown>) => void,
      onStatus: (state: 'connected' | 'disconnected') => void,
      onResync: () => void,
      _onBindings: unknown,
      _onReady: unknown,
      onRawFrames: (frames: Array<Record<string, unknown>>) => void,
    ) => {
      streamSpy.afterCursors.push(after);
      streamSpy.onStatus = onStatus;
      streamSpy.onResync = onResync;
      streamSpy.onRawFrames = onRawFrames;
      return () => {
        if (streamSpy.onStatus === onStatus) streamSpy.onStatus = null;
        if (streamSpy.onResync === onResync) streamSpy.onResync = null;
        if (streamSpy.onRawFrames === onRawFrames) streamSpy.onRawFrames = null;
      };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { useAgentHubStore } from '../src/state/useAgentHubStore';
import {
  deriveGatewayPhase,
  readCachedAgentHubSnapshot,
  writeCachedAgentHubSnapshot,
} from '../src/state/agentHubFsm';
import {
  resolveInitialStreamAfterCursor,
  sanitizeColdCachedSessions,
} from '../src/state/agentHubDiff';
import { computeAgentHubEndpoint } from '../src/state/useAgentHubEndpoint';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';

const BASE_SETTINGS = {
  agentHubBaseUrl: 'https://hub.example.test',
  hasAgentHubAuth: true,
};

function setupBrowserGlobals() {
  const ls = new Map<string, string>();
  const mockWin = {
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
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v); },
      removeItem: (k: string) => { ls.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    cancelAnimationFrame: vi.fn(),
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
  return ls;
}

function makeUnchangedSnapshotPayload(cursor = 500) {
  return {
    configured: true,
    cursor,
    runners: [{
      id: 'pc',
      device_name: 'PC',
      online: true,
      host_generation: 'gen-1',
      workspaces: ['ws-1'],
      workspace_labels: { 'ws-1': 'Repo' },
      candidates: [],
    }],
    sessions: [{
      runner_id: 'pc',
      title: 'Running Session',
      agent: 'codex',
      binding: {
        hub_session_id: 'hub-1',
        workspace_path: 'ws-1',
        host_generation: 'gen-1',
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'turn-1',
      },
    }],
  };
}

function seedColdCache(cachedAt: number, cursor = 500) {
  const runner: RemoteRunnerInfo = {
    id: 'pc',
    deviceName: 'PC',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['ws-1'],
    workspaceLabels: { 'ws-1': 'Repo' },
    candidates: [],
    hasFullDiscovery: false,
  };
  const session: RemoteSessionInfo = {
    hubSessionId: 'hub-1',
    runnerId: 'pc',
    title: 'Running Session',
    agent: 'codex',
    workspacePath: 'ws-1',
    hostGeneration: 'gen-1',
    online: true,
    executionState: 'running',
    controlConnected: true,
    currentTurnId: 'turn-1',
  };
  writeCachedAgentHubSnapshot({
    endpoint: computeAgentHubEndpoint(BASE_SETTINGS, { enabled: false }),
    cachedAt,
    configured: true,
    cursor,
    runners: [runner],
    sessions: [session],
  });
}

describe('useAgentHubStore cold-cache refresh when SSE connects before live snapshot', () => {
  afterEach(() => {
    reactHarness.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    streamSpy.afterCursors = [];
    streamSpy.onStatus = null;
    streamSpy.onResync = null;
    streamSpy.onRawFrames = null;
    preloaderSpy.update.mockClear();
    preloaderSpy.clear.mockClear();
    preloaderSpy.resync.mockClear();
    preloaderSpy.accept.mockClear();
  });

  it('keeps fromCache true on SSE connect until an unchanged live snapshot commits and refreshes cachedAt', async () => {
    const t0 = 1_760_000_000_000;
    const staleCachedAt = t0 - 20_000;
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    setupBrowserGlobals();
    seedColdCache(staleCachedAt, 500);

    let resolveSnapshot!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        return Promise.resolve(Response.json({ binding: null, cursor: 500, events: [], commands: [] }));
      }
      if (url.includes('/v3/remote/sessions')) {
        return new Promise<Response>((resolve) => { resolveSnapshot = resolve; });
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      ...BASE_SETTINGS,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    expect(mounted.get().fromCache).toBe(true);
    expect(streamSpy.afterCursors).toEqual([500]);
    expect(preloaderSpy.update).not.toHaveBeenCalled();

    // SSE stream opens BEFORE /v3/remote/sessions resolves.
    streamSpy.onStatus?.('connected');
    await vi.waitFor(() => {
      expect(mounted.get().streamState).toBe('connected');
    });

    // Online indicator transitions to 'live', but fromCache stays true until the live snapshot commits.
    expect(mounted.get().gatewayPhase).toBe('live');
    expect(mounted.get().fromCache).toBe(true);
    expect(preloaderSpy.update).not.toHaveBeenCalled();

    // Active-session SSE frames are still ingested while fromCache is true.
    streamSpy.onRawFrames?.([{
      id: '501',
      event: 'remote',
      data: JSON.stringify({
        cursor: 501,
        runner_id: 'pc',
        payload: {
          type: 'event',
          event: {
            kind: 'item/completed',
            hub_session_id: 'hub-1',
            raw: { params: { turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', text: 'live delta' } } },
          },
        },
      }),
    }]);
    await vi.waitFor(() => {
      expect(mounted.get().activeItems.some((item) => item.text === 'live delta')).toBe(true);
    });

    // Now the live /v3/remote/sessions snapshot resolves with unchanged runners, sessions, and cursor.
    resolveSnapshot(Response.json(makeUnchangedSnapshotPayload(500)));
    await vi.waitFor(() => {
      expect(mounted.get().fromCache).toBe(false);
    });

    expect(mounted.get().lastSyncedAt).toBe(t0);
    expect(preloaderSpy.update).toHaveBeenCalled();

    const persisted = readCachedAgentHubSnapshot();
    expect(persisted?.cachedAt).toBe(t0);
    expect(persisted?.cursor).toBe(500);
  });

  it('retains non-zero cursor and live running status across subsequent cold starts (N=50 cycles)', async () => {
    let now = 1_760_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    setupBrowserGlobals();
    seedColdCache(now - 20_000, 500);

    let cursorResets = 0;
    let strippedRunningBadges = 0;

    for (let i = 0; i < 50; i += 1) {
      let resolveSnapshot!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes('/v3/remote/sessions')) {
          return new Promise<Response>((resolve) => { resolveSnapshot = resolve; });
        }
        return Promise.resolve(Response.json({ ok: true }));
      }));

      streamSpy.afterCursors = [];
      const mounted = reactHarness.mount(() => useAgentHubStore({
        ...BASE_SETTINGS,
        onToast: vi.fn(),
      }));

      // SSE connects before unchanged live snapshot resolves.
      streamSpy.onStatus?.('connected');
      await vi.waitFor(() => {
        expect(mounted.get().streamState).toBe('connected');
      }, { interval: 5 });

      resolveSnapshot(Response.json(makeUnchangedSnapshotPayload(500)));
      await vi.waitFor(() => {
        expect(mounted.get().fromCache).toBe(false);
      }, { interval: 5 });

      mounted.unmount();

      const persisted = readCachedAgentHubSnapshot();
      expect(persisted).not.toBeNull();
      // Next cold start 15s after live snapshot (35s after previous stale timestamp if not refreshed).
      const nextCursor = resolveInitialStreamAfterCursor(persisted!.cachedAt, persisted!.cursor, now + 15_000);
      if (nextCursor === 0) cursorResets += 1;

      // Live running badge check 45s after live snapshot (65s after previous stale timestamp if not refreshed).
      const sanitized = sanitizeColdCachedSessions(persisted!.cachedAt, persisted!.sessions, now + 45_000);
      if (sanitized[0]?.executionState !== 'running') strippedRunningBadges += 1;

      now += 15_000;
    }

    expect(cursorResets).toBe(0);
    expect(strippedRunningBadges).toBe(0);
  });

  it('keeps deriveGatewayPhase live when streamState is connected regardless of fromCache', () => {
    expect(deriveGatewayPhase({
      configured: true,
      browserOnline: true,
      loading: false,
      error: '',
      streamState: 'connected',
      hasCachedData: true,
    })).toBe('live');

    expect(deriveGatewayPhase({
      configured: true,
      browserOnline: true,
      loading: true,
      error: '',
      streamState: 'connected',
      hasCachedData: true,
    })).toBe('live');
  });

  it('converges fromCache and clears error via SSE onResync after a transient initial snapshot failure', async () => {
    let now = 1_760_000_000_000;
    const staleCachedAt = now - 20_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    setupBrowserGlobals();
    seedColdCache(staleCachedAt, 500);

    let snapshotAttempt = 0;
    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        snapshotAttempt += 1;
        if (snapshotAttempt === 1) {
          return Promise.resolve(Response.json({ error: 'gateway_timeout' }, { status: 503 }));
        }
        return Promise.resolve(Response.json(makeUnchangedSnapshotPayload(500)));
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      ...BASE_SETTINGS,
      onToast: vi.fn(),
    }));

    streamSpy.onStatus?.('connected');
    await vi.waitFor(() => {
      expect(snapshotAttempt).toBe(1);
      expect(mounted.get().error).not.toBe('');
    });

    // Failed initial snapshot retains cached rows as offline for UI,
    // but MUST NOT clear fromCache or refresh cachedAt / lastSyncedAt.
    expect(mounted.get().fromCache).toBe(true);
    expect(mounted.get().snapshotPartial).toBe(true);
    expect(mounted.get().lastSyncedAt).toBe(staleCachedAt);
    expect(mounted.get().sessions[0]?.online).toBe(false);
    expect(mounted.get().sessions[0]?.executionState).toBe('idle');
    expect(preloaderSpy.update).not.toHaveBeenCalled();

    const persistedAfterFailure = readCachedAgentHubSnapshot();
    expect(persistedAfterFailure?.cachedAt).toBe(staleCachedAt);
    expect(persistedAfterFailure?.cursor).toBe(500);
    // 15s later (35s after staleCachedAt), cursor must expire rather than getting fake freshness.
    expect(resolveInitialStreamAfterCursor(persistedAfterFailure!.cachedAt, persistedAfterFailure!.cursor, now + 15_000)).toBe(0);

    now += 5_000;
    streamSpy.onResync?.();
    await vi.waitFor(() => {
      expect(snapshotAttempt).toBe(2);
      expect(mounted.get().error).toBe('');
      expect(mounted.get().fromCache).toBe(false);
    });

    expect(mounted.get().gatewayPhase).toBe('live');
    expect(mounted.get().snapshotPartial).toBe(false);
    expect(mounted.get().lastSyncedAt).toBe(now);
    const persistedAfterRecovery = readCachedAgentHubSnapshot();
    expect(persistedAfterRecovery?.cachedAt).toBe(now);
    expect(persistedAfterRecovery?.cursor).toBe(500);
  });

  it('keeps local-direct and offline UI visible on gateway_unavailable without clearing fromCache or refreshing global cache', async () => {
    const t0 = 1_760_000_000_000;
    const staleCachedAt = t0 - 20_000;
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    setupBrowserGlobals();
    seedColdCache(staleCachedAt, 500);

    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        return Promise.resolve(Response.json({
          configured: true,
          cursor: 0,
          gateway_unavailable: true,
          gateway_status: 503,
          gateway_error: 'upstream_down',
          runners: [{
            id: 'local-pc',
            device_name: 'Local PC',
            online: true,
            local_direct: true,
            host_generation: 'gen-local',
            workspaces: ['ws-local'],
            workspace_labels: { 'ws-local': 'Local' },
            candidates: [],
          }],
          sessions: [{
            runner_id: 'local-pc',
            title: 'Local Session',
            agent: 'codex',
            binding: {
              hub_session_id: 'local-1',
              workspace_path: 'ws-local',
              host_generation: 'gen-local',
              execution_state: 'idle',
              control_connected: true,
            },
          }],
        }));
      }
      if (url.includes('/v3/remote/runners/local-pc/hello')) {
        return Promise.resolve(Response.json({
          ok: true,
          runner: {
            id: 'local-pc',
            device_name: 'Local PC',
            online: true,
            local_direct: true,
            host_generation: 'gen-local',
            workspaces: ['ws-local'],
            workspace_labels: { 'ws-local': 'Local' },
            candidates: [],
            models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'codex' }],
          },
        }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      ...BASE_SETTINGS,
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(mounted.get().error).toContain('503');
      expect(mounted.get().sessions.some((s) => s.hubSessionId === 'local-1' && s.online)).toBe(true);
    });

    // Local-direct session is online and retained remote session is marked offline in UI.
    const remoteSession = mounted.get().sessions.find((s) => s.hubSessionId === 'hub-1');
    expect(remoteSession?.online).toBe(false);
    expect(remoteSession?.executionState).toBe('idle');

    // Global cache freshness and fromCache remain unverified until a complete live snapshot succeeds.
    expect(mounted.get().fromCache).toBe(true);
    expect(mounted.get().snapshotPartial).toBe(true);
    expect(mounted.get().lastSyncedAt).toBe(staleCachedAt);
    expect(preloaderSpy.update).not.toHaveBeenCalled();

    const persisted = readCachedAgentHubSnapshot();
    expect(persisted?.cachedAt).toBe(staleCachedAt);
    expect(persisted?.cursor).toBe(500);
  });

  it('does not clear fromCache or refresh cachedAt on partial/truncated snapshots', async () => {
    const t0 = 1_760_000_000_000;
    const staleCachedAt = t0 - 20_000;
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    setupBrowserGlobals();
    seedColdCache(staleCachedAt, 500);

    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/sessions')) {
        return Promise.resolve(Response.json({
          ...makeUnchangedSnapshotPayload(500),
          has_more: true,
        }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      ...BASE_SETTINGS,
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(mounted.get().loading).toBe(false);
      expect(mounted.get().snapshotPartial).toBe(true);
    });

    expect(mounted.get().fromCache).toBe(true);
    expect(mounted.get().lastSyncedAt).toBe(staleCachedAt);
    expect(readCachedAgentHubSnapshot()?.cachedAt).toBe(staleCachedAt);
  });
});
