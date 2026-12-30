/**
 * Behavioral regression tests for Dovet pagination, revoke sync, unread accounting,
 * first-visit anchor backfill, concurrency guard, and DovetStage scroll anchoring
 * (`dovet-pagination-revoke-unread-anchor.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DovetMessageItem } from '@osmat/protocol';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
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
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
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
  useI18n: () => ({ locale: 'en', setLocale: () => {} }),
}));

const keepHistoryPositionMock = vi.fn();
vi.mock('../src/utils/useChatViewportStage', () => ({
  useOsmatChatViewportStage: () => ({
    showScrollToBottom: false,
    notifyStreamingFrame: vi.fn(),
    scrollToBottom: vi.fn(),
    keepHistoryPosition: keepHistoryPositionMock,
  }),
}));

let sseOnEvent: ((ev: unknown) => void) | null = null;
let sseOnError: ((err: { closed: boolean }) => void) | null = null;
let fetchMessagesImpl:
  | ((params: { room: string; beforeId?: number; limit?: number }) => Promise<{
      ok: boolean;
      data?: { items: DovetMessageItem[]; hasMore: boolean };
    }>)
  | null = null;

vi.mock('../src/lib/dovetPluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/dovetPluginClient')>();
  return {
    ...actual,
    fetchDovetPluginConfig: vi.fn(async () => ({
      ...actual.DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: true,
      effectiveServerUrl: 'https://relay.test',
      senderId: 'pc',
      defaultRoom: 'osmat',
    })),
    fetchDovetChannels: vi.fn(async () => ({
      ok: true,
      data: {
        channels: [
          { room: '', title: 'Device Pair', kind: 'device_pair', subtitle: '', accent: 'blue', pinned: true, builtin: true },
          { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: '', accent: 'osmanthus', pinned: true, builtin: true },
          { room: 'room-b', title: 'Room B', kind: 'custom', subtitle: '', accent: 'slate', pinned: false, builtin: false },
        ],
      },
    })),
    fetchDovetMessages: vi.fn(async (params: { room: string; beforeId?: number; limit?: number }) => {
      if (fetchMessagesImpl) return fetchMessagesImpl(params);
      return { ok: true, data: { items: [], hasMore: false } };
    }),
    subscribeDovetLiveStream: vi.fn((opts: { onEvent: (ev: unknown) => void; onError?: (err: { closed: boolean }) => void }) => {
      sseOnEvent = opts.onEvent;
      sseOnError = opts.onError ?? null;
      return () => {
        sseOnEvent = null;
        sseOnError = null;
      };
    }),
    revokeDovetMessageRemote: vi.fn(async () => ({ ok: true })),
  };
});

import { DovetStage, type DovetStageProps } from '../src/components/DovetStage';
import { DEFAULT_DOVET_PUBLIC_CONFIG, fetchDovetChannels } from '../src/lib/dovetPluginClient';
import { mergeOlderRoomPage, refreshRoomPage } from '../src/state/dovetRoomPageModel';
import { useDovetPluginStore, type DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';
import { resolveReadingTop } from '../src/utils/chatViewportStage';
import { resetScrollPositionMemory, saveScrollPosition } from '../src/utils/experienceContinuity';

const mkItem = (id: number, room = 'osmat', sender = 'phone'): DovetMessageItem => ({
  id,
  room,
  type: 'text',
  text: `msg-${id}`,
  sender,
  time: id,
});

function renderStore(h: HookHarness, active = true) {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  const store = useDovetPluginStore({
    connectionMode: 'direct',
    isDovetStageActive: active,
    onToast: () => {},
  });
  activeHarness = null;
  for (const eff of h.pendingEffects) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
  return store;
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) walk(child);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) out.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return out;
}

describe('Dovet pagination, revoke sync, unread counts, and scroll anchor', () => {
  afterEach(() => {
    activeHarness = null;
    sseOnEvent = null;
    sseOnError = null;
    fetchMessagesImpl = null;
    vi.mocked(fetchDovetChannels).mockClear();
    keepHistoryPositionMock.mockReset();
    resetScrollPositionMemory();
  });

  it('merges fetched older page and updates hasMore when oldestId is revoked in flight', async () => {
    const h = createHookHarness();
    let resolveOlder!: (v: { ok: boolean; data: { items: DovetMessageItem[]; hasMore: boolean } }) => void;
    fetchMessagesImpl = async ({ beforeId }) => {
      if (beforeId === undefined) {
        return { ok: true, data: { items: [10, 11, 12].map((id) => mkItem(id)), hasMore: true } };
      }
      return new Promise((r) => { resolveOlder = r; });
    };

    renderStore(h, true);
    await Promise.resolve();
    await Promise.resolve();
    let st = renderStore(h, true);
    await st.refreshRoom('osmat', { silent: true });
    st = renderStore(h, true);
    expect(st.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([10, 11, 12]);

    const pendingOlder = st.loadOlderMessages('osmat');
    st = renderStore(h, true);
    expect(st.loadingOlderRooms?.has('osmat')).toBe(true);

    // Revoke both oldestId (#10) and an item in the fetched older page (#8) while in flight
    sseOnEvent?.({ type: 'revoke', room: 'osmat', id: 10 });
    sseOnEvent?.({ type: 'revoke', room: 'osmat', id: 8 });
    st = renderStore(h, true);
    expect(st.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([11, 12]);

    resolveOlder({ ok: true, data: { items: [7, 8, 9].map((id) => mkItem(id)), hasMore: false } });
    await pendingOlder;
    st = renderStore(h, true);

    expect(st.loadingOlderRooms?.has('osmat')).toBe(false);
    expect(st.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([7, 9, 11, 12]);
    expect(st.roomPages.get('osmat')?.hasMore).toBe(false);
  });

  it('retains earlier loaded pages across boundary gaps and boundary revokes in refreshRoomPage', () => {
    const current = {
      items: Array.from({ length: 40 }, (_, i) => mkItem(i + 1)),
      hasMore: false,
      limit: 80,
    };
    const freshWithGap = {
      items: Array.from({ length: 40 }, (_, i) => mkItem(i + 46)),
      hasMore: true,
    };
    const mergedGap = refreshRoomPage(current, freshWithGap, current, true);
    expect(mergedGap.items[0]?.id).toBe(1);
    expect(mergedGap.items[mergedGap.items.length - 1]?.id).toBe(85);
    expect(mergedGap.items).toHaveLength(80);
    expect(mergedGap.hasMore).toBe(false);

    // Boundary message #4 revoked locally while refresh window starts at #4 and confirms #5 absent
    const curBoundary = { items: [1, 2, 3, 5, 6].map((id) => mkItem(id)), hasMore: false };
    const pageWithBoundaryRevoke = refreshRoomPage(
      curBoundary,
      { items: [4, 6, 7].map((id) => mkItem(id)), hasMore: true },
      curBoundary,
      true,
      new Set([4]),
    );
    expect(pageWithBoundaryRevoke.items.map((m) => m.id)).toEqual([1, 2, 3, 6, 7]);
    expect(pageWithBoundaryRevoke.hasMore).toBe(false);

    // mergeOlderRoomPage filters revoked IDs cleanly
    const olderMerged = mergeOlderRoomPage(
      { items: [11, 12].map((id) => mkItem(id)), hasMore: true },
      { items: [8, 9, 10].map((id) => mkItem(id)), hasMore: false },
      new Set([10]),
    );
    expect(olderMerged?.items.map((m) => m.id)).toEqual([8, 9, 11, 12]);
    expect(olderMerged?.hasMore).toBe(false);
  });

  it('prevents out-of-order refreshRoom responses from resurrecting revoked messages', async () => {
    const h = createHookHarness();
    const resolvers: Array<(v: { ok: boolean; data: { items: DovetMessageItem[]; hasMore: boolean } }) => void> = [];
    fetchMessagesImpl = async ({ room }) => {
      if (room !== 'room-b') return { ok: true, data: { items: [], hasMore: false } };
      return new Promise((r) => { resolvers.push(r); });
    };

    renderStore(h, true);
    await Promise.resolve();
    await Promise.resolve();
    let st = renderStore(h, true);
    resolvers.length = 0;

    const slowRefresh = st.refreshRoom('room-b', { silent: true });
    const fastRefresh = st.refreshRoom('room-b', { silent: true });

    // Newer refresh returns post-revoke state [1, 2]
    resolvers[1]!({ ok: true, data: { items: [1, 2].map((id) => mkItem(id, 'room-b')), hasMore: false } });
    await fastRefresh;
    st = renderStore(h, true);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([1, 2]);

    // Older refresh resolves later with stale [1, 2, 3] -> must be discarded by sequence guard
    resolvers[0]!({ ok: true, data: { items: [1, 2, 3].map((id) => mkItem(id, 'room-b')), hasMore: false } });
    await slowRefresh;
    st = renderStore(h, true);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([1, 2]);

    // Explicit SSE revoke also blocks subsequent stale refresh or SSE replay from resurrecting #2
    sseOnEvent?.({ type: 'revoke', room: 'room-b', id: 2 });
    st = renderStore(h, true);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([1]);

    sseOnEvent?.({ type: 'receive', message: mkItem(2, 'room-b') });
    st = renderStore(h, true);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([1]);
  });

  it('deduplicates unreadByRoom on self-sent/duplicate SSE frames and decrements on unread revoke', async () => {
    const h = createHookHarness();
    fetchMessagesImpl = async () => ({ ok: true, data: { items: [mkItem(10, 'room-b')], hasMore: false } });

    renderStore(h, true);
    await Promise.resolve();
    await Promise.resolve();
    let st = renderStore(h, true);
    await st.refreshRoom('room-b', { silent: true });
    st = renderStore(h, true);

    // Self-sent message must NOT increment unread
    sseOnEvent?.({ type: 'receive', message: mkItem(20, 'room-b', 'pc') });
    // Already-seen message #10 from refresh must NOT increment unread
    sseOnEvent?.({ type: 'receive', message: mkItem(10, 'room-b', 'phone') });
    // New peer messages #21 and #22 increment once each; duplicate #21 is ignored
    sseOnEvent?.({ type: 'receive', message: mkItem(21, 'room-b', 'phone') });
    sseOnEvent?.({ type: 'receive', message: mkItem(21, 'room-b', 'phone') });
    sseOnEvent?.({ type: 'receive', message: mkItem(22, 'room-b', 'phone') });
    st = renderStore(h, true);
    expect(st.unreadByRoom.get('room-b')).toBe(2);

    // Revoking an already-read message (#10) does NOT decrement unread
    sseOnEvent?.({ type: 'revoke', room: 'room-b', id: 10 });
    st = renderStore(h, true);
    expect(st.unreadByRoom.get('room-b')).toBe(2);

    // Revoking unread #21 decrements to 1; revoking #22 clears the room badge
    sseOnEvent?.({ type: 'revoke', room: 'room-b', id: 21 });
    st = renderStore(h, true);
    expect(st.unreadByRoom.get('room-b')).toBe(1);

    sseOnEvent?.({ type: 'revoke', room: 'room-b', id: 22 });
    st = renderStore(h, true);
    expect(st.unreadByRoom.get('room-b')).toBeUndefined();
  });

  it('performs first-visit readMessageAnchor backfill even after background SSE receive', async () => {
    const scopeKey = `dovet:${JSON.stringify(['https://relay.test', 'pc', 'room-b'])}`;
    saveScrollPosition(scopeKey, 120, undefined, { id: '5', offset: 24 });

    const requestedBeforeIds: Array<number | null> = [];
    const h = createHookHarness();
    fetchMessagesImpl = async ({ room, beforeId }) => {
      if (room !== 'room-b') return { ok: true, data: { items: [], hasMore: false } };
      requestedBeforeIds.push(beforeId ?? null);
      if (beforeId === undefined) {
        return { ok: true, data: { items: [40, 41, 42, 43].map((id) => mkItem(id, 'room-b')), hasMore: true } };
      }
      return { ok: true, data: { items: [4, 5, 6].map((id) => mkItem(id, 'room-b')), hasMore: false } };
    };

    renderStore(h, true);
    await Promise.resolve();
    await Promise.resolve();
    let st = renderStore(h, true);

    // Background SSE frame arrives before first room visit
    sseOnEvent?.({ type: 'receive', message: mkItem(43, 'room-b', 'phone') });
    st = renderStore(h, true);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([43]);

    // First room visit still backfills to saved anchor #5
    await st.refreshRoom('room-b', { silent: true });
    st = renderStore(h, true);
    expect(requestedBeforeIds).toEqual([null, 40]);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([4, 5, 6, 40, 41, 42, 43]);

    // Subsequent refresh does NOT re-run multi-page anchor backfill
    requestedBeforeIds.length = 0;
    await st.refreshRoom('room-b', { silent: true });
    expect(requestedBeforeIds).toEqual([null]);
  });

  it('guards concurrent loadOlderMessages requests per room', async () => {
    const h = createHookHarness();
    let olderFetchCount = 0;
    let resolveOlder!: (v: { ok: boolean; data: { items: DovetMessageItem[]; hasMore: boolean } }) => void;
    fetchMessagesImpl = async ({ beforeId }) => {
      if (beforeId === undefined) {
        return { ok: true, data: { items: [10, 11].map((id) => mkItem(id)), hasMore: true } };
      }
      olderFetchCount += 1;
      return new Promise((r) => { resolveOlder = r; });
    };

    renderStore(h, true);
    await Promise.resolve();
    await Promise.resolve();
    let st = renderStore(h, true);
    await st.refreshRoom('osmat', { silent: true });
    st = renderStore(h, true);

    const p1 = st.loadOlderMessages('osmat');
    const p2 = st.loadOlderMessages('osmat');
    expect(olderFetchCount).toBe(1);

    resolveOlder({ ok: true, data: { items: [8, 9].map((id) => mkItem(id)), hasMore: false } });
    await Promise.all([p1, p2]);
    st = renderStore(h, true);
    expect(st.loadingOlderRooms?.has('osmat')).toBe(false);
    expect(st.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([8, 9, 10, 11]);
  });

  it('DovetStage calls keepHistoryPosition before loadOlderMessages and disables Load earlier while loadingOlder', () => {
    const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;
    const callOrder: string[] = [];
    keepHistoryPositionMock.mockImplementation(() => {
      callOrder.push('keepHistoryPosition');
    });
    const loadOlderMock = vi.fn(async () => {
      callOrder.push('loadOlderMessages');
    });

    const dovetPlugin: DovetPluginStore = {
      config: { ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: true, effectiveServerUrl: 'https://relay.test' },
      channels: [{ room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: '', accent: 'osmanthus', pinned: true, builtin: true }],
      activeRoom: 'osmat',
      serviceRevision: 1,
      roomScopeKey: 'dovet:osmat',
      roomPages: new Map([['osmat', { items: [mkItem(10), mkItem(11)], hasMore: true }]]),
      unreadByRoom: new Map(),
      totalUnread: 0,
      osmatUnread: 0,
      streamState: 'live',
      loadingRoom: false,
      loadingOlderRooms: new Set<string>(),
      sending: false,
      sendingText: false,
      uploadingFiles: false,
      savingConfig: false,
      selectRoom: vi.fn(),
      reloadConfig: vi.fn(async () => {}),
      saveConfig: vi.fn(async () => true),
      probeConnection: vi.fn(async () => ({ ok: true, serverUrl: 'https://relay.test', latencyMs: 1 })),
      refreshRoom: vi.fn(async () => {}),
      refreshChannels: vi.fn(async () => {}),
      loadOlderMessages: loadOlderMock,
      sendText: vi.fn(async () => true),
      deliverFile: vi.fn(async () => true),
      uploadFiles: vi.fn(async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] })),
      pullMessageToWorkspace: vi.fn(async () => null),
      createChannel: vi.fn(async () => true),
      deleteChannel: vi.fn(async () => true),
      revokeMessage: vi.fn(async () => true),
      markRoomRead: vi.fn(),
    };

    const productStore = { pushToast: vi.fn(), selectedWorkspacePath: '' } as unknown as OsmatProductStore;
    const h = createHookHarness();
    const renderStage = () => {
      activeHarness = h;
      h.cursor = 0;
      h.pendingEffects = [];
      const tree = DovetStageInner({
        store: productStore,
        dovetPlugin,
        isMobile: false,
        onOpenSettings: () => {},
        onBringToChat: () => {},
      });
      activeHarness = null;
      return tree;
    };

    const treeIdle = renderStage();
    const loadEarlierBtn = findElements(
      treeIdle,
      (el) => el.type === 'button' && String(el.props.className ?? '').includes('btn-subtle'),
    )[0]!;
    expect(loadEarlierBtn.props.disabled).toBe(false);

    (loadEarlierBtn.props.onClick as () => void)();
    expect(callOrder).toEqual(['keepHistoryPosition', 'loadOlderMessages']);
    expect(loadOlderMock).toHaveBeenCalledWith('osmat');

    // While loadingOlderRooms contains activeRoom, button is disabled
    dovetPlugin.loadingOlderRooms = new Set(['osmat']);
    const treeLoading = renderStage();
    const loadEarlierBusy = findElements(
      treeLoading,
      (el) => el.type === 'button' && String(el.props.className ?? '').includes('btn-subtle'),
    )[0]!;
    expect(loadEarlierBusy.props.disabled).toBe(true);

    // Pinned reading mode (saved=0) prevents jumping to maxTop on short-list prepend
    expect(resolveReadingTop(0, 0, 0, 720)).toBe(0);
  });

  it('silently resyncs channels, osmat, and active room when SSE reconnects after reconnecting or error', async () => {
    const h = createHookHarness();
    const fetchedRooms: string[] = [];
    let latestRoomB: DovetMessageItem[] = [mkItem(1, 'room-b')];
    let latestOsmat: DovetMessageItem[] = [mkItem(10, 'osmat')];
    fetchMessagesImpl = async ({ room }) => {
      fetchedRooms.push(room);
      return {
        ok: true,
        data: { items: room === 'room-b' ? latestRoomB : latestOsmat, hasMore: false },
      };
    };

    const flush = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    renderStore(h, true);
    await flush();
    let st = renderStore(h, true);
    st.selectRoom('room-b');
    await flush();
    st = renderStore(h, true);
    expect(st.activeRoom).toBe('room-b');

    // Initial mount connected(ws) must NOT trigger an extra resync
    fetchedRooms.length = 0;
    vi.mocked(fetchDovetChannels).mockClear();
    sseOnEvent?.({ type: 'connected', mode: 'ws' });
    await flush();
    expect(vi.mocked(fetchDovetChannels)).toHaveBeenCalledTimes(0);
    expect(fetchedRooms).toEqual([]);

    // Drop into reconnecting, server mutates messages while offline, then connected(ws) recovers
    latestOsmat = [mkItem(10, 'osmat'), mkItem(11, 'osmat')];
    latestRoomB = [mkItem(2, 'room-b')]; // #1 revoked, #2 arrived during drop
    sseOnEvent?.({ type: 'status', state: 'reconnecting', message: 'retry' });
    sseOnEvent?.({ type: 'connected', mode: 'ws' });
    await flush();
    st = renderStore(h, true);

    expect(vi.mocked(fetchDovetChannels)).toHaveBeenCalledTimes(1);
    expect(fetchedRooms).toEqual(['osmat', 'room-b']);
    expect(st.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([10, 11]);
    expect(st.roomPages.get('room-b')?.items.map((m) => m.id)).toEqual([2]);

    // Transport error followed by connected(ws) also triggers resync
    fetchedRooms.length = 0;
    vi.mocked(fetchDovetChannels).mockClear();
    sseOnError?.({ closed: false });
    sseOnEvent?.({ type: 'connected', mode: 'ws' });
    await flush();
    expect(vi.mocked(fetchDovetChannels)).toHaveBeenCalledTimes(1);
    expect(fetchedRooms).toEqual(['osmat', 'room-b']);
  });

  it('clears osmat unread and silently refreshes osmat when remote channelRemoved deletes activeRoom', async () => {
    const h = createHookHarness();
    const fetchedRooms: string[] = [];
    let osmatItems: DovetMessageItem[] = [mkItem(1, 'osmat')];
    fetchMessagesImpl = async ({ room }) => {
      fetchedRooms.push(room);
      return { ok: true, data: { items: room === 'osmat' ? osmatItems : [mkItem(5, room)], hasMore: false } };
    };
    const flush = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    renderStore(h, true);
    await flush();
    let st = renderStore(h, true);
    st.selectRoom('room-b');
    await flush();
    st = renderStore(h, true);

    // Accumulate unread in osmat while viewing room-b
    sseOnEvent?.({ type: 'receive', message: mkItem(2, 'osmat', 'phone') });
    st = renderStore(h, true);
    expect(st.osmatUnread).toBe(1);

    fetchedRooms.length = 0;
    osmatItems = [mkItem(1, 'osmat'), mkItem(2, 'osmat'), mkItem(3, 'osmat')];
    sseOnEvent?.({ type: 'channelRemoved', room: 'room-b' });
    await flush();
    st = renderStore(h, true);

    expect(st.activeRoom).toBe('osmat');
    expect(st.osmatUnread).toBe(0);
    expect(st.unreadByRoom.get('osmat')).toBeUndefined();
    expect(fetchedRooms).toEqual(['osmat']);
    expect(st.roomPages.get('osmat')?.items.map((m) => m.id)).toEqual([1, 2, 3]);
  });
});
