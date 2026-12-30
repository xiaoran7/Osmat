/**
 * Behavioral regression tests for account hydration endpoint revision bumps,
 * workspaceOwnerId draftScope memoization, and useDraftPersistence scope-change guards.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  layoutEffects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingLayoutEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

const mockGatewayState: {
  enabled: boolean;
  account: { user: { user_id: string }; workspace?: { workspace_owner_id?: string } } | null;
} = {
  enabled: true,
  account: null,
};

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    callbacks: [],
    layoutEffects: [],
    effects: [],
    pendingLayoutEffects: [],
    pendingEffects: [],
  };
}

function flushQueue(
  queue: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>,
  store: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>,
) {
  const items = queue.splice(0);
  for (const item of items) {
    const prev = store[item.index];
    if (prev?.cleanup) prev.cleanup();
    const cleanup = item.create();
    store[item.index] = { deps: item.deps, cleanup };
  }
}

function flushAllEffects(h: HookHarness) {
  flushQueue(h.pendingLayoutEffects, h.layoutEffects);
  flushQueue(h.pendingEffects, h.effects);
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.layoutEffects) {
    if (eff?.cleanup) eff.cleanup();
  }
  for (const eff of h.effects) {
    if (eff?.cleanup) eff.cleanup();
  }
  h.layoutEffects.length = 0;
  h.effects.length = 0;
  h.pendingLayoutEffects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps);
      const idx = h.cursor++;
      const prev = h.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.callbacks[idx] = { fn, deps };
        return fn;
      }
      return prev.fn as T;
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.layoutEffects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingLayoutEffects.push({ index: idx, create, deps });
      }
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
  };
});

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    usePlatformGateway: () => mockGatewayState,
  };
});

import {
  computeRemoteEndpointScope,
  useAgentHubEndpoint,
  type AgentHubEndpointSettings,
} from '../src/state/useAgentHubEndpoint';
import { resetRemotePreferenceStateForTest } from '../src/state/remoteSessionPreferences';
import { buildSessionDraftScopeKey, readScopedSessionDraft } from '../src/state/useSharedDraft';
import {
  flushPreReleaseSync,
  invalidateSessionDraftMirror,
  readSessionDraft,
  resetSessionDraftCacheForTest,
  useDraftPersistence,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

interface TestEnv {
  store: Map<string, string>;
  setItemSpy: ReturnType<typeof vi.fn>;
  dispatchPageHide: () => void;
  dispatchVisibilityHidden: () => void;
}

function installTestBrowserEnv(): TestEnv {
  const store = new Map<string, string>();
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const setItemSpy = vi.fn((key: string, value: string) => {
    store.set(key, value);
  });
  const storage = {
    get length() { return store.size; },
    key: (idx: number) => Array.from(store.keys())[idx] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: setItemSpy,
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
  const doc = {
    hidden: false,
    addEventListener: (type: string, fn: () => void) => {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  };
  const sessionStorageStub = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: sessionStorageStub,
    location: new URL('https://osmat.example.test/'),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: () => void) => {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
  });
  vi.stubGlobal('document', doc);

  return {
    store,
    setItemSpy,
    dispatchPageHide: () => {
      for (const fn of Array.from(winListeners.get('pagehide') ?? [])) fn();
    },
    dispatchVisibilityHidden: () => {
      doc.hidden = true;
      for (const fn of Array.from(docListeners.get('visibilitychange') ?? [])) fn();
      doc.hidden = false;
    },
  };
}

function renderEndpointHook(
  h: HookHarness,
  settings: AgentHubEndpointSettings,
  onEndpointChange?: () => void,
) {
  activeHarness = h;
  h.cursor = 0;
  const result = useAgentHubEndpoint(settings, onEndpointChange);
  flushAllEffects(h);
  return result;
}

function renderDraftHook(
  h: HookHarness,
  scopeKey: string,
  text: string,
  latest: { current: string },
  enabled = true,
) {
  activeHarness = h;
  h.cursor = 0;
  useDraftPersistence(scopeKey, text, latest, enabled);
  flushAllEffects(h);
}

describe('account hydration endpoint revision and draft scope guards', () => {
  const harnesses: HookHarness[] = [];
  let env: TestEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    resetSessionDraftCacheForTest();
    resetRemotePreferenceStateForTest();
    mockGatewayState.enabled = true;
    mockGatewayState.account = null;
    env = installTestBrowserEnv();
  });

  afterEach(() => {
    while (harnesses.length > 0) {
      unmountHarness(harnesses.pop()!);
    }
    activeHarness = null;
    resetSessionDraftCacheForTest();
    resetRemotePreferenceStateForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps endpointKey stable across initial undefined -> accountHash hydration, stays stable on identical re-emits, and bumps endpointKey on workspaceOwnerId change and logout', () => {
    const h = createHookHarness();
    harnesses.push(h);
    const onEndpointChange = vi.fn();

    const unhydrated: AgentHubEndpointSettings = { gatewayBaseUrl: 'https://osmat.example.test' };
    const hydrated: AgentHubEndpointSettings = {
      gatewayBaseUrl: 'https://osmat.example.test',
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-account-1',
    };

    const r0 = renderEndpointHook(h, unhydrated, onEndpointChange);
    expect(r0.endpointKey).toBe('0');
    expect(r0.draftScope.account).toBeUndefined();
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Initial account hydration (unhydrated undefined -> concrete account hash) preserves endpointKey
    mockGatewayState.account = {
      user: { user_id: 'user-1' },
      workspace: { workspace_owner_id: 'owner-A' },
    };
    const r1 = renderEndpointHook(h, hydrated, onEndpointChange);
    expect(r1.endpointKey).toBe('0');
    expect(r1.draftScope.account).toBeTruthy();
    expect(r1.draftScope.explicitAccount).toBe(true);
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Re-emitting identical account identity must NOT increment endpointKey or loop
    const r1Repeat = renderEndpointHook(h, { ...hydrated }, onEndpointChange);
    expect(r1Repeat.endpointKey).toBe('0');
    expect(r1Repeat.draftScope).toBe(r1.draftScope);
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Switching workspaceOwnerId recomputes draftScope and bumps endpointKey
    mockGatewayState.account = {
      user: { user_id: 'user-1' },
      workspace: { workspace_owner_id: 'owner-B' },
    };
    const r2 = renderEndpointHook(h, hydrated, onEndpointChange);
    expect(r2.endpointKey).toBe('1');
    expect(r2.draftScope.account).toBeTruthy();
    expect(r2.draftScope.account).not.toBe(r1.draftScope.account);
    expect(onEndpointChange).toHaveBeenCalledTimes(1);

    // Clearing back to unhydrated (accountHash -> undefined) bumps endpointKey again
    mockGatewayState.account = null;
    const r3 = renderEndpointHook(h, unhydrated, onEndpointChange);
    expect(r3.endpointKey).toBe('2');
    expect(r3.draftScope.account).toBeUndefined();
    expect(onEndpointChange).toHaveBeenCalledTimes(2);
  });

  it('preserves authenticated account saved draft when platform account settings hydrate after mounting a remote composer', () => {
    const session = { runnerId: 'runner-1', hubSessionId: 'hub-sess-1' };
    const hydratedSettings: AgentHubEndpointSettings = {
      gatewayBaseUrl: 'https://osmat.example.test',
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-auth-user',
    };
    const hydratedTenant = { enabled: true, userId: 'user-1', workspaceOwnerId: 'ws-1' };
    const authScope = computeRemoteEndpointScope(hydratedSettings, hydratedTenant);
    const authScopeKey = buildSessionDraftScopeKey(session, authScope);
    writeSessionDraft(authScopeKey, 'saved authenticated draft');

    const endpointHarness = createHookHarness();
    harnesses.push(endpointHarness);

    // Step 1: Mount before platform account settings hydrate (anonymous scope)
    const ep0 = renderEndpointHook(endpointHarness, { gatewayBaseUrl: 'https://osmat.example.test' });
    const anonScopeKey = buildSessionDraftScopeKey(session, ep0.draftScope);
    expect(anonScopeKey).not.toBe(authScopeKey);

    let mountedDockKey = `${ep0.endpointKey}:${anonScopeKey}`;
    let dockHarness = createHookHarness();
    let promptDraft = readScopedSessionDraft(session, ep0.draftScope);
    let draftRef = { current: promptDraft };
    expect(promptDraft).toBe('');
    renderDraftHook(dockHarness, anonScopeKey, promptDraft, draftRef);

    // Even if user typed in anonymous scope before hydration, it must never leak into authenticated scope
    promptDraft = 'anonymous pre-hydration typing';
    draftRef.current = promptDraft;
    renderDraftHook(dockHarness, anonScopeKey, promptDraft, draftRef);

    // Step 2: Platform account settings hydrate -> endpointKey stays stable while draftScopeKey remounts composer dock cleanly
    mockGatewayState.account = {
      user: { user_id: 'user-1' },
      workspace: { workspace_owner_id: 'ws-1' },
    };
    const ep1 = renderEndpointHook(endpointHarness, hydratedSettings);
    const nextScopeKey = buildSessionDraftScopeKey(session, ep1.draftScope);
    const nextDockKey = `${ep1.endpointKey}:${nextScopeKey}`;
    expect(ep1.endpointKey).toBe('0');
    expect(nextDockKey).not.toBe(mountedDockKey);

    // Unmount old composer dock (key changed) and mount new composer dock in authenticated scope
    unmountHarness(dockHarness);
    mountedDockKey = nextDockKey;
    dockHarness = createHookHarness();
    harnesses.push(dockHarness);

    expect(nextScopeKey).toBe(authScopeKey);
    promptDraft = readScopedSessionDraft(session, ep1.draftScope);
    draftRef = { current: promptDraft };
    renderDraftHook(dockHarness, nextScopeKey, promptDraft, draftRef);

    vi.advanceTimersByTime(500);
    expect(promptDraft).toBe('saved authenticated draft');
    expect(readSessionDraft(authScopeKey)).toBe('saved authenticated draft');
    expect(readSessionDraft(anonScopeKey)).toBe('anonymous pre-hydration typing');
  });

  it('guards useDraftPersistence against flushing previous scope stale text into a newly active scopeKey while mounted', () => {
    const anonScope = 'ah:https://osmat.example.test::anon::runner-1::sess-1';
    const authScope = 'ah:https://hub.example.test::pfx-auth::runner-1::sess-1';
    writeSessionDraft(authScope, 'authenticated saved draft');

    const h = createHookHarness();
    harnesses.push(h);
    const latest = { current: '' };

    // Mount in anonymous scope with empty draft, then switch scopeKey while mounted with stale empty text
    renderDraftHook(h, anonScope, '', latest);
    env.setItemSpy.mockClear();

    renderDraftHook(h, authScope, '', latest);
    vi.advanceTimersByTime(300);
    env.dispatchPageHide();
    env.dispatchVisibilityHidden();
    flushPreReleaseSync();
    // Unrelated parent re-render with unchanged stale text must still not clobber authScope
    renderDraftHook(h, authScope, '', latest);
    vi.advanceTimersByTime(300);

    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(authScope)).toBe('authenticated saved draft');

    // Unmounting before any genuine edit in authScope must also not clobber authScope
    unmountHarness(h);
    harnesses.pop();
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(authScope)).toBe('authenticated saved draft');

    // Outgoing dirty draft on anonScope flushes to anonScope on scope switch without clobbering authScope,
    // and genuine subsequent edits in authScope still persist normally.
    const h2 = createHookHarness();
    harnesses.push(h2);
    const latest2 = { current: '' };
    renderDraftHook(h2, anonScope, '', latest2);
    latest2.current = 'unsaved anonymous text';
    renderDraftHook(h2, anonScope, 'unsaved anonymous text', latest2);
    vi.advanceTimersByTime(60);

    // Switch scopeKey while mounted with stale anonymous text
    renderDraftHook(h2, authScope, 'unsaved anonymous text', latest2);
    expect(readSessionDraft(anonScope)).toBe('unsaved anonymous text');
    env.setItemSpy.mockClear();

    vi.advanceTimersByTime(300);
    env.dispatchPageHide();
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(authScope)).toBe('authenticated saved draft');

    // Genuine user edit in authScope persists normally
    latest2.current = 'edited authenticated draft';
    renderDraftHook(h2, authScope, 'edited authenticated draft', latest2);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(authScope)).toBe('edited authenticated draft');
  });

  it('coordinates awaitingScopeEdit with invalidateSessionDraftMirror() so post-invalidation edits persist cleanly without resurrecting stale text', () => {
    const anonScope = 'ah:https://osmat.example.test::anon::runner-1::sess-2';
    const authScope = 'ah:https://hub.example.test::pfx-auth::runner-1::sess-2';
    writeSessionDraft(authScope, 'pre-logout auth draft');

    const h = createHookHarness();
    harnesses.push(h);
    const latest = { current: 'stale anon text' };

    // Enter authScope while mounted (sets awaitingScopeEdit = true)
    renderDraftHook(h, anonScope, 'stale anon text', latest);
    renderDraftHook(h, authScope, 'stale anon text', latest);
    env.setItemSpy.mockClear();

    // Tenant cache invalidation bumps draftInvalidationEpoch and clears storage
    env.store.clear();
    invalidateSessionDraftMirror();

    // Composer text resets to '' -> triggers isInvalidated() branch in useDraftPersistence
    latest.current = '';
    renderDraftHook(h, authScope, '', latest);
    vi.advanceTimersByTime(300);
    env.dispatchPageHide();
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(authScope)).toBe('');

    // Subsequent genuine edit after invalidation persists normally (awaitingScopeEdit reset to false)
    latest.current = 'fresh post-invalidation draft';
    renderDraftHook(h, authScope, 'fresh post-invalidation draft', latest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(authScope)).toBe('fresh post-invalidation draft');
  });
});
