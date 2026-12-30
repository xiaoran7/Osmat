/**
 * Regression tests for per-session isolation of active events during rAF frame flush
 * (`flushTaggedRemoteFrames` + `useAgentHubStore` + `createRafBatcher`).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, mockSubscribeRemoteStream, resetHooks } = vi.hoisted(() => {
  type Cleanup = (() => void) | void;
  const states: Array<{ value: unknown; setter: (next: unknown) => void }> = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ value: unknown; deps: unknown[] | undefined }> = [];
  const effects: Array<{ fn: () => Cleanup; deps: unknown[] | undefined; cleanup?: Cleanup }> = [];
  const pendingEffects: Array<() => void> = [];
  let sIdx = 0;
  let rIdx = 0;
  let mIdx = 0;
  let eIdx = 0;
  let deferEffects = false;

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
      pendingEffects,
      depsChanged,
      setDeferEffects: (defer: boolean) => { deferEffects = defer; },
      isDeferEffects: () => deferEffects,
      flushEffects: () => {
        while (pendingEffects.length > 0) {
          const run = pendingEffects.shift()!;
          run();
        }
      },
      beginRender: () => { sIdx = 0; rIdx = 0; mIdx = 0; eIdx = 0; },
      nextState: () => sIdx++,
      nextRef: () => rIdx++,
      nextMemo: () => mIdx++,
      nextEffect: () => eIdx++,
      unmount: () => {
        pendingEffects.length = 0;
        for (const eff of effects) {
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = undefined;
        }
      },
    },
    mockSubscribeRemoteStream: vi.fn((..._args: unknown[]) => () => {}),
    resetHooks: () => {
      pendingEffects.length = 0;
      for (const eff of effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      states.length = 0;
      refs.length = 0;
      memos.length = 0;
      effects.length = 0;
      sIdx = 0; rIdx = 0; mIdx = 0; eIdx = 0;
      deferEffects = false;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const runEffect = (fn: () => (() => void) | void, deps?: unknown[]) => {
    const idx = hookState.nextEffect();
    const prev = hookState.effects[idx];
    if (!prev || hookState.depsChanged(prev.deps, deps)) {
      const execute = () => {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        hookState.effects[idx] = { fn, deps, cleanup };
      };
      if (hookState.isDeferEffects()) hookState.pendingEffects.push(execute);
      else execute();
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

import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo, StreamFrame } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import {
  clearCachedRemoteSessionEvents,
  flushTaggedRemoteFrames,
  peekRemoteSession,
  remoteSessionCacheKey,
  setCachedRemoteSessionEvents,
  syncActiveEventsRefs,
  type TaggedRemoteFrame,
} from '../src/state/agentHubPreload';
import { applyExplicitRemoteSelection } from '../src/state/agentHubNativeHandoff';
import { createRafBatcher } from '../src/state/ephemeralStores';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'pc';
const targetA = { runnerId: RUNNER_ID, hubSessionId: 'hub-a' };
const targetB = { runnerId: RUNNER_ID, hubSessionId: 'hub-b' };

function makeSnapshot(hubSessionId: string, cursor: number, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            items: [{ kind: 'message', role: 'assistant', id: `base-${hubSessionId}-${cursor}`, text }],
          },
        },
      },
    },
  };
}

function makeCompletedMessage(hubSessionId: string, cursor: number, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            turnId: `turn-${hubSessionId}`,
            item: { type: 'agentMessage', id: `msg-${hubSessionId}-${cursor}`, text },
          },
        },
      },
    },
  };
}

function makeRawSseFrame(ev: RemoteEventEnvelope): StreamFrame {
  return { event: 'event', id: String(ev.cursor), data: JSON.stringify(ev) };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

describe('rAF batcher per-session active-events isolation', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  const flushRaf = () => {
    const pending = rafQueue.splice(0, rafQueue.length);
    for (const entry of pending) entry.cb(performance.now());
  };

  beforeEach(() => {
    clearCachedRemoteSessionEvents();
    resetHooks();
    mockSubscribeRemoteStream.mockReset();
    mockSubscribeRemoteStream.mockImplementation(() => () => {});
    rafQueue = [];
    nextRafId = 1;
    const rafStub = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    }) as typeof requestAnimationFrame;
    const cancelRafStub = ((id: number) => {
      rafQueue = rafQueue.filter(entry => entry.id !== id);
    }) as typeof cancelAnimationFrame;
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
      requestAnimationFrame: rafStub,
      cancelAnimationFrame: cancelRafStub,
      location: { origin: 'https://osmat.test', href: 'https://osmat.test/', protocol: 'https:', port: '', hostname: 'osmat.test', pathname: '/' },
    });
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 503 })));
    globalThis.requestAnimationFrame = rafStub;
    globalThis.cancelAnimationFrame = cancelRafStub;
  });

  afterEach(() => {
    hookState.unmount();
    clearCachedRemoteSessionEvents();
    vi.unstubAllGlobals();
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  });

  it('produces zero leaked events from A when switching A -> uncached B before rAF flush', () => {
    const eventsA = [
      makeSnapshot('hub-a', 10, 'secret-A-snapshot'),
      makeCompletedMessage('hub-a', 11, 'secret-A-reply'),
    ];
    setCachedRemoteSessionEvents(targetA.runnerId, targetA.hubSessionId, eventsA, 11);

    const keyA = remoteSessionCacheKey(targetA.runnerId, targetA.hubSessionId);
    const keyB = remoteSessionCacheKey(targetB.runnerId, targetB.hubSessionId);
    const frameB = makeCompletedMessage('hub-b', 20, 'live-B-frame');

    // Simulate activeTargetRef already pointing to uncached B while activeEventsRef still holds A's events.
    const nextB = flushTaggedRemoteFrames(
      [{ ...targetB, targetKey: keyB, frame: frameB }],
      targetB,
      eventsA,
      20,
      keyA,
    );

    expect(nextB).not.toBeNull();
    expect(nextB!.map(e => e.cursor)).toEqual([20]);
    const cachedB = peekRemoteSession(targetB)!;
    expect(cachedB.events.map(e => e.cursor)).toEqual([20]);
    const foldedB = foldRemoteEvents(cachedB.events, 'hub-b').items;
    expect(foldedB.some(item => item.text?.includes('secret-A'))).toBe(false);
    expect(foldedB.some(item => item.text === 'live-B-frame')).toBe(true);
    // Session A cache remains intact.
    expect(peekRemoteSession(targetA)!.events.map(e => e.cursor)).toEqual([10, 11]);
  });

  it('also guards 4-arg flushTaggedRemoteFrames calls when activeEventsOwnerKey is omitted', () => {
    const eventsA = [makeSnapshot('hub-a', 10, 'secret-A-4arg')];
    const keyB = remoteSessionCacheKey(targetB.runnerId, targetB.hubSessionId);
    const frameB = makeCompletedMessage('hub-b', 21, 'live-B-4arg');

    const nextB = flushTaggedRemoteFrames(
      [{ ...targetB, targetKey: keyB, frame: frameB }],
      targetB,
      eventsA,
      21,
    );

    expect(nextB?.map(e => e.cursor)).toEqual([21]);
    expect(peekRemoteSession(targetB)?.events.map(e => e.cursor)).toEqual([21]);
  });

  it('preserves B cached events and appends B frame on rapid switch A -> cached B', () => {
    const eventsA = [makeSnapshot('hub-a', 10, 'secret-A-cached-switch')];
    const eventsB = [makeSnapshot('hub-b', 15, 'cached-B-snapshot')];
    setCachedRemoteSessionEvents(targetA.runnerId, targetA.hubSessionId, eventsA, 10);
    setCachedRemoteSessionEvents(targetB.runnerId, targetB.hubSessionId, eventsB, 15, {
      cursorMeta: { cursor: 15, lastPolledGlobalCursor: 100, replayEpoch: 'ep-b' },
    });

    const keyA = remoteSessionCacheKey(targetA.runnerId, targetA.hubSessionId);
    const keyB = remoteSessionCacheKey(targetB.runnerId, targetB.hubSessionId);
    const frameB = makeCompletedMessage('hub-b', 22, 'delta-B-frame');

    const nextB = flushTaggedRemoteFrames(
      [{ ...targetB, targetKey: keyB, frame: frameB }],
      targetB,
      eventsA,
      22,
      keyA,
    );

    expect(nextB?.map(e => e.cursor)).toEqual([15, 22]);
    const cachedB = peekRemoteSession(targetB)!;
    expect(cachedB.events.map(e => e.cursor)).toEqual([15, 22]);
    expect(cachedB.cursorMeta.cursor).toBe(15);
    const foldedB = foldRemoteEvents(cachedB.events, 'hub-b').items;
    expect(foldedB.some(item => item.text?.includes('secret-A'))).toBe(false);
    expect(foldedB.some(item => item.text === 'cached-B-snapshot')).toBe(true);
    expect(foldedB.some(item => item.text === 'delta-B-frame')).toBe(true);
  });

  it('isolates useAgentHubStore rAF flushes across A -> uncached B, A -> cached B, clearRemoteTarget, and native handoff', () => {
    let onRawFrames: ((rawFrames: StreamFrame[]) => void) | undefined;
    mockSubscribeRemoteStream.mockImplementation((...args: unknown[]) => {
      onRawFrames = args[6] as ((rawFrames: StreamFrame[]) => void) | undefined;
      return () => {};
    });

    const eventsA = [makeSnapshot('hub-a', 10, 'store-secret-A')];
    setCachedRemoteSessionEvents(targetA.runnerId, targetA.hubSessionId, eventsA, 10);

    const nativeSelected: string[] = [];
    const runnerLocal: RemoteRunnerInfo = {
      id: RUNNER_ID, online: true, localDirect: true, hostGeneration: 'gen-1', universalPreview: true,
      hasFullDiscovery: true, workspaces: ['/ws'], workspaceLabels: {}, remoteFsSupported: true, candidates: [],
    };
    const sessions: RemoteSessionInfo[] = [
      {
        runnerId: RUNNER_ID, hubSessionId: 'hub-a', providerSessionId: 'prov-a', agent: 'codex',
        online: true, controlConnected: true, hostGeneration: 'gen-1', workspacePath: '/ws',
        executionState: 'running', currentTurnId: 'turn-hub-a', lastActivityAtMs: 1_000, title: 'Session A',
      },
      {
        runnerId: RUNNER_ID, hubSessionId: 'hub-b', providerSessionId: 'prov-b', agent: 'codex',
        online: true, controlConnected: true, hostGeneration: 'gen-1', workspacePath: '/ws',
        executionState: 'running', currentTurnId: 'turn-hub-b', lastActivityAtMs: 2_000, title: 'Session B',
      },
      {
        runnerId: RUNNER_ID, hubSessionId: 'hub-native', providerSessionId: 'native-sess-1', agent: 'osmat',
        online: true, controlConnected: true, hostGeneration: 'gen-1', workspacePath: '/ws',
        executionState: 'idle', currentTurnId: null, lastActivityAtMs: 3_000, title: 'Native Handoff',
      },
    ];

    const renderStore = () => {
      hookState.beginRender();
      return useAgentHubStore({
        agentHubBaseUrl: 'http://127.0.0.1:4390',
        initialTarget: targetA,
        native: {
          sessions: [{ sessionId: 'native-sess-1' }] as never,
          selectSession: (id: string) => { nativeSelected.push(id); },
        },
        onToast: () => {},
      });
    };

    let store = renderStore();
    expect(onRawFrames).toBeTypeOf('function');

    // (1) Switch A -> uncached B, deliver B frame, fire rAF BEFORE React re-renders or runs passive effects.
    store.selectRemoteSession(targetB.runnerId, targetB.hubSessionId);
    onRawFrames!([makeRawSseFrame(makeCompletedMessage('hub-b', 30, 'store-live-B'))]);
    flushRaf();

    const cachedB = peekRemoteSession(targetB);
    expect(cachedB?.events.map(e => e.cursor)).toEqual([30]);
    expect(foldRemoteEvents(cachedB!.events, 'hub-b').items.some(i => i.text?.includes('store-secret-A'))).toBe(false);

    // (2) Intermediate render before passive useEffect([activeTarget]) commits: another B frame still has 0 leaks.
    hookState.setDeferEffects(true);
    store = renderStore();
    onRawFrames!([makeRawSseFrame(makeCompletedMessage('hub-b', 31, 'store-live-B-2'))]);
    flushRaf();
    expect(peekRemoteSession(targetB)?.events.map(e => e.cursor)).toEqual([30, 31]);
    hookState.flushEffects();
    hookState.setDeferEffects(false);

    // (3) Queue a frame for B, then call clearRemoteTarget() before rAF fires: background cache gets it, active state does not mutate.
    onRawFrames!([makeRawSseFrame(makeCompletedMessage('hub-b', 32, 'store-tail-B-after-clear'))]);
    store.clearRemoteTarget();
    flushRaf();
    expect(peekRemoteSession(targetB)?.events.map(e => e.cursor)).toEqual([30, 31, 32]);
    store = renderStore();
    expect(store.activeTarget).toBeNull();
    expect(store.activeItems).toEqual([]);

    // (4) Trigger native-session handoff via applyExplicitRemoteSelection + syncActiveEventsRefs before rAF flushes queued A frame.
    const activeTargetRef: { current: { runnerId: string; hubSessionId: string } | null } = { current: targetA };
    const activeEventsRef: { current: RemoteEventEnvelope[] } = { current: eventsA };
    const activeEventsOwnerKeyRef: { current: string | null } = {
      current: remoteSessionCacheKey(targetA.runnerId, targetA.hubSessionId),
    };
    const handoff = applyExplicitRemoteSelection(
      { runnerId: RUNNER_ID, hubSessionId: 'hub-native' },
      {
        nativeIds: new Set(['native-sess-1']),
        runners: [runnerLocal],
        sessions,
        fromCache: false,
        verifiedLocalRunnerId: RUNNER_ID,
        activeTargetRef,
        onSelectNative: (id) => { nativeSelected.push(id); },
        setActiveTarget: () => {},
      },
    );
    expect(handoff).toEqual({ changed: true, nativeId: 'native-sess-1' });
    expect(activeTargetRef.current).toBeNull();
    expect(nativeSelected).toEqual(['native-sess-1']);
    syncActiveEventsRefs(activeTargetRef.current, activeEventsRef, activeEventsOwnerKeyRef);
    expect(activeEventsRef.current).toEqual([]);
    expect(activeEventsOwnerKeyRef.current).toBeNull();

    const nextAfterNative = flushTaggedRemoteFrames(
      [{ ...targetA, targetKey: remoteSessionCacheKey(targetA.runnerId, targetA.hubSessionId), frame: makeCompletedMessage('hub-a', 34, 'native-handoff-tail-A') }],
      activeTargetRef.current,
      activeEventsRef.current,
      34,
      activeEventsOwnerKeyRef.current,
    );
    expect(nextAfterNative).toBeNull();
    expect(peekRemoteSession(targetA)?.events.map(e => e.cursor)).toEqual([10, 34]);
  });

  it('achieves 0/50 cross-session contamination across N=50 rapid switches with bounded p50/p95 flush latency', () => {
    const N = 50;
    let contaminated = 0;
    const latenciesMs: number[] = [];

    for (let i = 0; i < N; i += 1) {
      clearCachedRemoteSessionEvents();
      const hubA = `hub-a-${i}`;
      const hubB = `hub-b-${i}`;
      const tA = { runnerId: RUNNER_ID, hubSessionId: hubA };
      const tB = { runnerId: RUNNER_ID, hubSessionId: hubB };
      const keyA = remoteSessionCacheKey(tA.runnerId, tA.hubSessionId);
      const keyB = remoteSessionCacheKey(tB.runnerId, tB.hubSessionId);

      const eventsA = [
        makeSnapshot(hubA, 100 + i * 10, `session-A-payload-${i}`),
        makeCompletedMessage(hubA, 101 + i * 10, `session-A-tail-${i}`),
      ];
      setCachedRemoteSessionEvents(tA.runnerId, tA.hubSessionId, eventsA, 101 + i * 10);

      let activeTarget: { runnerId: string; hubSessionId: string } | null = tA;
      let activeEvents = eventsA;
      const activeEventsOwnerKey: string | null = keyA;

      const batcher = createRafBatcher<TaggedRemoteFrame>((batch) => {
        const start = performance.now();
        const next = flushTaggedRemoteFrames(batch, activeTarget, activeEvents, 200 + i * 10, activeEventsOwnerKey);
        latenciesMs.push(performance.now() - start);
        if (next) activeEvents = next;
      });

      // Synchronously switch activeTargetRef to uncached B while activeEvents still holds A's events.
      activeTarget = tB;
      batcher.push({
        ...tB,
        targetKey: keyB,
        frame: makeCompletedMessage(hubB, 200 + i * 10, `session-B-live-${i}`),
      });
      flushRaf();
      batcher.cancel();

      const cachedB = peekRemoteSession(tB);
      const hasLeak = !cachedB || cachedB.events.some(
        ev => (ev.payload?.event as { hub_session_id?: string } | undefined)?.hub_session_id === hubA,
      );
      if (hasLeak) contaminated += 1;
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p50 = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);

    expect(contaminated).toBe(0);
    expect(latenciesMs).toHaveLength(N);
    expect(p50).toBeLessThan(10);
    expect(p95).toBeLessThan(25);
  });
});
