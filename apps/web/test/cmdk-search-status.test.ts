/**
 * Behavioral regression tests for CommandPaletteModal cross-session search states:
 * - In-flight loading state during debounce and pending fetch (no false empty state)
 * - Settled zero-match empty state
 * - HTTP 500 error state with Retry recovery
 * - Rapid query edits and aborted request isolation
 * - Local matches + remote loading/error footer below role="listbox" with combobox ARIA intact
 * - Unsupported modes (platform-gateway, browser-local) and modal close reset
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cb: () => void | (() => void); cleanup?: () => void; pending: boolean }>;
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

let activeHarness: HookHarness | null = null;

function createHookHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  activeHarness = h;
  try { return fn(); } finally { activeHarness = null; }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = activeHarness!;
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    useState: (init: unknown) => {
      const h = activeHarness!;
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setState = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setState];
    },
    useRef: (init: unknown) => {
      const h = activeHarness!;
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T) => fn(),
    useContext: () => new Set<string>(),
    useId: () => 'cmdk-test-id',
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  };
});

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return { ...actual, useI18n: () => ({ locale: 'en' as const, setLocale: () => {}, t: actual.MESSAGES.en }) };
});

import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

class FakeNode {
  readonly tagName: string;
  readonly props: Record<string, unknown>;
  readonly children: FakeNode[] = [];
  readonly textParts: string[] = [];
  open = false;
  returnValue = '';
  readonly focusCalls: unknown[] = [];

  constructor(tag: string, props: Record<string, unknown>) {
    this.tagName = tag.toUpperCase();
    this.props = props;
  }
  showModal(): void { this.open = true; }
  close(): void { this.open = false; }
  focus(opts?: unknown): void { this.focusCalls.push(opts); }
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelector(): null { return null; }
  get textContent(): string {
    return [
      ...this.textParts,
      ...this.children.map((c) => c.textContent),
    ].join('');
  }
}

function buildTree(node: unknown): FakeNode | null {
  if (!node || typeof node !== 'object') return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function') {
    return buildTree((el.type as (p: Record<string, unknown>) => unknown)(el.props));
  }
  const tag = typeof el.type === 'string' ? el.type : 'fragment';
  const out = new FakeNode(tag, el.props ?? {});
  const refProp = el.props?.ref as { current?: unknown } | ((v: unknown) => void) | undefined;
  if (refProp && typeof refProp === 'object' && 'current' in refProp) refProp.current = out;
  else if (typeof refProp === 'function') refProp(out);
  const visitChildren = (kids: unknown) => {
    if (kids == null || typeof kids === 'boolean') return;
    if (typeof kids === 'string' || typeof kids === 'number') {
      out.textParts.push(String(kids));
      return;
    }
    if (Array.isArray(kids)) {
      for (const item of kids) visitChildren(item);
      return;
    }
    const built = buildTree(kids);
    if (built) out.children.push(built);
  };
  visitChildren(el.props?.children);
  return out;
}

function findNode(root: FakeNode, pred: (n: FakeNode) => boolean): FakeNode | null {
  if (pred(root)) return root;
  for (const child of root.children) {
    const found = findNode(child, pred);
    if (found) return found;
  }
  return null;
}

function setupFakeEnv() {
  vi.stubGlobal('document', {
    documentElement: { style: {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('window', {
    location: {
      hostname: 'localhost',
      port: '4390',
      pathname: '/',
      search: '',
      protocol: 'http:',
      origin: 'http://localhost:4390',
      href: 'http://localhost:4390/',
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  });
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    commandPaletteOpen: true,
    connectionMode: 'server-hub' as ConnectionRuntimeMode,
    hostCapabilities: { platform: 'windows', workspaceRoot: '/tmp/osmat' },
    sessions: [],
    skills: [],
    checkpoints: [],
    setCommandPaletteOpen: vi.fn(),
    setSessionSearchQuery: vi.fn(),
    setActivePage: vi.fn(),
    selectSession: vi.fn(),
    jumpToSessionEntry: vi.fn(async () => true),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setSettingsOpen: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => payload,
  } as unknown as Response;
}

async function flushMicrotasks(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountPalette(store: OsmatProductStore, initialMobile = false) {
  const h = createHookHarness();
  let isMobile = initialMobile;
  const render = () => {
    const tree = renderWithHarness(h, () =>
      CommandPaletteModal({ store, isMobile, themeMode: 'light', onToggleQuickTheme: () => {} }),
    );
    const root = buildTree(tree)!;
    flushEffects(h);
    return root;
  };
  const renderSettled = () => {
    render();
    return render();
  };
  const setMobile = (next: boolean) => {
    isMobile = next;
    return renderSettled();
  };
  const typeQuery = (root: FakeNode, value: string) => {
    const input = findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!;
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
    return renderSettled();
  };
  return { h, render, renderSettled, setMobile, typeQuery };
}

describe('CommandPaletteModal cross-session search loading & error states', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
  });

  it('keeps the whole mobile catalog reachable in recency order without opening the keyboard', () => {
    setupFakeEnv();
    const sessions = Array.from({ length: 116 }, (_, index) => ({
      sessionId: String(index), title: `Chat #${index}#`, modelId: 'model', updatedAt: new Date(index * 1000).toISOString(),
    })) as OsmatProductStore['sessions'];
    const { h, renderSettled } = mountPalette(makeStore({ sessions }), true);
    const root = renderSettled();
    const first = findNode(root, node => node.props.role === 'option')!;
    expect(first.textContent).toContain('Chat #115#');
    expect(first.props['aria-setsize']).toBe(116);
    expect(findNode(root, node => node.tagName === 'INPUT')?.props.autoFocus).toBe(false);
    expect(root.textContent).not.toContain('Chat #0#');
    for (let page = 0; page < 2; page++) {
      const list = findNode(renderSettled(), node => node.props.role === 'listbox')!;
      (list.props.onScroll as (event: unknown) => void)({ currentTarget: { scrollTop: 800, clientHeight: 400, scrollHeight: 1200 } });
    }
    expect(renderSettled().textContent).toContain('Chat #0#');
    unmountHarness(h);
  });

  it('shows loading state during debounce and pending fetch, and empty state only after settled zero matches', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    const deferred = createDeferred<Response>();
    globalThis.fetch = vi.fn(() => deferred.promise) as unknown as typeof fetch;

    const store = makeStore();
    const { h, renderSettled, typeQuery } = mountPalette(store);

    let root = renderSettled();
    root = typeQuery(root, 'zzzz-nomatch');

    // Immediately during 200ms debounce: loading shown, no empty-result message
    expect(root.textContent).toContain('Searching messages…');
    expect(root.textContent).not.toContain('No commands or sessions matching');
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // After 200ms debounce while fetch is still in flight: still loading
    await vi.advanceTimersByTimeAsync(220);
    root = renderSettled();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain('Searching messages…');
    expect(root.textContent).not.toContain('No commands or sessions matching');

    // After fetch settles with zero hits: empty state renders
    deferred.resolve(jsonResponse({ ok: true, query: 'zzzz-nomatch', hits: [], count: 0, offset: 0, limit: 20 }));
    await flushMicrotasks();
    root = renderSettled();
    expect(root.textContent).not.toContain('Searching messages…');
    expect(root.textContent).toContain('No commands or sessions matching "zzzz-nomatch"');

    unmountHarness(h);
  });

  it('renders error state with Retry on HTTP 500 and recovers on Retry click', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    let attempt = 0;
    const secondDeferred = createDeferred<Response>();
    globalThis.fetch = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(jsonResponse({ error: 'internal' }, 500));
      }
      return secondDeferred.promise;
    }) as unknown as typeof fetch;

    const store = makeStore();
    const { h, renderSettled, typeQuery } = mountPalette(store);

    let root = renderSettled();
    root = typeQuery(root, 'sqlite-retry');
    await vi.advanceTimersByTimeAsync(220);
    await Promise.resolve();
    root = renderSettled();

    // Error state shown, not empty state
    expect(root.textContent).toContain('Failed to search messages. Try again.');
    expect(root.textContent).not.toContain('No commands or sessions matching');

    const retryBtn = findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Retry');
    expect(retryBtn).not.toBeNull();

    // Click Retry -> back to loading immediately
    (retryBtn!.props.onClick as () => void)();
    root = renderSettled();
    expect(root.textContent).toContain('Searching messages…');
    expect(root.textContent).not.toContain('Failed to search messages. Try again.');

    await vi.advanceTimersByTimeAsync(220);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    // Resolve retry with a hit -> renders in listbox
    secondDeferred.resolve(jsonResponse({
      ok: true,
      query: 'sqlite-retry',
      hits: [{
        sessionId: 'sess-1',
        title: 'SQLite Recovery',
        updatedAt: '2026-12-26T10:00:00.000Z',
        snippet: 'Recovered sqlite-retry hit',
        entryId: 'e-1',
      }],
      count: 1,
      offset: 0,
      limit: 20,
    }));
    await flushMicrotasks();
    root = renderSettled();

    const listbox = findNode(root, (n) => n.props.role === 'listbox');
    expect(listbox).not.toBeNull();
    expect(root.textContent).toContain('SQLite Recovery');
    expect(root.textContent).not.toContain('Searching messages…');
    expect(root.textContent).not.toContain('Failed to search messages. Try again.');

    unmountHarness(h);
  });

  it('ignores aborted/superseded requests without flashing empty state or false errors', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    const first = createDeferred<Response>();
    const second = createDeferred<Response>();
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((_url: unknown, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return signals.length === 1 ? first.promise : second.promise;
    }) as unknown as typeof fetch;

    const store = makeStore();
    const { h, renderSettled, typeQuery } = mountPalette(store);

    let root = renderSettled();
    root = typeQuery(root, 'qqq1');
    await vi.advanceTimersByTimeAsync(220);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    // User edits query while first request is still in flight
    root = typeQuery(root, 'qqq12');
    expect(signals[0]!.aborted).toBe(true);
    expect(root.textContent).toContain('Searching messages…');
    expect(root.textContent).not.toContain('No commands or sessions matching');

    // Stale first request fails with HTTP 500 after being aborted
    first.resolve(jsonResponse({ error: 'stale' }, 500));
    await flushMicrotasks();
    root = renderSettled();
    expect(root.textContent).toContain('Searching messages…');
    expect(root.textContent).not.toContain('Failed to search messages. Try again.');

    // Second request fires and succeeds
    await vi.advanceTimersByTimeAsync(220);
    second.resolve(jsonResponse({ ok: true, query: 'qqq12', hits: [], count: 0, offset: 0, limit: 20 }));
    await flushMicrotasks();
    root = renderSettled();
    expect(root.textContent).toContain('No commands or sessions matching "qqq12"');

    unmountHarness(h);
  });

  it('renders loading and error footer below role=listbox when local items match, keeping combobox ARIA intact', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    let callCount = 0;
    globalThis.fetch = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(jsonResponse({ error: 'boom' }, 500));
      return Promise.resolve(jsonResponse({
        ok: true,
        query: 'settings',
        hits: [{
          sessionId: 'sess-settings',
          title: 'Settings Discussion',
          updatedAt: '2026-12-26T10:00:00.000Z',
          snippet: 'Check settings config',
          entryId: 'e-2',
        }],
        count: 1,
        offset: 0,
        limit: 20,
      }));
    }) as unknown as typeof fetch;

    const store = makeStore();
    const { h, renderSettled, typeQuery } = mountPalette(store);

    let root = renderSettled();
    root = typeQuery(root, 'settings');

    // Local command matches "settings", so listbox is present AND loading footer is below it
    let listbox = findNode(root, (n) => n.props.role === 'listbox');
    let input = findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!;
    let footer = findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-footer'));
    expect(listbox).not.toBeNull();
    expect(input.props['aria-controls']).toBe(listbox!.props.id);
    expect(input.props['aria-expanded']).toBe(true);
    expect(footer).not.toBeNull();
    expect(footer!.textContent).toContain('Searching messages…');
    // Footer must NOT be inside role="listbox"
    expect(findNode(listbox!, (n) => String(n.props.className ?? '').includes('cmdk-search-footer'))).toBeNull();

    // First fetch returns 500 -> error footer with Retry below listbox
    await vi.advanceTimersByTimeAsync(220);
    await Promise.resolve();
    root = renderSettled();
    listbox = findNode(root, (n) => n.props.role === 'listbox');
    footer = findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-footer-error'));
    expect(listbox).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(footer!.textContent).toContain('Failed to search messages. Try again.');

    const retryBtn = findNode(footer!, (n) => n.tagName === 'BUTTON' && n.textContent === 'Retry');
    expect(retryBtn).not.toBeNull();
    (retryBtn!.props.onClick as () => void)();
    root = renderSettled();
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-footer'))?.textContent).toContain('Searching messages…');
    await vi.advanceTimersByTimeAsync(220);
    await flushMicrotasks();
    root = renderSettled();

    // Retry succeeds -> footer clears and remote message hit is appended to listbox
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-footer'))).toBeNull();
    expect(root.textContent).toContain('Settings Discussion');

    unmountHarness(h);
  });

  it('keeps immediate empty state without calling fetch in unsupported modes (platform-gateway, browser-local)', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    globalThis.fetch = vi.fn() as unknown as typeof fetch;

    for (const mode of ['platform-gateway', 'browser-local'] as const) {
      const store = makeStore({ connectionMode: mode });
      const { h, renderSettled, typeQuery } = mountPalette(store);
      let root = renderSettled();
      root = typeQuery(root, 'zzzz-unsupported');
      await vi.advanceTimersByTimeAsync(250);
      root = renderSettled();

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(root.textContent).not.toContain('Searching messages…');
      expect(root.textContent).toContain('No commands or sessions matching "zzzz-unsupported"');
      unmountHarness(h);
    }
  });

  it('does not blacklist subsequent searches after 404 and resets state when modal closes', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    let call = 0;
    globalThis.fetch = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.resolve(jsonResponse({ error: 'not_found' }, 404));
      return Promise.resolve(jsonResponse({ ok: true, query: 'next-query', hits: [], count: 0, offset: 0, limit: 20 }));
    }) as unknown as typeof fetch;

    const store = makeStore();
    const { h, renderSettled, typeQuery } = mountPalette(store);

    let root = renderSettled();
    root = typeQuery(root, 'first-404');
    await vi.advanceTimersByTimeAsync(220);
    await Promise.resolve();
    root = renderSettled();
    expect(root.textContent).toContain('Failed to search messages. Try again.');

    // Subsequent query still fires fetch (no blacklisting)
    root = typeQuery(root, 'next-query');
    await vi.advanceTimersByTimeAsync(220);
    await Promise.resolve();
    root = renderSettled();
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain('No commands or sessions matching "next-query"');

    // Closing modal resets search state to idle
    (store as { commandPaletteOpen: boolean }).commandPaletteOpen = false;
    root = renderSettled();
    expect(root.textContent).not.toContain('Searching messages…');
    expect(root.textContent).not.toContain('Failed to search messages. Try again.');

    unmountHarness(h);
  });

  it('recovers from mobile actionsOnly on desktop resize, resumes cross-session search, and stays clean on mobile return', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    const fetchSpy = vi.fn(() => Promise.resolve(jsonResponse({
      ok: true,
      query: 'alpha',
      hits: [{
        sessionId: 'sess-alpha',
        title: 'Alpha Deep Dive',
        updatedAt: '2026-12-26T10:00:00.000Z',
        snippet: 'Matched alpha message',
        entryId: 'e-alpha',
      }],
      count: 1,
      offset: 0,
      limit: 20,
    })));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const store = makeStore({
      sessions: [{
        sessionId: 'sess-alpha',
        title: 'Alpha Session',
        modelId: 'model',
        updatedAt: '2026-12-26T10:00:00.000Z',
      }] as OsmatProductStore['sessions'],
    });
    const { h, renderSettled, setMobile, typeQuery } = mountPalette(store, true);

    let root = renderSettled();
    const actionsBtn = findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Actions')!;
    (actionsBtn.props.onClick as () => void)();
    root = renderSettled();

    // In mobile Actions mode: session hits & cross-session search are suppressed
    root = typeQuery(root, 'alpha');
    await vi.advanceTimersByTimeAsync(250);
    root = renderSettled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain('Alpha Session');
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-filter'))).toBeNull();

    // Widen to desktop: immediately exits actionsOnly, restores sessions & sidebar filter, and resumes cross-session search
    root = setMobile(false);
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-modes'))).toBeNull();
    expect(findNode(root, (n) => n.tagName === 'INPUT')?.props.placeholder).toBe('Search chats and messages');
    expect(root.textContent).toContain('Alpha Session');
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-filter'))).not.toBeNull();

    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    root = renderSettled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain('Alpha Deep Dive');

    // Return to mobile: starts clean in Chats mode (actionsOnly was reset, not stale)
    root = setMobile(true);
    const chatsBtn = findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Chats')!;
    const mobileActionsBtn = findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Actions')!;
    expect(chatsBtn.props['aria-pressed']).toBe(true);
    expect(mobileActionsBtn.props['aria-pressed']).toBe(false);
    expect(root.textContent).toContain('Alpha Session');

    // Reopening a kept-mounted mobile dialog also resets actionsOnly
    (mobileActionsBtn.props.onClick as () => void)();
    root = renderSettled();
    expect(findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Actions')!.props['aria-pressed']).toBe(true);
    (store as { commandPaletteOpen: boolean }).commandPaletteOpen = false;
    renderSettled();
    (store as { commandPaletteOpen: boolean }).commandPaletteOpen = true;
    root = renderSettled();
    expect(findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Chats')!.props['aria-pressed']).toBe(true);
    expect(findNode(root, (n) => n.tagName === 'BUTTON' && n.textContent === 'Actions')!.props['aria-pressed']).toBe(false);

    unmountHarness(h);
  });

  it('shows clear button for prefilled, typed, and whitespace queries, clears without mutating store, aborts pending search, and refocuses input', async () => {
    setupFakeEnv();
    vi.useFakeTimers();
    const deferred = createDeferred<Response>();
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((_url: unknown, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return deferred.promise;
    }) as unknown as typeof fetch;

    const store = makeStore({ sessionSearchQuery: 'prefilled' });
    const { h, renderSettled, typeQuery } = mountPalette(store, false);

    // Prefilled store.sessionSearchQuery immediately shows clear button before close button
    let root = renderSettled();
    const searchRow = findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-row'))!;
    const clearBtn = findNode(searchRow, (n) => String(n.props.className ?? '').includes('cmdk-search-clear'));
    const closeBtn = findNode(searchRow, (n) => String(n.props.className ?? '').includes('remote-modal-close'));
    expect(clearBtn).not.toBeNull();
    expect(clearBtn!.props['aria-label']).toBe('Clear search');
    expect(searchRow.children.indexOf(clearBtn!)).toBeLessThan(searchRow.children.indexOf(closeBtn!));

    // Start in-flight search, then click clear
    await vi.advanceTimersByTimeAsync(220);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    const inputBeforeClear = findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!;
    (clearBtn!.props.onClick as () => void)();
    root = renderSettled();

    expect(signals[0]!.aborted).toBe(true);
    expect(findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!.props.value).toBe('');
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-clear'))).toBeNull();
    expect(inputBeforeClear.focusCalls).toEqual([{ preventScroll: true }]);
    expect(store.setSessionSearchQuery).not.toHaveBeenCalled();
    expect(store.sessionSearchQuery).toBe('prefilled');

    // Whitespace-only query also displays clear button and clears cleanly
    root = typeQuery(root, '   ');
    const wsClear = findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-clear'));
    expect(wsClear).not.toBeNull();
    const inputBeforeWsClear = findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!;
    (wsClear!.props.onClick as () => void)();
    root = renderSettled();
    expect(findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!.props.value).toBe('');
    expect(findNode(root, (n) => String(n.props.className ?? '').includes('cmdk-search-clear'))).toBeNull();
    expect(inputBeforeWsClear.focusCalls).toEqual([{ preventScroll: true }]);

    unmountHarness(h);
  });
});
