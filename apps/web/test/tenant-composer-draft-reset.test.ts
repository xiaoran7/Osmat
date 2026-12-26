/**
 * Behavioral regression tests for synchronized ephemeral composer state and draft-scope reset
 * across tenant cache cleanup and gateway switches (`tenant-composer-draft-reset.test.ts`).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = {
  deps?: unknown[];
  cleanup?: (() => void) | void;
};

type PendingEffect = {
  index: number;
  create: () => void | (() => void);
  deps?: unknown[];
};

type HookHarness = {
  cursor: number;
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  pendingLayoutEffects: PendingEffect[];
  pendingPassiveEffects: PendingEffect[];
};

let activeHarness: HookHarness | null = null;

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
    refs: [],
    effects: [],
    pendingLayoutEffects: [],
    pendingPassiveEffects: [],
  };
}

function flushEffects(h: HookHarness, queue: PendingEffect[]): void {
  const items = queue.splice(0, queue.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      const cleanup = item.create();
      h.effects[item.index] = { deps: item.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingLayoutEffects.length = 0;
  h.pendingPassiveEffects.length = 0;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const scheduleEffect = (
    target: 'layout' | 'passive',
    create: () => void | (() => void),
    deps?: unknown[],
  ) => {
    if (!activeHarness) return;
    const idx = activeHarness.cursor++;
    const list = target === 'layout' ? activeHarness.pendingLayoutEffects : activeHarness.pendingPassiveEffects;
    list.push({ index: idx, create, deps });
  };
  return {
    ...actual,
    useRef: <T,>(initial: T) => {
      if (!activeHarness) return actual.useRef(initial);
      const idx = activeHarness.cursor++;
      if (!activeHarness.refs[idx]) activeHarness.refs[idx] = { current: initial };
      return activeHarness.refs[idx] as { current: T };
    },
    useEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return;
      scheduleEffect('passive', create, deps);
    },
    useLayoutEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return;
      scheduleEffect('layout', create, deps);
    },
  };
});

import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  getComposerText,
  getStreamingDeltaSnapshot,
  lastTurnUsageBySession,
  lastUsageBySession,
  recordSessionRunUsage,
  resetEphemeralTenantStores,
  setComposerTextValue,
  setStreamingDeltaSnapshot,
  subscribeComposerText,
  subscribeStreamingDelta,
} from '../src/state/ephemeralStores';
import { resetStateForGatewaySwitch, type GatewaySwitchResetDeps } from '../src/state/productGatewaySwitch';
import {
  invalidateSessionDraftMirror,
  readSessionDraft,
  resetSessionDraftCacheForTest,
  syncComposerDraftScope,
  useDraftPersistence,
} from '../src/utils/experienceContinuity';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

function makeFakeWindow(localStorage: Storage, sessionStorage: Storage) {
  return {
    localStorage,
    sessionStorage,
    location: { origin: 'https://osmat.example.test', pathname: '/', search: '', hash: '' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
  };
}

function makeGatewaySwitchDeps(): GatewaySwitchResetDeps {
  const noop = () => {};
  const refs: Record<string, { current: unknown }> = {
    composerRef: { current: { models: [] } },
    deletedSessionIdsRef: { current: new Set<string>() },
    submittingApprovalIdsRef: { current: new Set<string>() },
    approvalSnapshotRef: { current: { issued: 0, settled: new Map<string, number>() } },
  };
  return new Proxy({} as GatewaySwitchResetDeps, {
    get(_target, prop: string) {
      if (prop.endsWith('Ref')) {
        return (refs[prop] ??= { current: prop.includes('Seq') || prop.includes('Epoch') ? 0 : null });
      }
      return noop;
    },
  });
}

describe('Tenant composer state and draft-scope reset', () => {
  let localStorage: Storage;
  let sessionStorage: Storage;

  const renderComposer = (h: HookHarness, scopeKey: string, latest: { current: string }, enabled = true) => {
    h.cursor = 0;
    activeHarness = h;
    latest.current = getComposerText();
    syncComposerDraftScope(scopeKey, latest.current, (next) => {
      latest.current = next;
      setComposerTextValue(next);
    });
    useDraftPersistence(scopeKey, getComposerText(), latest, enabled);
    flushEffects(h, h.pendingLayoutEffects);
    flushEffects(h, h.pendingPassiveEffects);
    activeHarness = null;
  };

  beforeEach(() => {
    localStorage = createMemoryStorage();
    sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', makeFakeWindow(localStorage, sessionStorage));
    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: {} as Record<string, string> },
      querySelector: vi.fn(() => null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);
    resetEphemeralTenantStores();
    resetSessionDraftCacheForTest();
  });

  afterEach(() => {
    activeHarness = null;
    vi.useRealTimers();
    resetEphemeralTenantStores();
    resetSessionDraftCacheForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clearPlatformTenantCaches wipes ephemeralStores while preserving non-tenant UI preferences', () => {
    localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh","showReasoning":true}');
    localStorage.setItem('osmat-theme', 'dark');
    localStorage.setItem('osmat.v25.session-drafts', '{"local:sess-a":"user-a-secret"}');

    setComposerTextValue('user-a-unsent-composer-text');
    recordSessionRunUsage('sess-a-1', {
      turnsExecuted: 1,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01 },
      lastTurnUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01 },
    });
    setStreamingDeltaSnapshot({
      runId: 'run-a-1',
      sessionId: 'sess-a-1',
      thinkingText: 'User A thinking',
      assistantText: 'User A reply',
    });

    clearPlatformTenantCaches();

    expect(getComposerText()).toBe('');
    expect(lastUsageBySession.size).toBe(0);
    expect(lastTurnUsageBySession.size).toBe(0);
    expect(getStreamingDeltaSnapshot()).toBeNull();
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    expect(localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh","showReasoning":true}');
    expect(localStorage.getItem('osmat-theme')).toBe('dark');
  });

  it('Welcome -> Welcome tenant switch clears composer state, notifies listeners, and never persists Tenant A text', () => {
    vi.useFakeTimers();
    const composerListener = vi.fn();
    const streamingListener = vi.fn();
    const unsubComposer = subscribeComposerText(composerListener);
    const unsubStreaming = subscribeStreamingDelta(streamingListener);

    const harnessA = createHookHarness();
    const latestA = { current: '' };
    renderComposer(harnessA, 'local:welcome', latestA);
    setComposerTextValue('tenant-a-welcome-secret');
    renderComposer(harnessA, 'local:welcome', latestA);
    vi.advanceTimersByTime(60);

    setStreamingDeltaSnapshot({ runId: 'r1', sessionId: 's1', thinkingText: 't', assistantText: 'a' });
    composerListener.mockClear();
    streamingListener.mockClear();

    clearPlatformTenantCaches();
    expect(composerListener).toHaveBeenCalledTimes(1);
    expect(streamingListener).toHaveBeenCalledTimes(1);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    unmountHarness(harnessA);

    const harnessB = createHookHarness();
    const latestB = { current: '' };
    renderComposer(harnessB, 'local:welcome', latestB);
    vi.advanceTimersByTime(200);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();

    setComposerTextValue('tenant-b-draft');
    renderComposer(harnessB, 'local:welcome', latestB);
    vi.advanceTimersByTime(200);
    expect(readSessionDraft('local:welcome')).toBe('tenant-b-draft');
    unmountHarness(harnessB);
    unsubComposer();
    unsubStreaming();
  });

  it('Session A -> Welcome tenant switch resets lastActiveDraftScopeKey and cancels pending invalidation debounce', () => {
    vi.useFakeTimers();

    const harnessA = createHookHarness();
    const latestA = { current: '' };
    renderComposer(harnessA, 'local:sess_A', latestA);
    setComposerTextValue('tenant-a-session-secret');
    renderComposer(harnessA, 'local:sess_A', latestA);
    vi.advanceTimersByTime(200);
    expect(readSessionDraft('local:sess_A')).toBe('tenant-a-session-secret');

    clearPlatformTenantCaches();
    unmountHarness(harnessA);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();

    const harnessB = createHookHarness();
    const latestB = { current: '' };
    renderComposer(harnessB, 'local:welcome', latestB);
    vi.advanceTimersByTime(200);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    expect(readSessionDraft('local:sess_A')).toBe('');
    unmountHarness(harnessB);

    // Defensive check: mounted useDraftPersistence seeing draftInvalidationEpoch bump cancels pending timer
    const staleHarness = createHookHarness();
    const staleLatest = { current: 'pre-invalidation-text' };
    const renderDraftOnly = (text: string, enabled = true) => {
      staleHarness.cursor = 0;
      activeHarness = staleHarness;
      useDraftPersistence('local:sess_A', text, staleLatest, enabled);
      flushEffects(staleHarness, staleHarness.pendingLayoutEffects);
      flushEffects(staleHarness, staleHarness.pendingPassiveEffects);
      activeHarness = null;
    };
    renderDraftOnly('pre-invalidation-text', true);
    vi.advanceTimersByTime(60);
    invalidateSessionDraftMirror();
    renderDraftOnly('pre-invalidation-text', true);
    vi.advanceTimersByTime(200);
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    unmountHarness(staleHarness);
  });

  it('resetStateForGatewaySwitch clears ephemeral stores and draft scope without resurrecting Session A draft', () => {
    vi.useFakeTimers();
    syncComposerDraftScope('local:sess_A', '', setComposerTextValue);
    setComposerTextValue('gateway-a-secret');
    recordSessionRunUsage('sess_A', {
      turnsExecuted: 1,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.001 },
      lastTurnUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.001 },
    });
    setStreamingDeltaSnapshot({ runId: 'run-gw-a', sessionId: 'sess_A', thinkingText: '', assistantText: 'hi' });

    resetStateForGatewaySwitch(makeGatewaySwitchDeps(), 'https://gateway-b.example.test');
    expect(getComposerText()).toBe('');
    expect(lastUsageBySession.size).toBe(0);
    expect(lastTurnUsageBySession.size).toBe(0);
    expect(getStreamingDeltaSnapshot()).toBeNull();

    const harnessB = createHookHarness();
    const latestB = { current: '' };
    renderComposer(harnessB, 'local:welcome', latestB);

    vi.advanceTimersByTime(200);
    expect(getComposerText()).toBe('');
    expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
    expect(readSessionDraft('local:sess_A')).toBe('');
    unmountHarness(harnessB);
  });
});
