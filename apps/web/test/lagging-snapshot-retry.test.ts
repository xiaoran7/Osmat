/**
 * Behavioral regression tests for rejected lagging history snapshots:
 * - Command reconciliation continues when a lagging snapshot is rejected (`merged === null`).
 * - Gap-reconcile (`result.reconcile` while stream connected) reschedules `pendingRefresh`.
 * - Bounded `pending-hist` retry is scheduled and resets once a caught-up snapshot arrives.
 * - Retry exhaustion preserves visible live SSE transcript without entering `historyFailed`.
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

import type { RemoteCommandRecord, RemoteEventEnvelope, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveLoadedHistoryRetry } from '../src/state/agentHubHistory';
import { clearCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'desk-1';
const HUB_ID = 'hub-lagging-snap';
const WORKSPACE = 'ws-lagging-snap';
const TARGET_KEY = `${RUNNER_ID}::${HUB_ID}`;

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

function makeSnapshotEvent(cursor: number, items: Array<Record<string, unknown>>): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_ID,
        raw: { params: { items } },
      },
    },
  };
}

function makeLiveDeltaEvent(cursor: number, text: string, turnId = 'turn-2'): RemoteEventEnvelope {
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
            item: { type: 'agentMessage', id: `msg-${cursor}`, text, phase: 'final_answer' },
          },
        },
      },
    },
  };
}

function toRawSseFrame(envelope: RemoteEventEnvelope) {
  return { event: 'remote', id: String(envelope.cursor), data: JSON.stringify(envelope) };
}

function makePendingCommand(commandId: string, prompt: string): RemoteCommandRecord {
  return {
    command: {
      client_cmd_id: commandId,
      hub_session_id: HUB_ID,
      command: { action: 'send_prompt', text: prompt },
    },
    receipt: null,
  } as unknown as RemoteCommandRecord;
}

function makeSessionDetail(cursor: number, commands: RemoteCommandRecord[], currentTurnId: string | null = null) {
  return {
    provider: 'codex',
    cursor,
    replay_epoch: 'epoch-1',
    commands,
    resume: { transcript: cursor, approvals: null },
    binding: {
      hub_session_id: HUB_ID,
      provider_session_id: 'codex-thread-lag',
      execution_state: currentTurnId ? 'running' : 'idle',
      current_turn_id: currentTurnId,
      control_connected: true,
      workspace_path: WORKSPACE,
      host_generation: 'gen-1',
    },
  };
}

function makeSessionsSnapshot(cursor: number) {
  return {
    cursor,
    runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1', workspaces: [WORKSPACE], candidates: [] }],
    sessions: [{
      runner_id: RUNNER_ID,
      hub_session_id: HUB_ID,
      provider: 'codex',
      online: true,
      binding: {
        provider_session_id: 'codex-thread-lag',
        execution_state: 'idle',
        control_connected: true,
        workspace_path: WORKSPACE,
        host_generation: 'gen-1',
      },
    }],
  };
}

function renderStore() {
  hookState.beginRender();
  return useAgentHubStore({
    agentHubBaseUrl: 'https://hub.test',
    hasAgentHubAuth: true,
    initialTarget: { runnerId: RUNNER_ID, hubSessionId: HUB_ID },
    onToast: () => {},
  });
}

describe('resolveLoadedHistoryRetry with snapshotRejected', () => {
  const session: RemoteSessionInfo = {
    runnerId: RUNNER_ID,
    hubSessionId: HUB_ID,
    providerSessionId: 'codex-thread-lag',
    agent: 'codex',
    online: true,
    controlConnected: true,
    hostGeneration: 'gen-1',
    workspacePath: WORKSPACE,
    executionState: 'idle',
    currentTurnId: null,
    lastActivityAtMs: 1_000,
    title: 'Lagging session',
  };
  const liveEvents = [
    makeSnapshotEvent(10, [{ kind: 'message', role: 'assistant', text: 'Turn 1', turn_id: 'turn-1' }]),
    makeLiveDeltaEvent(12, 'Live SSE delta'),
  ];
  const detail = { binding: { provider_session_id: 'codex-thread-lag', execution_state: 'idle' } };

  it('schedules bounded retries when snapshotRejected is true without setting loading outcome', () => {
    const first = resolveLoadedHistoryRetry({ key: '', count: 0 }, TARGET_KEY, detail, [], session, liveEvents, true);
    expect(first).toEqual({ retry: { next: { key: TARGET_KEY, count: 1 }, delayMs: 900 }, outcome: undefined });

    const second = resolveLoadedHistoryRetry({ key: TARGET_KEY, count: 1 }, TARGET_KEY, detail, [], session, liveEvents, true);
    expect(second).toEqual({ retry: { next: { key: TARGET_KEY, count: 2 }, delayMs: 1_500 }, outcome: undefined });
  });

  it('returns empty decision on exhaustion for snapshotRejected without awaitingInitialSnapshot so live SSE stays visible', () => {
    const exhausted = resolveLoadedHistoryRetry({ key: TARGET_KEY, count: 5 }, TARGET_KEY, detail, [], session, liveEvents, true);
    expect(exhausted).toEqual({});
  });

  it('resets pending retry state once a later snapshot catches up and no pending commands remain', () => {
    const caughtUp = resolveLoadedHistoryRetry({ key: TARGET_KEY, count: 2 }, TARGET_KEY, detail, [], session, liveEvents, false);
    expect(caughtUp).toEqual({ reset: true });
  });
});

describe('useAgentHubStore rejected lagging snapshot recovery', () => {
  let onStreamState: ((state: 'connected' | 'disconnected') => void) | undefined;
  let onRawFrames: ((frames: Array<{ event?: string; id?: string; data: string }>) => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T12:00:00Z'));
    resetHooks();
    clearCachedRemoteSessionEvents();
    installBrowserStubs();
    onStreamState = undefined;
    onRawFrames = undefined;
    mockSubscribeRemoteStream.mockReset();
    mockSubscribeRemoteStream.mockImplementation((...args: unknown[]) => {
      onStreamState = args[2] as typeof onStreamState;
      onRawFrames = args[6] as typeof onRawFrames;
      return () => {};
    });
  });

  afterEach(() => {
    hookState.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearCachedRemoteSessionEvents();
  });

  it('reconciles commands, schedules bounded retry on lagging snapshot rejection, and converges when snapshot catches up', async () => {
    let eventFetchCount = 0;
    const acceptedCmd = {
      command: {
        client_cmd_id: 'cmd-accepted-turn2',
        hub_session_id: HUB_ID,
        command: { action: 'send_prompt', text: 'Reconciled turn-2 prompt' },
      },
      receipt: { status: 'accepted', result: { turn: { id: 'turn-2' } } },
    } as unknown as RemoteCommandRecord;
    const pendingCmd = makePendingCommand('cmd-pending-1', 'Follow-up question');
    const laggingItems = [{ kind: 'message', role: 'assistant', text: 'Turn 1', turn_id: 'turn-1' }];
    const caughtUpItems = [
      ...laggingItems,
      { kind: 'message', role: 'user', text: 'Reconciled turn-2 prompt', turn_id: 'turn-2' },
      { kind: 'message', role: 'assistant', text: 'Live SSE reply', phase: 'final_answer', turn_id: 'turn-2' },
    ];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        // Attempt 1: initial history; Attempt 2: lagging snapshot with accepted + unreceipted commands; Attempt 3: caught-up snapshot
        const commands = eventFetchCount >= 1 && eventFetchCount < 2 ? [acceptedCmd, pendingCmd] : [];
        const cursor = eventFetchCount < 1 ? 10 : eventFetchCount < 2 ? 15 : 18;
        const turnId = eventFetchCount >= 1 && eventFetchCount < 2 ? 'turn-2' : null;
        return Response.json(makeSessionDetail(cursor, commands, turnId));
      }
      if (url.pathname.includes('/events')) {
        eventFetchCount += 1;
        if (eventFetchCount === 1) {
          return Response.json({ cursor: 10, has_more: false, events: [makeSnapshotEvent(10, laggingItems)] });
        }
        if (eventFetchCount === 2) {
          // Lagging cursor-15 snapshot missing cursor-12 live SSE delta -> rejected by reconcileHistoryRefresh
          return Response.json({ cursor: 15, has_more: false, events: [makeSnapshotEvent(15, laggingItems)] });
        }
        return Response.json({ cursor: 18, has_more: false, events: [makeSnapshotEvent(18, caughtUpItems)] });
      }
      return Response.json(makeSessionsSnapshot(10));
    }));

    let store = renderStore();
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore();
    expect(eventFetchCount).toBe(1);
    expect(store.activeItems.map(i => i.text)).toEqual(['Turn 1']);

    // Connect SSE stream and push newer live delta at cursor 12.
    onStreamState?.('connected');
    onRawFrames?.([toRawSseFrame(makeLiveDeltaEvent(12, 'Live SSE reply'))]);
    await vi.advanceTimersByTimeAsync(50);
    store = renderStore();
    expect(store.activeItems.map(i => i.text)).toEqual(['Turn 1', 'Live SSE reply']);

    // Trigger a refresh that returns the lagging cursor-15 snapshot + commands.
    void store.refreshActiveHistory(false, { background: true });
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore();
    expect(eventFetchCount).toBe(2);
    // Live SSE transcript stays intact; detail.commands was reconciled despite rejected snapshot.
    expect(store.activeItems.map(i => i.text)).toEqual(['Reconciled turn-2 prompt', 'Turn 1', 'Live SSE reply']);
    expect(store.historyFailed).toBe(false);

    // Bounded pending-hist retry #1 must fire at ~900ms (well before the 20s poll) and converge.
    await vi.advanceTimersByTimeAsync(950);
    store = renderStore();
    expect(eventFetchCount).toBe(3);
    expect(store.activeItems.map(i => i.text)).toEqual(['Turn 1', 'Reconciled turn-2 prompt', 'Live SSE reply']);
    expect(store.historyFailed).toBe(false);

    // Once converged and reset, no further pending-hist retries fire in the next 5 seconds.
    await vi.advanceTimersByTimeAsync(5_000);
    store = renderStore();
    expect(eventFetchCount).toBe(3);
  });

  it('reschedules pendingRefresh when a local reconcile snapshot is rejected while stream is connected', async () => {
    let localReads = 0;
    let gatewayReads = 0;
    const laggingItems = [{ kind: 'message', role: 'assistant', text: 'Turn 1', turn_id: 'turn-1' }];
    const caughtUpItems = [
      ...laggingItems,
      { kind: 'message', role: 'assistant', text: 'Live SSE delta', turn_id: 'turn-2' },
    ];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeSessionDetail(gatewayReads < 1 ? 10 : 18, []));
      }
      if (url.pathname.includes('/events')) {
        if (url.searchParams.get('osmat_snapshot') === '1') {
          localReads += 1;
          // Local direct preview snapshot returns result.reconcile = true for gatewayHistory sessions,
          // and lags behind the cursor-12 live SSE delta -> rejected (merged = null).
          return Response.json({ local_direct: true, events: [makeSnapshotEvent(0, laggingItems)] });
        }
        gatewayReads += 1;
        if (gatewayReads === 1) {
          return Response.json({ cursor: 10, has_more: false, events: [makeSnapshotEvent(10, laggingItems)] });
        }
        return Response.json({ cursor: 18, has_more: false, events: [makeSnapshotEvent(18, caughtUpItems)] });
      }
      return Response.json({
        cursor: 10,
        runners: [{ runner_id: RUNNER_ID, online: true, local_direct: true, host_generation: 'gen-1', workspaces: [WORKSPACE], candidates: [] }],
        sessions: [{
          runner_id: RUNNER_ID,
          hub_session_id: HUB_ID,
          provider: 'codex',
          online: true,
          gateway_history: true,
          binding: {
            provider_session_id: 'codex-thread-lag',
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
    expect(gatewayReads).toBe(1);

    onStreamState?.('connected');
    onRawFrames?.([toRawSseFrame(makeLiveDeltaEvent(12, 'Live SSE delta'))]);
    await vi.advanceTimersByTimeAsync(16_000);
    store = renderStore();

    // Trigger preferLocal refresh -> local snapshot has result.reconcile = true and is rejected;
    // pendingRefresh must immediately reschedule the gateway follow-up refresh.
    const gatewayBefore = gatewayReads;
    void store.refreshActiveHistory(false, { background: true, preferLocal: true });
    await vi.advanceTimersByTimeAsync(50);
    store = renderStore();
    expect(localReads).toBe(1);
    expect(gatewayReads).toBeGreaterThan(gatewayBefore);
    expect(store.activeItems.map(i => i.text)).toEqual(['Turn 1', 'Live SSE delta']);
    expect(store.historyFailed).toBe(false);
  });

  it('caps lagging snapshot retries at 5 attempts and preserves visible live SSE transcript without entering historyFailed', async () => {
    let eventFetchCount = 0;
    const laggingItems = [{ kind: 'message', role: 'assistant', text: 'Turn 1', turn_id: 'turn-1' }];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes('/sessions/') && url.pathname.endsWith(`/${HUB_ID}`)) {
        return Response.json(makeSessionDetail(eventFetchCount < 1 ? 10 : 15, []));
      }
      if (url.pathname.includes('/events')) {
        eventFetchCount += 1;
        const cursor = eventFetchCount === 1 ? 10 : 15;
        return Response.json({ cursor, has_more: false, events: [makeSnapshotEvent(cursor, laggingItems)] });
      }
      return Response.json(makeSessionsSnapshot(10));
    }));

    let store = renderStore();
    await vi.advanceTimersByTimeAsync(10);
    store = renderStore();
    expect(eventFetchCount).toBe(1);

    onStreamState?.('connected');
    onRawFrames?.([toRawSseFrame(makeLiveDeltaEvent(12, 'Live SSE kept alive'))]);
    await vi.advanceTimersByTimeAsync(50);
    store = renderStore();

    // Trigger lagging refresh -> schedules retry #1 (900ms), then #2..#5 (1500ms each), then stops.
    void store.refreshActiveHistory(false, { background: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(eventFetchCount).toBe(2);

    // Advance through all 5 retries (900 + 4 * 1500 = 6900ms) plus buffer (still < 20s poll interval).
    await vi.advanceTimersByTimeAsync(10_000);
    store = renderStore();
    expect(eventFetchCount).toBe(7); // 1 initial + 1 rejected + 5 bounded retries
    expect(store.historyFailed).toBe(false);
    expect(store.loadingHistory).toBe(false);
    expect(store.activeItems.map(i => i.text)).toEqual(['Turn 1', 'Live SSE kept alive']);
  });
});
