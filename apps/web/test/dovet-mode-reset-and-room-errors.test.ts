/**
 * Regression tests for Dovet connection-mode isolation & reset, AbortSignal config cancellation,
 * loadingRoom concurrency guards, per-room HTTP error tracking, and DovetStage error UI
 * (`dovet-mode-reset-and-room-errors.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
let mockLocale: 'en' | 'zh' = 'en';

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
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
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mockLocale, t: { backToList: 'Back' }, setLocale: () => {} }),
}));

vi.mock('../src/utils/useChatViewportStage', () => ({
  useOsmatChatViewportStage: () => ({}),
}));

const clientMocks = vi.hoisted(() => ({
  fetchDovetPluginConfig: vi.fn(),
  fetchDovetChannels: vi.fn(),
  fetchDovetMessages: vi.fn(),
  subscribeDovetLiveStream: vi.fn(),
}));

vi.mock('../src/lib/dovetPluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/dovetPluginClient')>();
  return {
    ...actual,
    fetchDovetPluginConfig: clientMocks.fetchDovetPluginConfig,
    fetchDovetChannels: clientMocks.fetchDovetChannels,
    fetchDovetMessages: clientMocks.fetchDovetMessages,
    subscribeDovetLiveStream: clientMocks.subscribeDovetLiveStream,
  };
});

import type { DovetLiveStreamEvent, DovetMessageItem, PublicDovetPluginConfig } from '@osmat/protocol';
import { DovetStage, type DovetStageProps } from '../src/components/DovetStage';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import {
  isDovetModeBlocked,
  useDovetPluginStore,
  type DovetPluginStore,
} from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as AnyEl;
    if (predicate(el)) out.push(el);
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && 'props' in node) {
    return collectText((node as AnyEl).props.children as ReactNode);
  }
  return '';
}

function makeDovetStore(overrides: Partial<DovetPluginStore> = {}): DovetPluginStore {
  return {
    config: { ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: true },
    configLoaded: true,
    channels: [
      { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: 'Relay', accent: 'osmanthus', pinned: true, builtin: true },
    ],
    activeRoom: 'osmat',
    serviceRevision: 1,
    roomScopeKey: 'dovet:test:osmat',
    roomPages: new Map(),
    roomErrors: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'live',
    loadingRoom: false,
    loadingOlderRooms: new Set(),
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: vi.fn(),
    reloadConfig: vi.fn(async () => {}),
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, serverUrl: 'https://relay.example.com', latencyMs: 12 })),
    refreshRoom: vi.fn(async () => {}),
    refreshChannels: vi.fn(async () => {}),
    reconnectStream: vi.fn(),
    loadOlderMessages: vi.fn(async () => {}),
    sendText: vi.fn(async () => true),
    deliverFile: vi.fn(async () => true),
    uploadFiles: vi.fn(async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] })),
    pullMessageToWorkspace: vi.fn(async () => null),
    createChannel: vi.fn(async () => true),
    deleteChannel: vi.fn(async () => true),
    revokeMessage: vi.fn(async () => true),
    markRoomRead: vi.fn(),
    ...overrides,
  };
}

function makeProductStore(): OsmatProductStore {
  return {
    selectedWorkspacePath: '/tmp/osmat-demo-workspace',
    addQuote: vi.fn(),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  mockLocale = 'en';
  vi.clearAllMocks();
});

describe('useDovetPluginStore mode isolation, abort & reset', () => {
  it('aborts in-flight config loads, resets state to defaults, and emits zero SSE/poll calls in browser-local and platform-gateway', async () => {
    expect(isDovetModeBlocked('browser-local')).toBe(true);
    expect(isDovetModeBlocked('platform-gateway')).toBe(true);
    expect(isDovetModeBlocked('server-hub')).toBe(false);

    for (const blockedMode of ['platform-gateway', 'browser-local'] as const) {
      vi.clearAllMocks();
      const unsub = vi.fn();
      let streamHandler: ((ev: DovetLiveStreamEvent) => void) | null = null;
      clientMocks.subscribeDovetLiveStream.mockImplementation((opts: { onEvent: (ev: DovetLiveStreamEvent) => void }) => {
        streamHandler = opts.onEvent;
        return unsub;
      });
      clientMocks.fetchDovetChannels.mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          ok: true,
          channels: [
            { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: 'Relay', accent: 'osmanthus', pinned: true, builtin: true },
            { room: 'team', title: 'Team', kind: 'meeting', subtitle: '', accent: 'violet', pinned: false, builtin: false },
          ],
        },
      });
      clientMocks.fetchDovetMessages.mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          ok: true,
          items: [{ id: 1, room: 'osmat', type: 'text', text: 'hello', sender: 'phone', time: 1700000000 }],
          hasMore: false,
        },
      });
      clientMocks.fetchDovetPluginConfig.mockResolvedValue({
        ...DEFAULT_DOVET_PUBLIC_CONFIG,
        enabled: true,
        effectiveServerUrl: 'https://relay.example.com',
      });

      let mode: string = 'server-hub';
      const h = createHookHarness();
      const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
        connectionMode: mode,
        isDovetStageActive: false,
        onToast: vi.fn(),
      }));

      let store = renderStore();
      flushEffects(h);
      await flushMicrotasks();
      store = renderStore();
      flushEffects(h);
      await flushMicrotasks();

      // Receive unread message in team room so unreadByRoom is non-empty
      streamHandler?.({
        type: 'receive',
        message: { id: 2, room: 'team', type: 'text', text: 'ping', sender: 'phone', time: 1700000001 },
      });
      store = renderStore();
      expect(store.config.enabled).toBe(true);
      expect(store.roomPages.size).toBeGreaterThan(0);
      expect(store.totalUnread).toBe(1);
      expect(clientMocks.subscribeDovetLiveStream).toHaveBeenCalledTimes(1);

      // Now switch to blockedMode while a slow config load is also in flight
      let resolveSlowConfig!: (cfg: PublicDovetPluginConfig) => void;
      let capturedSignal: AbortSignal | undefined;
      clientMocks.fetchDovetPluginConfig.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise<PublicDovetPluginConfig>((resolve) => { resolveSlowConfig = resolve; });
      });
      void store.reloadConfig();
      expect(capturedSignal?.aborted).toBe(false);

      clientMocks.fetchDovetChannels.mockClear();
      clientMocks.fetchDovetMessages.mockClear();
      clientMocks.subscribeDovetLiveStream.mockClear();

      mode = blockedMode;
      store = renderStore();
      flushEffects(h);
      await flushMicrotasks();
      store = renderStore();

      expect(capturedSignal?.aborted).toBe(true);
      expect(unsub).toHaveBeenCalledTimes(1);
      expect(store.config).toEqual(DEFAULT_DOVET_PUBLIC_CONFIG);
      expect(store.roomPages.size).toBe(0);
      expect(store.unreadByRoom.size).toBe(0);
      expect(store.streamState).toBe('idle');

      // Late resolution of aborted config load must be ignored
      resolveSlowConfig({ ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: true, effectiveServerUrl: 'https://stale.example.com' });
      await flushMicrotasks();
      store = renderStore();
      expect(store.config.enabled).toBe(false);

      // Direct calls in blocked mode must produce zero network / SSE calls
      await store.refreshChannels();
      await store.refreshRoom('osmat');
      store.reconnectStream?.();
      store = renderStore();
      flushEffects(h);
      expect(clientMocks.fetchDovetChannels).not.toHaveBeenCalled();
      expect(clientMocks.fetchDovetMessages).not.toHaveBeenCalled();
      expect(clientMocks.subscribeDovetLiveStream).not.toHaveBeenCalled();

      unmountHarness(h);
    }
  });

  it('aborts in-flight config fetch on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    clientMocks.fetchDovetPluginConfig.mockImplementation((opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise(() => {});
    });

    const h = createHookHarness();
    renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: true,
      onToast: vi.fn(),
    }));
    flushEffects(h);
    expect(capturedSignal?.aborted).toBe(false);

    unmountHarness(h);
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe('useDovetPluginStore loadingRoom race & per-room error tracking', () => {
  it('guards loadingRoom by activeRoomRef and per-room refresh sequence during rapid room switches', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue({
      ...DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: true,
    });
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, status: 200, data: { ok: true, channels: [] } });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(vi.fn());

    type PendingFetch = { room: string; resolve: (v: unknown) => void };
    const pending: PendingFetch[] = [];
    clientMocks.fetchDovetMessages.mockImplementation(({ room }: { room: string }) => new Promise((resolve) => {
      pending.push({ room, resolve });
    }));

    const h = createHookHarness();
    const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: false,
      onToast: vi.fn(),
    }));

    let store = renderStore();
    flushEffects(h);
    await flushMicrotasks();
    store = renderStore();
    flushEffects(h);
    pending.length = 0;

    // Select roomA (starts slow load), then immediately switch to roomB
    store.selectRoom('roomA');
    store = renderStore();
    expect(store.activeRoom).toBe('roomA');
    expect(store.loadingRoom).toBe(true);

    store.selectRoom('roomB');
    store = renderStore();
    expect(store.activeRoom).toBe('roomB');
    expect(store.loadingRoom).toBe(true);
    expect(pending.map((p) => p.room)).toEqual(['roomA', 'roomB']);

    // Stale roomA response finishes first: must NOT clear loadingRoom for active roomB
    pending[0]!.resolve({ ok: true, status: 200, data: { ok: true, items: [], hasMore: false } });
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(true);

    // Trigger a second refresh on roomB before the first roomB completes
    const secondRefresh = store.refreshRoom('roomB');
    expect(pending).toHaveLength(3);

    // First (superseded) roomB response finishes: must NOT clear loadingRoom
    pending[1]!.resolve({ ok: true, status: 200, data: { ok: true, items: [], hasMore: false } });
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(true);

    // Latest roomB response finishes: now loadingRoom clears
    pending[2]!.resolve({ ok: true, status: 200, data: { ok: true, items: [], hasMore: false } });
    await secondRefresh;
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(false);

    unmountHarness(h);
  });

  it('clears loadingRoom when a silent refresh overlaps a foreground refresh on the active room', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue({
      ...DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: true,
    });
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, status: 200, data: { ok: true, channels: [] } });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(vi.fn());

    const pending: Array<{ room: string; resolve: (v: unknown) => void }> = [];
    clientMocks.fetchDovetMessages.mockImplementation(({ room }: { room: string }) => new Promise((resolve) => {
      pending.push({ room, resolve });
    }));

    const h = createHookHarness();
    const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: false,
      onToast: vi.fn(),
    }));

    let store = renderStore();
    flushEffects(h);
    await flushMicrotasks();
    store = renderStore();
    flushEffects(h);
    pending.length = 0;

    // Order A: foreground finishes first, silent finishes second
    const fg1 = store.refreshRoom('osmat');
    store = renderStore();
    expect(store.loadingRoom).toBe(true);

    const silent1 = store.refreshRoom('osmat', { silent: true });
    expect(pending).toHaveLength(2);

    pending[0]!.resolve({
      ok: true,
      status: 200,
      data: { ok: true, items: [{ id: 1, room: 'osmat', type: 'text', text: 'stale', sender: 'phone', time: 1 }], hasMore: false },
    });
    await fg1;
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(false);
    expect(store.roomPages.get('osmat')).toBeUndefined();

    pending[1]!.resolve({
      ok: true,
      status: 200,
      data: { ok: true, items: [{ id: 2, room: 'osmat', type: 'text', text: 'fresh', sender: 'phone', time: 2 }], hasMore: false },
    });
    await silent1;
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(false);
    expect(store.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([2]);

    // Order B: silent finishes first, foreground finishes second
    pending.length = 0;
    const fg2 = store.refreshRoom('osmat');
    store = renderStore();
    expect(store.loadingRoom).toBe(true);

    const silent2 = store.refreshRoom('osmat', { silent: true });
    expect(pending).toHaveLength(2);

    pending[1]!.resolve({
      ok: true,
      status: 200,
      data: { ok: true, items: [{ id: 3, room: 'osmat', type: 'text', text: 'newer', sender: 'phone', time: 3 }], hasMore: false },
    });
    await silent2;
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(true);
    expect(store.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([3]);

    pending[0]!.resolve({
      ok: true,
      status: 200,
      data: { ok: true, items: [{ id: 4, room: 'osmat', type: 'text', text: 'older', sender: 'phone', time: 4 }], hasMore: false },
    });
    await fg2;
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(false);
    expect(store.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([3]);

    unmountHarness(h);
  });

  it('clears loadingRoom when channelRemoved switches away from the active room during a foreground refresh', async () => {
    let streamHandler: ((ev: DovetLiveStreamEvent) => void) | null = null;
    clientMocks.subscribeDovetLiveStream.mockImplementation((opts: { onEvent: (ev: DovetLiveStreamEvent) => void }) => {
      streamHandler = opts.onEvent;
      return vi.fn();
    });
    clientMocks.fetchDovetPluginConfig.mockResolvedValue({
      ...DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: true,
    });
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, status: 200, data: { ok: true, channels: [] } });

    const pending: Array<{ room: string; resolve: (v: unknown) => void }> = [];
    clientMocks.fetchDovetMessages.mockImplementation(({ room }: { room: string }) => new Promise((resolve) => {
      pending.push({ room, resolve });
    }));

    const h = createHookHarness();
    const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: false,
      onToast: vi.fn(),
    }));

    let store = renderStore();
    flushEffects(h);
    await flushMicrotasks();
    store = renderStore();
    flushEffects(h);
    pending.length = 0;

    store.selectRoom('team');
    store = renderStore();
    expect(store.activeRoom).toBe('team');
    expect(store.loadingRoom).toBe(true);

    // Removing a different room must not clear loadingRoom for active room 'team'
    streamHandler?.({ type: 'channelRemoved', room: 'other' });
    store = renderStore();
    expect(store.activeRoom).toBe('team');
    expect(store.loadingRoom).toBe(true);

    // Removing the active room immediately clears loadingRoom and falls back to 'osmat'
    streamHandler?.({ type: 'channelRemoved', room: 'team' });
    store = renderStore();
    expect(store.activeRoom).toBe('osmat');
    expect(store.loadingRoom).toBe(false);

    // Settling the orphaned in-flight request keeps loadingRoom false
    pending[0]!.resolve({ ok: true, status: 200, data: { ok: true, items: [], hasMore: false } });
    await flushMicrotasks();
    store = renderStore();
    expect(store.loadingRoom).toBe(false);

    unmountHarness(h);
  });

  it('records HTTP 401/429/5xx/timeout room errors even on silent refreshes and clears on subsequent success', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue({
      ...DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: true,
    });
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, status: 200, data: { ok: true, channels: [] } });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(vi.fn());
    clientMocks.fetchDovetMessages.mockResolvedValue({ ok: true, status: 200, data: { ok: true, items: [], hasMore: false } });

    const onToast = vi.fn();
    const h = createHookHarness();
    const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: false,
      onToast,
    }));

    let store = renderStore();
    flushEffects(h);
    await flushMicrotasks();
    store = renderStore();
    flushEffects(h);
    await flushMicrotasks();

    const errorCases = [
      { status: 401, code: 'HTTP_401', message: 'Unauthorized (401)' },
      { status: 429, code: 'HTTP_429', message: 'Rate limited (429)' },
      { status: 503, code: 'HTTP_503', message: 'Relay unavailable (503)' },
      { status: 0, code: 'NETWORK_ERROR', message: 'Request timed out' },
    ];

    for (const errCase of errorCases) {
      onToast.mockClear();
      clientMocks.fetchDovetMessages.mockResolvedValueOnce({ ok: false, data: null, ...errCase });
      await store.refreshRoom('osmat', { silent: true });
      store = renderStore();
      expect(store.roomErrors?.get('osmat')).toBe(errCase.message);
      expect(onToast).not.toHaveBeenCalled();
    }

    // Subsequent success clears roomErrors for that room
    clientMocks.fetchDovetMessages.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        ok: true,
        items: [{ id: 10, room: 'osmat', type: 'text', text: 'recovered', sender: 'phone', time: 1700000010 }],
        hasMore: false,
      },
    });
    await store.refreshRoom('osmat');
    store = renderStore();
    expect(store.roomErrors?.has('osmat')).toBe(false);
    expect(store.roomPages.get('osmat')?.items).toHaveLength(1);

    unmountHarness(h);
  });
});

describe('DovetStage roomError UI rendering', () => {
  it('renders error alert with Retry, Reconnect, and Dovet Settings instead of empty onboarding when roomError is present', () => {
    const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;

    for (const locale of ['en', 'zh'] as const) {
      mockLocale = locale;
      const refreshRoom = vi.fn(async () => {});
      const reconnectStream = vi.fn();
      const onOpenSettings = vi.fn();
      const h = createHookHarness();
      const tree = renderWithHarness(h, () => DovetStageInner({
        store: makeProductStore(),
        dovetPlugin: makeDovetStore({
          streamState: 'live',
          roomPages: new Map(),
          roomErrors: new Map([['osmat', 'HTTP 401 Unauthorized']]),
          refreshRoom,
          reconnectStream,
        }),
        isMobile: false,
        onOpenSettings,
        onBringToChat: vi.fn(),
      }));

      const fullText = collectText(tree);
      expect(fullText).not.toContain('Ready for Cross-Device Transfer');
      expect(fullText).not.toContain('随时开始跨端互传');
      expect(fullText).toContain('HTTP 401 Unauthorized');

      const alerts = collectElements(tree, (el) => el.props.role === 'alert');
      expect(alerts).toHaveLength(1);
      expect(String(alerts[0].props.className)).toContain('dovet-empty-error');

      const buttons = collectElements(alerts[0], (el) => el.type === 'button');
      expect(buttons).toHaveLength(3);
      expect(collectText(buttons[0])).toContain(locale === 'en' ? 'Retry' : '重试');
      expect(collectText(buttons[1])).toContain(locale === 'en' ? 'Reconnect' : '重新连接');
      expect(collectText(buttons[2])).toContain(locale === 'en' ? 'Dovet Settings' : 'Dovet 设置');

      (buttons[0].props.onClick as () => void)();
      (buttons[1].props.onClick as () => void)();
      (buttons[2].props.onClick as () => void)();
      expect(refreshRoom).toHaveBeenCalledWith('osmat');
      expect(reconnectStream).toHaveBeenCalledTimes(1);
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
    }
  });

  it('renders inline error bar above loaded messages with Retry, Reconnect, and Dovet Settings when roomError occurs', () => {
    mockLocale = 'en';
    const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;
    const refreshRoom = vi.fn(async () => {});
    const reconnectStream = vi.fn();
    const onOpenSettings = vi.fn();
    const msg: DovetMessageItem = {
      id: 77,
      room: 'osmat',
      type: 'text',
      text: 'Cached note',
      sender: 'phone',
      time: 1700000077,
    };

    const h = createHookHarness();
    const tree = renderWithHarness(h, () => DovetStageInner({
      store: makeProductStore(),
      dovetPlugin: makeDovetStore({
        streamState: 'live',
        roomPages: new Map([['osmat', { items: [msg], hasMore: false }]]),
        roomErrors: new Map([['osmat', 'Relay HTTP 503']]),
        refreshRoom,
        reconnectStream,
      }),
      isMobile: false,
      onOpenSettings,
      onBringToChat: vi.fn(),
    }));

    const streamBody = collectElements(tree, (el) => el.props.className === 'dovet-stream-body')[0];
    const bodyChildren = (Array.isArray(streamBody.props.children)
      ? streamBody.props.children
      : [streamBody.props.children]).filter(Boolean);
    const firstChild = bodyChildren[0] as AnyEl;
    expect(firstChild.props.role).toBe('alert');
    expect(String(firstChild.props.className)).toContain('dovet-stream-error-bar');
    expect(collectText(firstChild)).toContain('Relay HTTP 503');

    const articles = collectElements(streamBody, (el) => el.type === 'article');
    expect(articles).toHaveLength(1);
    expect(collectText(articles[0])).toContain('Cached note');

    const buttons = collectElements(firstChild, (el) => el.type === 'button');
    expect(buttons).toHaveLength(3);
    (buttons[0].props.onClick as () => void)();
    (buttons[1].props.onClick as () => void)();
    (buttons[2].props.onClick as () => void)();
    expect(refreshRoom).toHaveBeenCalledWith('osmat');
    expect(reconnectStream).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
