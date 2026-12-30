import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';

const { hookState, resetHooks } = vi.hoisted(() => {
  type Cleanup = (() => void) | void;
  const states: Array<{ value: unknown; setter: (next: unknown) => void }> = [];
  const memos: Array<{ value: unknown; deps: unknown[] | undefined }> = [];
  const effects: Array<{ fn: () => Cleanup; deps: unknown[] | undefined; cleanup?: Cleanup }> = [];
  let sIdx = 0;
  let mIdx = 0;
  let eIdx = 0;
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  };
  return {
    hookState: {
      beginRender: () => { sIdx = 0; mIdx = 0; eIdx = 0; },
      nextState: () => sIdx++,
      nextMemo: () => mIdx++,
      nextEffect: () => eIdx++,
      depsChanged,
      states,
      memos,
      effects,
    },
    resetHooks: () => {
      for (const eff of effects) if (typeof eff.cleanup === 'function') eff.cleanup();
      states.length = 0;
      memos.length = 0;
      effects.length = 0;
      sIdx = 0; mIdx = 0; eIdx = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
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
    useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
      const idx = hookState.nextEffect();
      const prev = hookState.effects[idx];
      if (!prev || hookState.depsChanged(prev.deps, deps)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        hookState.effects[idx] = { fn, deps, cleanup };
      }
    },
  };
});

import type { OsmatProductStore } from '../src/types/product';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { nextMarker, SessionReadProvider } from '../src/state/sessionReadState';

it('baselines existing history, preserves a background reply across replay and only clears on read', () => {
  const initial = nextMarker(undefined, 10, false, false);
  expect(initial.unread).toBe(false);
  const reply = nextMarker(initial, 12, false, false);
  expect(reply.unread).toBe(true);
  expect(nextMarker(reply, 9, false, false)).toEqual(reply);
  const read = nextMarker(reply, 12, false, true);
  expect(read.unread).toBe(false);
  expect(nextMarker(read, 11, false, false)).toEqual(read);
});

it('separates running from unread when final events have the same timestamp', () => {
  const working = nextMarker(undefined, 42, true, false);
  expect(nextMarker(working, 45, true, false).unread).toBe(false);
  expect(nextMarker(working, 42, false, false).unread).toBe(true);
  expect(nextMarker(working, 42, false, true).unread).toBe(false);
});

it.each([46, 160])('flags a replacement reply even if trimming leaves %i entries', count => {
  const initial = nextMarker(undefined, 160, false, false, 'answer-1');
  const reply = nextMarker(initial, count, false, false, 'answer-2');
  expect(reply.unread).toBe(true);
  const read = nextMarker(reply, count, false, true);
  expect(nextMarker(read, count, false, false, 'answer-2').unread).toBe(false);
});

describe('SessionReadProvider cross-module regressions', () => {
  let stageInert = false;
  let rafQueue: Array<() => void> = [];

  const flushRaf = () => {
    const callbacks = rafQueue.splice(0, rafQueue.length);
    for (const cb of callbacks) cb();
  };

  const makeLocalSession = (overrides: Partial<PersistentChatSession> = {}): PersistentChatSession => ({
    sessionId: 'local-1',
    title: 'Local',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    createdAt: '2026-12-28T00:00:00Z',
    updatedAt: '2026-12-28T00:00:00Z',
    entries: [],
    todos: [],
    ...overrides,
  });

  const renderProvider = (
    storeOverrides: Partial<OsmatProductStore>,
    hubOverrides: Partial<AgentHubGlobalStore> = {},
    activeKey = 'local-1',
  ): ReadonlySet<string> => {
    hookState.beginRender();
    const store = {
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      drawerOpen: false,
      rightSidebarOpen: false,
      settingsOpen: false,
      commandPaletteOpen: false,
      sessionHistory: null,
      sessions: [],
      ...storeOverrides,
    } as unknown as OsmatProductStore;
    const hub = {
      activeSession: null,
      activeTarget: null,
      sessions: [],
      fromCache: false,
      historyVerified: false,
      loadingHistory: false,
      historyFailed: false,
      draftScope: { endpoint: '', account: '' },
      ...hubOverrides,
    } as unknown as AgentHubGlobalStore;
    const element = SessionReadProvider({ store, hub, activeKey, children: null });
    return (element.props as { value: ReadonlySet<string> }).value;
  };

  beforeEach(() => {
    resetHooks();
    stageInert = false;
    rafQueue = [];
    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => { storage.clear(); },
    };
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('window', { localStorage: localStorageStub });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      querySelector: () => ({
        clientHeight: 600,
        scrollHeight: 600,
        scrollTop: 0,
        closest: (selector: string) => (selector === '[inert]' && stageInert ? {} : null),
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    resetHooks();
    vi.unstubAllGlobals();
  });

  it('clears unread when mobile/narrow right drawer closes and keeps desktop docked sidebar readable', () => {
    const initialSession = makeLocalSession({
      activeLeafId: 'a1',
      entryCount: 2,
      entries: [
        { id: 'u1', parentId: null, kind: 'user', text: 'hi', createdAt: '2026-12-28T00:00:00Z' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'hello', createdAt: '2026-12-28T00:00:01Z' },
      ],
    });
    const updatedSession = makeLocalSession({
      activeLeafId: 'a2',
      entryCount: 4,
      entries: [
        ...initialSession.entries,
        { id: 'u2', parentId: 'a1', kind: 'user', text: 'next', createdAt: '2026-12-28T00:00:02Z' },
        { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'done', createdAt: '2026-12-28T00:00:03Z' },
      ],
    });

    // Baseline with right drawer open & stage inert (mobile/narrow overlay)
    stageInert = true;
    renderProvider({ sessions: [initialSession], rightSidebarOpen: true });
    flushRaf();
    expect(renderProvider({ sessions: [initialSession], rightSidebarOpen: true }).has('local-1')).toBe(false);

    // Reply completes while right drawer covers stage -> stays unread
    renderProvider({ sessions: [updatedSession], rightSidebarOpen: true });
    flushRaf();
    expect(renderProvider({ sessions: [updatedSession], rightSidebarOpen: true }).has('local-1')).toBe(true);

    // Closing right drawer removes inert -> effect re-runs and clears unread
    stageInert = false;
    renderProvider({ sessions: [updatedSession], rightSidebarOpen: false });
    flushRaf();
    expect(renderProvider({ sessions: [updatedSession], rightSidebarOpen: false }).has('local-1')).toBe(false);

    // Desktop docked sidebar: rightSidebarOpen is true, stage is NOT inert -> marks read immediately
    const desktopReply = makeLocalSession({
      activeLeafId: 'a3',
      entryCount: 6,
      entries: [
        ...updatedSession.entries,
        { id: 'u3', parentId: 'a2', kind: 'user', text: 'desktop', createdAt: '2026-12-28T00:00:04Z' },
        { id: 'a3', parentId: 'u3', kind: 'assistant', text: 'reply', createdAt: '2026-12-28T00:00:05Z' },
      ],
    });
    renderProvider({ sessions: [desktopReply], rightSidebarOpen: true });
    flushRaf();
    expect(renderProvider({ sessions: [desktopReply], rightSidebarOpen: true }).has('local-1')).toBe(false);
  });

  it('does not falsely mark a local multi-branch session unread when full history loads', () => {
    // Summary-only state before full history loads: activeLeafId points to branch A ('a1')
    const summarySession = makeLocalSession({
      activeLeafId: 'a1',
      entryCount: 4,
      entries: [],
    });
    renderProvider({ sessions: [summarySession] }, {}, 'other-session');
    expect(renderProvider({ sessions: [summarySession] }, {}, 'other-session').has('local-1')).toBe(false);

    // Full history loads: flat entries array ends with sibling branch B ('a2'), while activeLeafId is still 'a1'
    const hydratedBranchedSession = makeLocalSession({
      activeLeafId: 'a1',
      entryCount: 4,
      entries: [
        { id: 'u1', parentId: null, kind: 'user', text: 'prompt A', createdAt: '2026-12-28T00:00:00Z' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'reply A', createdAt: '2026-12-28T00:00:01Z' },
        { id: 'u2', parentId: null, kind: 'user', text: 'prompt B', createdAt: '2026-12-28T00:00:02Z' },
        { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'reply B', createdAt: '2026-12-28T00:00:03Z' },
      ],
    });
    renderProvider({ sessions: [hydratedBranchedSession] }, {}, 'other-session');
    expect(renderProvider({ sessions: [hydratedBranchedSession] }, {}, 'other-session').has('local-1')).toBe(false);

    // A genuine new reply on the active branch still triggers unread
    const withActiveBranchReply = makeLocalSession({
      activeLeafId: 'a3',
      entryCount: 5,
      entries: [
        ...hydratedBranchedSession.entries,
        { id: 'a3', parentId: 'a1', kind: 'assistant', text: 'follow-up A', createdAt: '2026-12-28T00:00:04Z' },
      ],
    });
    renderProvider({ sessions: [withActiveBranchReply] }, {}, 'other-session');
    expect(renderProvider({ sessions: [withActiveBranchReply] }, {}, 'other-session').has('local-1')).toBe(true);
  });
});