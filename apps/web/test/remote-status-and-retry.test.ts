/**
 * Regression tests for normalized currentTurnId guards, terminal state parsing,
 * loading-state retention during history retries, and store lifecycle guards.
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
    mockSubscribeRemoteStream: vi.fn((..._args: unknown[]) => () => {}),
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

import {
  fetchRemoteSessionsSnapshot,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import {
  enrichSessionsWithRunners,
  isTerminalExecutionState,
  preserveFinishedCodexTurn,
} from '../src/lib/agenthubSessionTree';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { hasLoadedHistory, resolveBackgroundHistoryGate, resolveFailedHistoryRetry } from '../src/state/agentHubHistory';
import {
  clearCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'desk-1';
const HUB_ID = 'hub-retry-guard';
const WORKSPACE = 'ws-test-guard';

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: RUNNER_ID,
    hubSessionId: HUB_ID,
    providerSessionId: 'codex-thread-1',
    agent: 'codex',
    online: true,
    controlConnected: true,
    hostGeneration: 'gen-1',
    workspacePath: WORKSPACE,
    executionState: 'completed',
    currentTurnId: null,
    lastActivityAtMs: 1_000,
    title: 'Guard session',
    ...overrides,
  };
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: RUNNER_ID,
    online: true,
    hostGeneration: 'gen-1',
    universalPreview: true,
    hasFullDiscovery: true,
    workspaces: [WORKSPACE],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: 'codex-thread-1',
        workspacePath: WORKSPACE,
        title: 'Guard session',
        executionState: 'idle',
        desktopActive: false,
        lastActivityAtMs: 1_000,
      },
    ],
    ...overrides,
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

function renderStore(opts: {
  agentHubBaseUrl?: string;
  initialTarget?: { runnerId: string; hubSessionId: string } | null;
} = {}) {
  hookState.beginRender();
  return useAgentHubStore({
    agentHubBaseUrl: opts.agentHubBaseUrl ?? 'https://hub.test',
    hasAgentHubAuth: true,
    initialTarget: opts.initialTarget === undefined ? { runnerId: RUNNER_ID, hubSessionId: HUB_ID } : opts.initialTarget,
    onToast: () => {},
  });
}

describe('currentTurnId normalization and terminal execution state guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes omitted binding.current_turn_id to null while preserving active turn IDs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      cursor: 12,
      runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1', workspaces: [WORKSPACE] }],
      sessions: [
        {
          runner_id: RUNNER_ID,
          hub_session_id: 'hub-omitted',
          provider: 'codex',
          online: true,
          binding: {
            provider_session_id: 'p-omitted',
            execution_state: 'completed',
            control_connected: true,
            host_generation: 'gen-1',
            workspace_path: WORKSPACE,
          },
        },
        {
          runner_id: RUNNER_ID,
          hub_session_id: 'hub-active',
          provider: 'codex',
          online: true,
          binding: {
            provider_session_id: 'p-active',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-live-1',
            host_generation: 'gen-1',
            workspace_path: WORKSPACE,
          },
        },
        {
          runner_id: RUNNER_ID,
          hub_session_id: 'hub-null',
          provider: 'codex',
          online: true,
          binding: {
            provider_session_id: 'p-null',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
            host_generation: 'gen-1',
            workspace_path: WORKSPACE,
          },
        },
      ],
    })));

    const snap = await fetchRemoteSessionsSnapshot();
    expect(snap.configured).toBe(true);
    expect(snap.sessions.find(s => s.hubSessionId === 'hub-omitted')?.currentTurnId).toBeNull();
    expect(snap.sessions.find(s => s.hubSessionId === 'hub-active')?.currentTurnId).toBe('turn-live-1');
    expect(snap.sessions.find(s => s.hubSessionId === 'hub-null')?.currentTurnId).toBeNull();
  });

  it('matches terminal execution states case-insensitively with surrounding whitespace', () => {
    expect(isTerminalExecutionState('completed')).toBe(true);
    expect(isTerminalExecutionState(' COMPLETED ')).toBe(true);
    expect(isTerminalExecutionState('\tFailed\n')).toBe(true);
    expect(isTerminalExecutionState('CANCELLED')).toBe(true);
    expect(isTerminalExecutionState('  Done  ')).toBe(true);
    expect(isTerminalExecutionState('running')).toBe(false);
    expect(isTerminalExecutionState('idle')).toBe(false);
    expect(isTerminalExecutionState('')).toBe(false);
    expect(isTerminalExecutionState(undefined)).toBe(false);
  });

  it('preserves finished codex turns across undefined/null currentTurnId without suppressing active turns', () => {
    const prev = makeSession({ executionState: ' COMPLETED ', currentTurnId: undefined, bindingStateAtMs: 900 });
    const staleRunning = makeSession({ executionState: 'running', currentTurnId: undefined, bindingStateAtMs: 950 });

    const preserved = preserveFinishedCodexTurn(prev, staleRunning);
    expect(preserved.executionState).toBe(' COMPLETED ');
    expect(preserved.bindingStateAtMs).toBe(900);

    const stabilized = stabilizeSessions([prev], [staleRunning]);
    expect(stabilized[0]?.executionState).toBe(' COMPLETED ');

    const activeIncoming = makeSession({ executionState: 'running', currentTurnId: 'turn-42', bindingStateAtMs: 1_200 });
    expect(preserveFinishedCodexTurn(prev, activeIncoming).executionState).toBe('running');
    expect(preserveFinishedCodexTurn(prev, activeIncoming).currentTurnId).toBe('turn-42');
  });

  it('settles finishedControlledTurn and idlePreview when currentTurnId is undefined while preserving active turns', () => {
    const runner = makeRunner();

    const finishedControlled = makeSession({
      controlConnected: true,
      executionState: 'running',
      currentTurnId: undefined,
      lastActivityAtMs: 1_000,
    });
    const [settledControlled] = enrichSessionsWithRunners([finishedControlled], [runner]);
    expect(settledControlled?.executionState).toBe('idle');
    expect(settledControlled?.currentTurnId).toBeNull();

    const unknownIdlePreview = makeSession({
      controlConnected: false,
      executionState: 'unknown',
      currentTurnId: undefined,
      desktopActive: false,
      lastActivityAtMs: 1_000,
    });
    const [settledPreview] = enrichSessionsWithRunners([unknownIdlePreview], [runner]);
    expect(settledPreview?.executionState).toBe('idle');
    expect(settledPreview?.currentTurnId).toBeNull();

    const liveActive = makeSession({
      controlConnected: true,
      executionState: 'running',
      currentTurnId: 'turn-live-99',
      lastActivityAtMs: 1_000,
    });
    const [keptLive] = enrichSessionsWithRunners([liveActive], [runner]);
    expect(keptLive?.executionState).toBe('running');
    expect(keptLive?.currentTurnId).toBe('turn-live-99');
  });
});

describe('resolveFailedHistoryRetry and useAgentHubStore lifecycle guards', () => {
  it('resolveBackgroundHistoryGate blocks cloud background polls while preserving pure-local and manual forceFull reads', () => {
    const runners = [{ id: 'local-1', localDirect: true }, { id: 'cloud-1', localDirect: false }];
    const sessions = [
      { runnerId: 'local-1', hubSessionId: 's-local', providerSessionId: 'prov-local' },
      { runnerId: 'cloud-1', hubSessionId: 's-cloud', providerSessionId: 'prov-cloud' },
    ];
    expect(resolveBackgroundHistoryGate({
      background: true, forceFull: false, authPaused: true, rateLimited: false,
      target: { runnerId: 'cloud-1', hubSessionId: 's-cloud' }, runners, sessions,
    })).toEqual({ blocked: true, localOnly: false });
    expect(resolveBackgroundHistoryGate({
      background: true, forceFull: false, authPaused: true, rateLimited: false,
      target: { runnerId: 'local-1', hubSessionId: 's-local' }, runners, sessions,
    })).toEqual({ blocked: false, localOnly: true });
    expect(resolveBackgroundHistoryGate({
      background: true, forceFull: true, authPaused: true, rateLimited: true,
      target: { runnerId: 'cloud-1', hubSessionId: 's-cloud' }, runners, sessions,
    })).toEqual({ blocked: false, localOnly: false });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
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

  it('returns loading outcome on scheduled non-partial retries, omits outcome on partial retries, and fails when exhausted', () => {
    const key = `${RUNNER_ID}::${HUB_ID}`;

    // Initial failure with no partial page -> empty decision (caller keeps 'failed').
    expect(resolveFailedHistoryRetry({ key: '', count: 0 }, key, false)).toEqual({});

    // Retry already in progress without partial page -> keeps loading state while scheduling next retry.
    const nextNonPartial = resolveFailedHistoryRetry({ key, count: 1 }, key, false);
    expect(nextNonPartial.outcome).toBe('loading');
    expect(nextNonPartial.retry).toEqual({ next: { key, count: 2 }, delayMs: 1_500 });

    // Partial page already rendered -> schedules retry without overriding 'ready' outcome.
    const nextPartial = resolveFailedHistoryRetry({ key: '', count: 0 }, key, true);
    expect(nextPartial.outcome).toBeUndefined();
    expect(nextPartial.retry).toEqual({ next: { key, count: 1 }, delayMs: 900 });

    // Exhausted retries (count > 5) -> settles to 'failed' for both partial and non-partial.
    expect(resolveFailedHistoryRetry({ key, count: 5 }, key, false)).toEqual({ outcome: 'failed' });
    expect(resolveFailedHistoryRetry({ key, count: 5 }, key, true)).toEqual({ outcome: 'failed' });
  });

  it('keeps loadingHistory true across mid-retry HTTP 502 without flashing historyFailed, then recovers on next retry', async () => {
    let eventAttempt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json({
          provider: 'codex',
          cursor: 10,
          replay_epoch: 'epoch-1',
          commands: [],
          resume: { transcript: 0, approvals: null },
          binding: {
            hub_session_id: HUB_ID,
            provider_session_id: 'codex-thread-1',
            execution_state: 'idle',
            control_connected: true,
            workspace_path: WORKSPACE,
            host_generation: 'gen-1',
          },
        });
      }
      if (url.pathname.includes('/events')) {
        eventAttempt += 1;
        // Attempt 1: empty snapshot (arms retry #1 via resolveLoadedHistoryRetry)
        if (eventAttempt === 1) return Response.json({ cursor: 0, has_more: false, events: [] });
        // Attempt 2: transient HTTP 502 mid-retry (arms retry #2 via resolveFailedHistoryRetry)
        if (eventAttempt === 2) return new Response('Bad Gateway', { status: 502 });
        // Attempt 3: history arrives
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
                hub_session_id: HUB_ID,
                raw: { params: { turnId: 't-1', item: { type: 'agentMessage', id: 'm-1', text: 'Recovered reply', phase: 'final_answer' } } },
              },
            },
          }],
        });
      }
      return Response.json({
        cursor: 10,
        runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1', workspaces: [WORKSPACE], candidates: [] }],
        sessions: [{
          runner_id: RUNNER_ID,
          hub_session_id: HUB_ID,
          provider: 'codex',
          online: true,
          binding: {
            provider_session_id: 'codex-thread-1',
            execution_state: 'idle',
            control_connected: true,
            workspace_path: WORKSPACE,
            host_generation: 'gen-1',
          },
        }],
      });
    }));

    let store = renderStore();
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore();
    expect(eventAttempt).toBe(1);
    expect(store.loadingHistory).toBe(true);
    expect(store.historyFailed).toBe(false);

    // Retry #1 fires after 900ms and hits HTTP 502 -> must stay loading, never flash failed.
    await vi.advanceTimersByTimeAsync(950);
    store = renderStore();
    expect(eventAttempt).toBe(2);
    expect(store.loadingHistory).toBe(true);
    expect(store.historyFailed).toBe(false);

    // Retry #2 fires after 1500ms and succeeds.
    await vi.advanceTimersByTimeAsync(1_550);
    store = renderStore();
    expect(eventAttempt).toBe(3);
    expect(store.loadingHistory).toBe(false);
    expect(store.historyFailed).toBe(false);
    expect(store.activeItems.map(item => item.text)).toEqual(['Recovered reply']);
  });

  it('resets streamState to disconnected inside resetConnection when endpoint changes', async () => {
    let onStreamState: ((state: 'connected' | 'disconnected') => void) | undefined;
    mockSubscribeRemoteStream.mockImplementation((...args: unknown[]) => {
      onStreamState = args[2] as (state: 'connected' | 'disconnected') => void;
      return () => {};
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ cursor: 1, runners: [], sessions: [] })));

    let store = renderStore({ agentHubBaseUrl: 'https://hub-a.test', initialTarget: null });
    await vi.advanceTimersByTimeAsync(10);
    onStreamState?.('connected');
    store = renderStore({ agentHubBaseUrl: 'https://hub-a.test', initialTarget: null });
    expect(store.streamState).toBe('connected');

    // Switching endpoint triggers resetConnection() inside the endpointKey effect.
    store = renderStore({ agentHubBaseUrl: 'https://hub-b.test', initialTarget: null });
    store = renderStore({ agentHubBaseUrl: 'https://hub-b.test', initialTarget: null });
    expect(store.streamState).toBe('disconnected');
  });

  it('treats cached non-transcript events as unloaded when gating activeTarget initial refresh', async () => {
    const metadataOnlyFrame: RemoteEventEnvelope = {
      cursor: 5,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'session/meta',
          hub_session_id: HUB_ID,
          raw: { params: {} },
        },
      },
    };
    expect(hasLoadedHistory([metadataOnlyFrame])).toBe(false);
    setCachedRemoteSessionEvents(RUNNER_ID, HUB_ID, [metadataOnlyFrame], 5);

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json({
          provider: 'codex',
          cursor: 5,
          replay_epoch: 'epoch-1',
          commands: [],
          resume: { transcript: null, approvals: null },
          binding: {
            hub_session_id: HUB_ID,
            provider_session_id: 'codex-thread-1',
            execution_state: 'idle',
            control_connected: true,
            workspace_path: WORKSPACE,
            host_generation: 'gen-1',
          },
        });
      }
      if (url.pathname.includes('/events')) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return Response.json({ cursor: 5, runners: [], sessions: [] });
    }));

    let store = renderStore();
    expect(store.loadingHistory).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore();
    expect(store.loadingHistory).toBe(false);
    expect(store.historyFailed).toBe(true);
  });
});
