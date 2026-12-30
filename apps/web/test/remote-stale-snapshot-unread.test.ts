/**
 * Regression test: when a stale background remote history snapshot is rejected
 * by reconcileHistoryRefresh while live events are already loaded,
 * useAgentHubStore still marks historyVerified = true so SessionReadProvider
 * clears the unread badge on the active remote session.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSubscribeRemoteStream } = vi.hoisted(() => ({
  mockSubscribeRemoteStream: vi.fn(() => () => {}),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  };
  const runEffect = (fn: () => (() => void) | void, deps?: unknown[]) => {
    const s = (globalThis as unknown as { __testScope: { effects: Array<{ fn: () => (() => void) | void; deps: unknown[] | undefined; cleanup?: (() => void) | void }>; eIdx: number } }).__testScope;
    const idx = s.eIdx++;
    const prev = s.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = fn();
      s.effects[idx] = { fn, deps, cleanup };
    }
  };
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const s = (globalThis as unknown as { __testScope: { states: Array<{ value: unknown; setter: (v: unknown) => void }>; sIdx: number } }).__testScope;
      const idx = s.sIdx++;
      if (!s.states[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        s.states[idx] = slot;
      }
      return [s.states[idx]!.value as T, s.states[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const s = (globalThis as unknown as { __testScope: { refs: Array<{ current: unknown }>; rIdx: number } }).__testScope;
      const idx = s.rIdx++;
      if (!s.refs[idx]) s.refs[idx] = { current: initial };
      return s.refs[idx] as { current: T };
    },
    useMemo: <T>(factory: () => T, deps?: unknown[]) => {
      const s = (globalThis as unknown as { __testScope: { memos: Array<{ value: unknown; deps: unknown[] | undefined }>; mIdx: number } }).__testScope;
      const idx = s.mIdx++;
      const prev = s.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        s.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const s = (globalThis as unknown as { __testScope: { memos: Array<{ value: unknown; deps: unknown[] | undefined }>; mIdx: number } }).__testScope;
      const idx = s.mIdx++;
      const prev = s.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        s.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useContext: <T>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
    useSyncExternalStore: <T>(_subscribe: () => () => void, getSnapshot: () => T) => getSnapshot(),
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

import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';
import { clearCachedRemoteSessionEvents, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { SessionReadProvider } from '../src/state/sessionReadState';
import { useAgentHubStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

const RUNNER_ID = 'desk-1';
const HUB_ID = 'hub-stale';
const ACTIVE_KEY = `ah:${RUNNER_ID}::${HUB_ID}`;

interface HookBag {
  states: Array<{ value: unknown; setter: (next: unknown) => void }>;
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps: unknown[] | undefined }>;
  effects: Array<{ fn: () => (() => void) | void; deps: unknown[] | undefined; cleanup?: (() => void) | void }>;
  sIdx: number;
  rIdx: number;
  mIdx: number;
  eIdx: number;
}

function makeBag(): HookBag {
  return { states: [], refs: [], memos: [], effects: [], sIdx: 0, rIdx: 0, mIdx: 0, eIdx: 0 };
}

function runWithBag<T>(bag: HookBag, fn: () => T): T {
  bag.sIdx = 0; bag.rIdx = 0; bag.mIdx = 0; bag.eIdx = 0;
  const g = globalThis as unknown as { __testScope?: HookBag };
  const prev = g.__testScope;
  g.__testScope = bag;
  try { return fn(); } finally { g.__testScope = prev; }
}

function cleanupBag(bag: HookBag) {
  for (const eff of bag.effects) if (typeof eff.cleanup === 'function') eff.cleanup();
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

describe('Stale background snapshot rejection and historyVerified unread clearing', () => {
  let hubBag: HookBag;
  let readBag: HookBag;
  let rafQueue: Array<() => void>;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
    hubBag = makeBag();
    readBag = makeBag();
    rafQueue = [];
    clearCachedRemoteSessionEvents();
    mockSubscribeRemoteStream.mockClear();

    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => { storage.clear(); },
    };
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('window', {
      localStorage: localStorageStub,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: () => void) => { rafQueue.push(cb); return rafQueue.length; },
      cancelAnimationFrame: vi.fn(),
      location: { origin: 'https://osmat.test', href: 'https://osmat.test/', protocol: 'https:', port: '', hostname: 'osmat.test', pathname: '/' },
    });
    vi.stubGlobal('document', {
      hidden: false,
      visibilityState: 'visible',
      querySelector: () => ({
        clientHeight: 600,
        scrollHeight: 600,
        scrollTop: 0,
        closest: () => null,
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    cleanupBag(readBag);
    cleanupBag(hubBag);
    clearCachedRemoteSessionEvents();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sets historyVerified=true when a stale background snapshot is rejected and clears active session unread', async () => {
    // Live cache holds turn-1 with BOTH user message and completed agent reply
    const liveEvents: RemoteEventEnvelope[] = [
      makeSnapshotEvent(100, [
        { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'hello' },
        { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'final answer from live stream', phase: 'final_answer' },
      ]),
    ];

    // Gateway returns a regressive/stale snapshot missing the assistant reply
    const staleSnapshot = makeSnapshotEvent(90, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'hello' },
    ]);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.includes(`/sessions/${HUB_ID}/events`)) {
        return Response.json({
          events: [staleSnapshot],
          cursor: 90,
          replay_epoch: 'epoch-1',
          has_more: false,
        });
      }
      if (url.pathname.endsWith(`/sessions/${HUB_ID}`)) {
        return Response.json({
          provider: 'codex',
          cursor: 90,
          replay_epoch: 'epoch-1',
          commands: [],
          resume: { transcript: null, approvals: null },
          binding: {
            hub_session_id: HUB_ID,
            provider_session_id: 'native-1',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
            workspace_path: '/ws',
            host_generation: 'gen-1',
          },
        });
      }
      return Response.json({
        cursor: 100,
        runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1', universal_preview: true, workspaces: ['/ws'], candidates: [] }],
        sessions: [{
          runner_id: RUNNER_ID,
          hub_session_id: HUB_ID,
          provider_session_id: 'native-1',
          provider: 'codex',
          online: true,
          control_connected: true,
          host_generation: 'gen-1',
          workspace_path: '/ws',
          execution_state: 'idle',
          current_turn_id: null,
          last_activity_at_ms: 2_000,
          title: 'Stale Snapshot Session',
        }],
      });
    }));

    const renderHub = () => runWithBag(hubBag, () => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.test',
      hasAgentHubAuth: true,
      initialTarget: null,
      onToast: () => {},
    }));

    const storeStub = {
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      drawerOpen: false,
      rightSidebarOpen: false,
      settingsOpen: false,
      commandPaletteOpen: false,
      sessionHistory: null,
      sessions: [],
    } as unknown as OsmatProductStore;

    const renderUnread = (hub: ReturnType<typeof renderHub>) =>
      (runWithBag(readBag, () => SessionReadProvider({
        store: storeStub,
        hub,
        activeKey: ACTIVE_KEY,
        children: null,
      })).props as { value: ReadonlySet<string> }).value;

    // 1. Mount store so endpoint initializes, then seed live cached events for the session
    let hub = renderHub();
    await vi.advanceTimersByTimeAsync(10);
    hub = renderHub();

    // Seed SessionReadProvider with an earlier running baseline (lastActivityAtMs = 1000) so 2000 triggers unread
    renderUnread({
      ...hub,
      activeSession: null,
      historyVerified: false,
      sessions: [{
        runnerId: RUNNER_ID, hubSessionId: HUB_ID, providerSessionId: 'native-1', agent: 'codex',
        online: true, controlConnected: true, hostGeneration: 'gen-1', workspacePath: '/ws',
        executionState: 'running', currentTurnId: 'turn-1', lastActivityAtMs: 1_000, title: 'Stale Snapshot Session',
      }],
    });

    setCachedRemoteSessionEvents(RUNNER_ID, HUB_ID, liveEvents, 100, {
      commands: [],
      cursorMeta: { cursor: 100, replayEpoch: 'epoch-1', mode: 'full', hasMoreBefore: false },
    });

    // 2. Select session: sets historyVerified=false, displays live cache, and runs background refresh
    //    which fetches the stale snapshot and rejects it via reconcileHistoryRefresh.
    hub.selectRemoteSession(RUNNER_ID, HUB_ID);
    hub = renderHub();
    await vi.advanceTimersByTimeAsync(20);
    hub = renderHub();
    await flushMicrotasks();
    hub = renderHub();

    // Live events must be preserved (stale snapshot rejected) AND historyVerified must be true
    expect(hub.activeItems.some((item) => JSON.stringify(item).includes('final answer from live stream'))).toBe(true);
    expect(hub.historyVerified).toBe(true);

    // 3. SessionReadProvider sees the completed session (becomes unread), then with historyVerified=true clears unread on RAF
    renderUnread(hub);
    expect(renderUnread(hub).has(ACTIVE_KEY)).toBe(true);
    for (const cb of rafQueue.splice(0, rafQueue.length)) cb();
    expect(renderUnread(hub).has(ACTIVE_KEY)).toBe(false);
  });
});
