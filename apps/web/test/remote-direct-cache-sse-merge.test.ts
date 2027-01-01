/**
 * Behavioral regression tests for stale post-await `direct: true` cache metadata
 * and empty local-direct cache SSE frame merging.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { reactHarness } = await vi.hoisted(async () => {
  const { createReactHookHarness } = await import('./helpers/reactHookHarness');
  return { reactHarness: createReactHookHarness() };
});

const streamSpy = vi.hoisted(() => ({
  onRawFrames: null as ((frames: Array<{ event: string; id?: string; data: string }>) => void) | null,
  activeSubs: 0,
  revive: vi.fn(() => true),
  resetAuthBlocks: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (
      _after: number,
      _onEvent: (env: Record<string, unknown>) => void,
      _onState?: unknown,
      _onResync?: unknown,
      _onBindings?: unknown,
      _onReady?: unknown,
      onRawFrames?: (frames: Array<{ event: string; id?: string; data: string }>) => void,
    ) => {
      streamSpy.activeSubs += 1;
      streamSpy.onRawFrames = onRawFrames ?? null;
      return () => {
        streamSpy.activeSubs -= 1;
        if (streamSpy.onRawFrames === onRawFrames) streamSpy.onRawFrames = null;
      };
    },
    reviveRemoteStreams: streamSpy.revive,
    resetRemoteStreamAuthBlocks: streamSpy.resetAuthBlocks,
  };
});

import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
} from '../src/lib/agenthubRemoteClient';
import {
  mergeHistoryWithLiveEvents,
  mergeStreamFrames,
  reconcileHistoryRefresh,
} from '../src/state/agentHubHistory';
import {
  clearCachedRemoteSessionEvents,
  createRemotePreloader,
  getCachedRemoteSessionEvents,
  peekRemoteSession,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import { useAgentHubStore } from '../src/state/useAgentHubStore';
import { setupBrowserGlobals } from './helpers/agentHubAuthBrowser';
import {
  agentMessageDelta,
  detail,
  historySource,
  runner,
  session,
  singleMessageSnapshot,
  snapshot,
} from './helpers/remoteHistoryFixtures';

function completedTurnEvent(
  hub: string,
  cursor: number,
  turnId: string,
  itemId: string,
  text: string,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runner.id,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: hub,
        raw: {
          params: {
            turnId,
            item: { type: 'agentMessage', id: itemId, text, phase: 'final_answer' },
          },
        },
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshotResponse(_hub: string, cursor: number) {
  return {
    cursor,
    runners: [{
      runner_id: runner.id,
      name: runner.name,
      online: true,
      host_generation: 'gen-1',
    }],
    sessions: [],
    approvals: [],
    questions: [],
  };
}

function extractTexts(events: RemoteEventEnvelope[], hub: string): string[] {
  return foldRemoteEvents(events, hub).items.map(item => item.text);
}

afterEach(() => {
  reactHarness.reset();
  clearCachedRemoteSessionEvents();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  streamSpy.onRawFrames = null;
  streamSpy.activeSubs = 0;
});

describe('stale direct cache & empty direct SSE merge regressions', () => {
  it.each([
    { mode: 'forward', page2Cursor: 100, expectMergedPage2: true },
    { mode: 'lagging', page2Cursor: 110, expectMergedPage2: false },
  ])('foreground multi-page showPage upgrade from direct:true preserves live SSE tail on $mode page 2', async ({ page2Cursor, expectMergedPage2 }) => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    const hub = `fg-${page2Cursor}`;
    const target = { runnerId: runner.id, hubSessionId: hub };
    const page1 = [
      completedTurnEvent(hub, 10, 'turn-1', 'msg-1', 'Page 1 turn A'),
      completedTurnEvent(hub, 20, 'turn-2', 'msg-2', 'Page 1 turn B'),
    ];
    const liveTail = completedTurnEvent(hub, 105, 'turn-live', 'msg-live', 'Live SSE final reply');
    const page2Snap = singleMessageSnapshot(hub, page2Cursor, 'msg-gw', 'turn-gw', 'Gateway page 2 reply');
    const page2Gate = deferred<Response>();
    const page2Requested = deferred<void>();

    // Seed empty local-direct cache before refreshActiveHistory starts.
    setCachedRemoteSessionEvents(runner.id, hub, [], 0, { direct: true });

    let eventsCall = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events')) {
        eventsCall += 1;
        if (eventsCall === 1) {
          return Response.json({ events: page1, cursor: 20, has_more: true });
        }
        page2Requested.resolve();
        return page2Gate.promise;
      }
      if (url.includes(`/v3/remote/sessions/${runner.id}/${hub}`)) {
        return Response.json({
          ...detail(session(hub, page2Cursor), null),
          resume: undefined,
          cursor: page2Cursor,
        });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json(makeSnapshotResponse(hub, page2Cursor));
      }
      return Response.json({});
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    // Re-seed empty direct:true cache right before selectRemoteSession so refreshActiveHistory captures it pre-await.
    setCachedRemoteSessionEvents(runner.id, hub, [], 0, { direct: true });
    mounted.get().selectRemoteSession(target.runnerId, target.hubSessionId);
    await page2Requested.promise;
    await vi.advanceTimersByTimeAsync(0);

    // Page 1 has been rendered via showPage, upgrading cache to direct: false with previewEvents.
    expect(peekRemoteSession(target)?.direct).toBe(false);
    expect(peekRemoteSession(target)?.previewEvents?.length).toBe(2);

    // Deliver live SSE final reply while page 2 is still in flight.
    expect(streamSpy.onRawFrames).not.toBeNull();
    streamSpy.onRawFrames!([{ event: 'event', id: String(liveTail.cursor), data: JSON.stringify(liveTail) }]);
    await vi.advanceTimersByTimeAsync(20);
    await Promise.resolve();

    expect(mounted.get().activeItems.map(item => item.text)).toContain('Live SSE final reply');

    // Now resolve page 2 (forward cursor 100 or lagging cursor 110).
    page2Gate.resolve(Response.json({ events: [page2Snap], cursor: page2Cursor, has_more: false }));
    await vi.advanceTimersByTimeAsync(20);
    await Promise.resolve();

    const texts = mounted.get().activeItems.map(item => item.text);
    expect(texts.filter(t => t === 'Live SSE final reply')).toHaveLength(1);
    if (expectMergedPage2) {
      expect(texts).toContain('Gateway page 2 reply');
    } else {
      expect(texts).not.toContain('Gateway page 2 reply');
    }

    reactHarness.reset();
    expect(streamSpy.activeSubs).toBe(0);
  });

  it.each([
    { mode: 'forward', gwCursor: 90, expectRejected: false },
    { mode: 'lagging', gwCursor: 110, expectRejected: true },
  ])('background fetchAndCommit upgrade from direct:true preserves same-turn live SSE delta on $mode snapshot', async ({ gwCursor, expectRejected }) => {
    const hub = `bg-${gwCursor}`;
    const item = session(hub, gwCursor);
    const target = { runnerId: runner.id, hubSessionId: hub };
    const localPreview = snapshot(hub, 0);
    const upgradedGw = singleMessageSnapshot(hub, 90, 'msg-prev', 'turn-1', 'Gateway turn 1');
    const liveDelta = agentMessageDelta(hub, 105, 'turn-2', 'msg-live', 'Live SSE delta chunk');
    const preloadSnap = singleMessageSnapshot(hub, gwCursor, 'msg-prev', 'turn-1', 'Gateway turn 1');
    const eventsGate = deferred<Response>();
    const eventsStarted = deferred<void>();

    // Pre-await cache is local-direct (direct: true) and aged past warm freshness TTL.
    setCachedRemoteSessionEvents(runner.id, hub, [localPreview], 0, { direct: true });
    getCachedRemoteSessionEvents(runner.id, hub)!.fetchedAt = 0;

    let eventsFetched = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v3/remote/events')) {
        eventsFetched += 1;
        eventsStarted.resolve();
        return eventsGate.promise;
      }
      if (url.includes(`/v3/remote/sessions/${runner.id}/${hub}`)) {
        return Response.json({
          ...detail(item, null),
          resume: undefined,
          cursor: gwCursor,
        });
      }
      return Response.json({});
    }));

    const preloader = createRemotePreloader(historySource([item]));
    try {
      preloader.warm(target);
      await eventsStarted.promise;
      expect(eventsFetched).toBe(1);

      // While preload is awaiting, foreground upgrades cache to direct: false + live SSE delta.
      setCachedRemoteSessionEvents(runner.id, hub, [upgradedGw, liveDelta], 105, {
        direct: false,
        cursorMeta: { cursor: 90, lastPolledGlobalCursor: 90 },
      });
      expect(peekRemoteSession(target)?.direct).toBe(false);

      // Resolve background preload snapshot.
      eventsGate.resolve(Response.json({ events: [preloadSnap], cursor: gwCursor, has_more: false }));
      await preloader.waitInFlight(target);

      const committed = peekRemoteSession(target);
      expect(committed).not.toBeNull();
      const texts = extractTexts(committed!.events, hub);
      expect(texts.filter(t => t === 'Live SSE delta chunk')).toHaveLength(1);
      if (expectRejected) {
        expect(committed!.cursorMeta.cursor).toBe(90);
      } else {
        expect(committed!.events.map(e => e.cursor)).toEqual([90, 105]);
      }
    } finally {
      preloader.clear();
    }
  });

  it('merges live SSE frames when local-direct cache starts empty (direct: true, events: [])', () => {
    const hub = 'empty-direct';
    setCachedRemoteSessionEvents(runner.id, hub, [], 0, { direct: true });
    const cached = getCachedRemoteSessionEvents(runner.id, hub)!;
    expect(cached.direct).toBe(true);
    expect(cached.events).toEqual([]);

    const liveFrame = completedTurnEvent(hub, 105, 'turn-1', 'msg-1', 'First live SSE reply');
    const merged = mergeStreamFrames(cached, cached.events, [liveFrame]);
    expect(merged.map(e => e.cursor)).toEqual([105]);
    expect(extractTexts(merged, hub)).toEqual(['First live SSE reply']);
  });

  it('counter-example: non-empty direct:true cache with positive-cursor stale events still defers to gateway history, and cursor-0 cutover keeps merging', () => {
    const hub = 'counter-direct';
    const stalePositive = singleMessageSnapshot(hub, 50, 'stale-1', 'turn-old', 'Stale positive direct');
    setCachedRemoteSessionEvents(runner.id, hub, [stalePositive], 50, { direct: true });
    const directPositiveCache = getCachedRemoteSessionEvents(runner.id, hub)!;

    // mergeStreamFrames still guards non-empty direct:true with cursor > 0.
    const incoming = agentMessageDelta(hub, 55, 'turn-new', 'msg-new', 'Should stay guarded');
    expect(mergeStreamFrames(directPositiveCache, directPositiveCache.events, [incoming])).toBe(directPositiveCache.events);

    // mergeHistoryWithLiveEvents still defers to authoritative gateway history when previous.direct === true and live[0].cursor > 0.
    const gwSnap = singleMessageSnapshot(hub, 80, 'gw-1', 'turn-gw', 'Authoritative gateway');
    const gwResult = {
      detail: null,
      events: [gwSnap],
      truncatedReset: false,
      direct: false,
      reconcile: false,
      commands: [],
      cursorMeta: { cursor: 80, lastPolledGlobalCursor: 80 },
    };
    const deferredResult = mergeHistoryWithLiveEvents(gwResult, directPositiveCache, [stalePositive]);
    expect(deferredResult).toEqual([gwSnap]);

    // Legitimate direct:true -> direct:false cutover where live[0].cursor === 0 continues to merge & protect.
    const localZero = snapshot(hub, 0);
    const liveReply = agentMessageDelta(hub, 40, 'turn-live', 'msg-live', 'Cutover live reply');
    setCachedRemoteSessionEvents(runner.id, hub, [localZero, liveReply], 40, { direct: true });
    const directZeroCache = getCachedRemoteSessionEvents(runner.id, hub)!;

    const forwardGw = {
      ...gwResult,
      events: [singleMessageSnapshot(hub, 39, 'gw-39', 'turn-prev', 'Gateway 39')],
      cursorMeta: { cursor: 39, lastPolledGlobalCursor: 39 },
    };
    expect(mergeHistoryWithLiveEvents(forwardGw, directZeroCache, [localZero, liveReply])?.map(e => e.cursor)).toEqual([39, 40]);

    const laggingGw = {
      ...gwResult,
      events: [singleMessageSnapshot(hub, 41, 'gw-41', 'turn-prev', 'Gateway 41 missing live')],
      cursorMeta: { cursor: 41, lastPolledGlobalCursor: 41 },
    };
    expect(mergeHistoryWithLiveEvents(laggingGw, directZeroCache, [localZero, liveReply])).toBeNull();
  });

  it('N=50 deterministic regression trials: 0 wiped tails, 0 dropped empty-direct frames, 0 duplicates', () => {
    const trials = 50;
    let fgWipes = 0;
    let bgWipes = 0;
    let emptyDrops = 0;
    let duplicates = 0;

    for (let i = 0; i < trials; i++) {
      clearCachedRemoteSessionEvents();
      const hub = `trial-${i}`;
      const item = session(hub, 200 + i);
      const target = { runnerId: runner.id, hubSessionId: hub };

      // (a) Foreground reconcile after showPage upgraded cache direct:true -> direct:false
      setCachedRemoteSessionEvents(runner.id, hub, [], 0, { direct: true });
      const preAwaitHit = getCachedRemoteSessionEvents(runner.id, hub);
      const page1 = [completedTurnEvent(hub, 20, `t1-${i}`, `m1-${i}`, `Page1 ${i}`)];
      const liveTail = completedTurnEvent(hub, 105, `tl-${i}`, `ml-${i}`, `Live ${i}`);
      setCachedRemoteSessionEvents(runner.id, hub, page1, 20, {
        preserveHttpCursor: true,
        hasUnverifiedTail: true,
        previewEvents: page1,
        direct: false,
      });
      const postAwaitHit = peekRemoteSession(target) ?? preAwaitHit;
      const gwForward = {
        detail: null,
        events: [singleMessageSnapshot(hub, 100, `mg-${i}`, `tg-${i}`, `Gateway ${i}`)],
        truncatedReset: false,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100 },
      };
      const fgMerged = reconcileHistoryRefresh({
        result: gwForward,
        cachedHit: postAwaitHit,
        liveEvents: [...page1, liveTail],
        previewEvents: postAwaitHit?.previewEvents,
        isBackground: false,
        currentSession: item,
        detailRequestedAt: 1_700_000_000_000,
        runnerId: runner.id,
      }).nextEvents;
      const fgTexts = fgMerged ? extractTexts(fgMerged, hub) : [];
      const fgLiveCount = fgTexts.filter(t => t === `Live ${i}`).length;
      if (fgLiveCount === 0) fgWipes += 1;
      if (fgLiveCount > 1) duplicates += 1;

      // (b) Background merge with post-await direct:false metadata + live delta
      const liveDelta = agentMessageDelta(hub, 105, `td-${i}`, `md-${i}`, `Delta ${i}`);
      setCachedRemoteSessionEvents(runner.id, hub, [gwForward.events[0]!, liveDelta], 105, {
        direct: false,
        cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100 },
      });
      const latest = peekRemoteSession(target)!;
      const bgMerged = mergeHistoryWithLiveEvents(gwForward, latest, latest.events);
      const bgTexts = bgMerged ? extractTexts(bgMerged, hub) : [];
      const bgDeltaCount = bgTexts.filter(t => t === `Delta ${i}`).length;
      if (bgDeltaCount === 0) bgWipes += 1;
      if (bgDeltaCount > 1) duplicates += 1;

      // (c) Empty local-direct cache SSE frame merge
      const emptyHub = `empty-${i}`;
      setCachedRemoteSessionEvents(runner.id, emptyHub, [], 0, { direct: true });
      const emptyCache = getCachedRemoteSessionEvents(runner.id, emptyHub)!;
      const emptyMerged = mergeStreamFrames(emptyCache, emptyCache.events, [
        completedTurnEvent(emptyHub, 105, `te-${i}`, `me-${i}`, `EmptyLive ${i}`),
      ]);
      const emptyLiveCount = extractTexts(emptyMerged, emptyHub).filter(t => t === `EmptyLive ${i}`).length;
      if (emptyLiveCount === 0) emptyDrops += 1;
      if (emptyLiveCount > 1) duplicates += 1;
    }

    expect(fgWipes).toBe(0);
    expect(bgWipes).toBe(0);
    expect(emptyDrops).toBe(0);
    expect(duplicates).toBe(0);
  });
});
