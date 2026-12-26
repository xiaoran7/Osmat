/**
 * Cross-module regression tests for `useProductStore.branchFromEntry` navigation & gateway scope guards
 * (`branch-navigation-gateway-guards.test.ts`).
 * Verifies:
 * 1. Switching to another session (`selectSession`) while `branchFromEntry` is in flight merges the new
 *    branch into `sessions` and emits toast feedback without hijacking `activeSessionId`.
 * 2. Switching gateways (`saveGatewayBaseUrl`) while `branchFromEntry` is in flight discards the stale
 *    old-gateway response so new gateway `sessions` and `activeSessionId` are never contaminated.
 * 3. Staying on the same session and gateway activates the newly branched session as expected.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  setters: Array<(next: unknown) => void>;
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        h.setters[idx] = (next: unknown) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
        };
      }
      return [h.states[idx], h.setters[idx]];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps as never);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current
        ? (typeof document !== 'undefined' ? getSnap() : (getServer ?? getSnap)())
        : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
  };
});

import { clearBootstrapSwrSnapshot, LS_PRODUCT_KEYS, setBootstrapSwrTenantScope } from '../src/state/productAndroidBridge';
import { resetAndroidLoopbackTokenCacheForTest, setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import { useProductStore } from '../src/state/useProductStore';
import type { OsmatProductStore } from '../src/types/product';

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

function stubBrowserWindow(origin = 'http://127.0.0.1:4390') {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const url = new URL(origin);
  vi.stubGlobal('window', {
    localStorage,
    sessionStorage,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
  });
  vi.stubGlobal('document', {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
  });
}

function createHarness(): HookHarness {
  return { states: [], setters: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0 };
}

function renderStore(h: HookHarness, initialLocalSessionId?: string): OsmatProductStore {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    const store = useProductStore(initialLocalSessionId ? { initialLocalSessionId } : undefined);
    for (const eff of h.effects) {
      if (!eff.cleanup) {
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
      }
    }
    return store;
  } finally {
    harnessBox.current = null;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff.cleanup?.();
}

function makeSession(sessionId: string, title: string, updatedAt = '2026-12-24T00:01:00Z'): PersistentChatSession {
  return {
    sessionId,
    title,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'm1',
    harnessMode: 'auto',
    effort: '',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt,
    entries: [
      { id: `${sessionId}_u1`, parentId: null, timestamp: '2026-12-24T00:00:10Z', kind: 'user', harnessMode: 'auto', content: 'Hello' },
    ],
    activeLeafId: `${sessionId}_u1`,
    todos: [],
  };
}

function makeBootstrapResponse(sessions: PersistentChatSession[]) {
  return Response.json({
    ok: true,
    version: '2.10.9',
    sessions,
    models: [{ id: 'm1', label: 'Model 1', provider: 'test' }],
    settings: { defaultModelId: 'm1', startInstruction: '' },
    workspaces: [],
    memory: {
      memoryEntries: [],
      userEntries: [],
      memoryChars: 0,
      memoryLimit: 2200,
      userChars: 0,
      userLimit: 1375,
      updatedAt: '2026-12-24T00:00:00Z',
    },
    skills: [],
    checkpoints: [],
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

afterEach(() => {
  harnessBox.current = null;
  setBootstrapSwrTenantScope('');
  clearBootstrapSwrSnapshot();
  setStoredGatewayBaseUrl('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useProductStore branchFromEntry navigation & gateway scope guards', () => {
  it('merges branched session without hijacking activeSessionId when user switches session mid-flight', async () => {
    stubBrowserWindow();
    const sessA = makeSession('sess-a', 'Session A', '2026-12-24T00:02:00Z');
    const sessB = makeSession('sess-b', 'Session B', '2026-12-24T00:01:00Z');
    const branched = makeSession('sess-branch-1', 'Session A (Branch)', '2026-12-24T00:03:00Z');

    let resolveBranch!: (res: Response) => void;
    const branchPromise = new Promise<Response>((resolve) => { resolveBranch = resolve; });

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Promise.resolve(makeBootstrapResponse([sessA, sessB]));
      if (url.includes('/v1/sessions/sess-a/branch')) return branchPromise;
      if (url.includes('/v1/sessions/sess-b')) return Promise.resolve(Response.json({ ok: true, session: sessB }));
      if (url.includes('/v1/sessions/sess-a')) return Promise.resolve(Response.json({ ok: true, session: sessA }));
      if (url.includes('/v1/runs/active')) return Promise.resolve(Response.json({ ok: true, runs: [] }));
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess-a');
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');
    expect(store.activeSessionId).toBe('sess-a');

    // Start branching from sess-a, then immediately switch to sess-b before response returns
    const pendingBranch = store.branchFromEntry('sess-a', 'sess-a_u1');
    store.selectSession('sess-b');
    store = renderStore(h, 'sess-a');
    expect(store.activeSessionId).toBe('sess-b');

    resolveBranch(Response.json({ ok: true, session: branched }));
    await pendingBranch;
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');

    expect(store.activeSessionId).toBe('sess-b');
    expect(store.sessions.map((s) => s.sessionId)).toContain('sess-branch-1');
    expect(store.toasts.some((t) => t.message === '已创建分支对话')).toBe(true);
    unmountHarness(h);
  });

  it('discards stale branch response when user switches gateway via saveGatewayBaseUrl mid-flight', async () => {
    stubBrowserWindow();
    const sessA = makeSession('sess-a', 'Old Gateway Session A', '2026-12-24T00:02:00Z');
    const sessNewGw = makeSession('sess-gw-b', 'New Gateway Session', '2026-12-24T00:04:00Z');
    const staleBranch = makeSession('sess-old-branch', 'Old Gateway Branch', '2026-12-24T00:05:00Z');

    let resolveBranch!: (res: Response) => void;
    const branchPromise = new Promise<Response>((resolve) => { resolveBranch = resolve; });

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gw-b.example') && url.includes('/v1/product/bootstrap')) {
        return Promise.resolve(makeBootstrapResponse([sessNewGw]));
      }
      if (url.includes('/v1/product/bootstrap')) return Promise.resolve(makeBootstrapResponse([sessA]));
      if (url.includes('/v1/sessions/sess-a/branch')) return branchPromise;
      if (url.includes('/v1/runs/active')) return Promise.resolve(Response.json({ ok: true, runs: [] }));
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess-a');
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');
    expect(store.activeSessionId).toBe('sess-a');

    // Start branching on gateway A, then switch to gateway B before branch completes
    const pendingBranch = store.branchFromEntry('sess-a', 'sess-a_u1');
    await store.saveGatewayBaseUrl('https://gw-b.example');
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess-gw-b']);

    // Resolve stale branch from gateway A -> must be discarded completely
    resolveBranch(Response.json({ ok: true, session: staleBranch }));
    await pendingBranch;
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');

    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess-gw-b']);
    expect(store.sessions.some((s) => s.sessionId === 'sess-old-branch')).toBe(false);
    expect(store.activeSessionId).not.toBe('sess-old-branch');
    expect(store.toasts.some((t) => t.message === '已创建分支对话')).toBe(false);
    unmountHarness(h);
  });

  it('activates the new branch normally when session and gateway did not change', async () => {
    stubBrowserWindow();
    const sessA = makeSession('sess-a', 'Session A', '2026-12-24T00:02:00Z');
    const branched = makeSession('sess-branch-ok', 'Session A (Branch)', '2026-12-24T00:03:00Z');

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Promise.resolve(makeBootstrapResponse([sessA]));
      if (url.includes('/v1/sessions/sess-a/branch')) return Promise.resolve(Response.json({ ok: true, session: branched }));
      if (url.includes('/v1/runs/active')) return Promise.resolve(Response.json({ ok: true, runs: [] }));
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess-a');
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');
    expect(store.activeSessionId).toBe('sess-a');

    await store.branchFromEntry('sess-a', 'sess-a_u1');
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');

    expect(store.activeSessionId).toBe('sess-branch-ok');
    expect(store.sessions.map((s) => s.sessionId)).toContain('sess-branch-ok');
    expect(store.toasts.some((t) => t.message === '已创建分支对话')).toBe(true);
    unmountHarness(h);
  });

  it('returns null, shows toast, preserves welcome quotes/images, and avoids phantom session on createNewSession failure', async () => {
    stubBrowserWindow();
    const sessA = makeSession('sess-a', 'Session A', '2026-12-24T00:02:00Z');
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/v1/product/bootstrap')) return Promise.resolve(makeBootstrapResponse([sessA]));
      if (url.endsWith('/v1/sessions') && method === 'POST') return Promise.resolve(Response.json({ ok: false }, { status: 500 }));
      if (url.includes('/v1/runs/active')) return Promise.resolve(Response.json({ ok: true, runs: [] }));
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const h = createHarness();
    let store = renderStore(h);
    await flushMicrotasks();
    store = renderStore(h);
    expect(store.activeSessionId).toBe('');

    store.addQuote('assistant', 'keep this quote');
    store.addImageAttachments([{ id: 'img-1', name: 'diagram.png', mediaType: 'image/png', dataBase64: 'aGVsbG8=', previewUrl: 'data:image/png;base64,aGVsbG8=' }]);
    store = renderStore(h);
    expect(store.quotes).toHaveLength(1);
    expect(store.attachedImages).toHaveLength(1);

    const createdId = await store.createNewSession({ title: 'Should Fail' });
    await flushMicrotasks();
    store = renderStore(h);

    expect(createdId).toBeNull();
    expect(store.activeSessionId).toBe('');
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess-a']);
    expect(store.quotes.map((q) => q.text)).toEqual(['keep this quote']);
    expect(store.attachedImages.map((img) => img.name)).toEqual(['diagram.png']);
    expect(store.toasts.some((t) => t.message === '新建对话失败，请检查服务连接')).toBe(true);
    expect(window.localStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();
    unmountHarness(h);
  });

  it('shows error toast and does not create phantom local branch when android-standalone branch fails', async () => {
    resetAndroidLoopbackTokenCacheForTest();
    stubBrowserWindow('http://127.0.0.1:4391');
    (window as unknown as { OsmatAndroidBridge?: { getLoopbackToken: () => string } }).OsmatAndroidBridge = {
      getLoopbackToken: () => 'tok_branch_fail',
    };
    const sessA = makeSession('sess-a', 'Session A', '2026-12-24T00:02:00Z');
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/v1/android/status')) {
        return Promise.resolve(Response.json({ ok: true, version: '2.11.1', config: { defaultModel: 'm1' } }));
      }
      if (url.includes('/v1/sessions/sess-a/branch') && method === 'POST') {
        return Promise.resolve(Response.json({ ok: false, error: 'branch_failed' }, { status: 500 }));
      }
      if (url.includes('/v1/sessions/sess-a') && method === 'GET') {
        return Promise.resolve(Response.json({
          ok: true,
          session: { id: sessA.sessionId, title: sessA.title, modelId: sessA.modelId, entries: sessA.entries, updatedAt: sessA.updatedAt },
        }));
      }
      if (url.includes('/v1/sessions') && method === 'GET') {
        return Promise.resolve(Response.json({
          ok: true,
          sessions: [{ id: sessA.sessionId, title: sessA.title, modelId: sessA.modelId, entries: sessA.entries, updatedAt: sessA.updatedAt }],
        }));
      }
      if (url.endsWith('/v1/memory')) return Promise.resolve(Response.json({ ok: true, memoryMd: '', userMd: '' }));
      if (url.endsWith('/v1/skills')) return Promise.resolve(Response.json({ ok: true, skills: [] }));
      if (url.endsWith('/v1/models/probe')) return Promise.resolve(Response.json({ ok: true, models: [] }));
      if (url.includes('/v1/runs/active')) return Promise.resolve(Response.json({ ok: true, runs: [] }));
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const h = createHarness();
    let store = renderStore(h, 'sess-a');
    await store.refreshBootstrap();
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');
    expect(store.connectionMode).toBe('android-standalone');
    expect(store.activeSessionId).toBe('sess-a');

    await store.branchFromEntry('sess-a', 'sess-a_u1');
    await flushMicrotasks();
    store = renderStore(h, 'sess-a');

    expect(store.activeSessionId).toBe('sess-a');
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess-a']);
    expect(store.toasts.some((t) => t.message === '无法从此处创建分支')).toBe(true);
    expect(window.localStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();
    unmountHarness(h);
    resetAndroidLoopbackTokenCacheForTest();
  });
});
