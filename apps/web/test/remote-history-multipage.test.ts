/**
 * Regression tests for multi-page `showPage` preview isolation, `hasUnverifiedTail`
 * cache tracking, and cursor-bound `resolvePreloadedAdoption`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mergeTranscriptEvents,
  type RemoteEventEnvelope,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import {
  filterOutPreviewEvents,
  hasLoadedHistory,
  readRemoteHistory,
  reconcileHistoryRefresh,
  resolvePreloadedAdoption,
} from '../src/state/agentHubHistory';
import {
  clearCachedRemoteSessionEvents,
  createRemotePreloader,
  flushTaggedRemoteFrames,
  getCachedRemoteSessionEvents,
  peekRemoteSession,
  remoteSessionCacheKey,
  setCachedRemoteSessionEvents,
  type CachedRemoteSessionEntry,
} from '../src/state/agentHubPreload';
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

function makeFreshCachedEntry(
  item: RemoteSessionInfo,
  events: RemoteEventEnvelope[],
  cursorMeta: CachedRemoteSessionEntry['cursorMeta'],
  overrides: Partial<CachedRemoteSessionEntry> = {},
): CachedRemoteSessionEntry {
  const now = 1_700_000_000_000;
  return {
    direct: false,
    events,
    commands: [],
    cursor: Math.max(cursorMeta.cursor, events.at(-1)?.cursor ?? 0),
    cursorMeta,
    fetchedAt: now,
    preloadedFor: item,
    bindingSnapshot: {
      runnerId: item.runnerId,
      provider: item.agent,
      binding: {
        hub_session_id: item.hubSessionId,
        provider_session_id: item.providerSessionId,
        workspace_path: item.workspacePath,
        host_generation: item.hostGeneration,
        execution_state: item.executionState,
        control_connected: item.controlConnected,
        current_turn_id: item.currentTurnId,
      },
      cursor: cursorMeta.lastPolledGlobalCursor,
      requestedAt: now - 50,
    },
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('Multi-page showPage preview isolation and cursor-bound adoption', () => {
  it('renders Page 1 progressively without polluting cache and commits a windowed Page 2 snapshot', async () => {
    const hub = 'multipage-cold';
    const item = session(hub, 100);
    const target = { runnerId: runner.id, hubSessionId: hub };
    const page1Events = [
      completedTurnEvent(hub, 10, 'turn-1', 'msg-1', 'Old turn 1'),
      completedTurnEvent(hub, 20, 'turn-2', 'msg-2', 'Old turn 2'),
    ];
    const page2Snapshot = singleMessageSnapshot(hub, 100, 'msg-4', 'turn-4', 'Latest windowed turn 4');

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...detail(item, null), resume: undefined, cursor: 100 }))
      .mockResolvedValueOnce(Response.json({ events: page1Events, cursor: 20, has_more: true }))
      .mockResolvedValueOnce(Response.json({ events: [page2Snapshot], cursor: 100, has_more: false }));
    vi.stubGlobal('fetch', fetchMock);

    let activeEvents: RemoteEventEnvelope[] = [];
    let previewEvents: RemoteEventEnvelope[] = [];
    let progressiveDisplayed = false;
    let historyVerified = false;

    const showPage = (events: RemoteEventEnvelope[], cursor: number) => {
      if (!hasLoadedHistory(events) || hasLoadedHistory(activeEvents)) return;
      progressiveDisplayed = true;
      previewEvents = events;
      activeEvents = mergeTranscriptEvents(events, activeEvents, cursor);
      setCachedRemoteSessionEvents(runner.id, hub, activeEvents, cursor, {
        preserveHttpCursor: true,
        hasUnverifiedTail: true,
        ...(activeEvents[0] && activeEvents[0].cursor > 0 ? { direct: false } : {}),
      });
    };

    const result = await readRemoteHistory(
      target,
      null,
      new AbortController().signal,
      historySource([item]),
      showPage,
    );

    expect(progressiveDisplayed).toBe(true);
    expect(activeEvents.map(ev => ev.cursor)).toEqual([10, 20]);
    const partialCache = peekRemoteSession(target);
    expect(partialCache?.cursorMeta.cursor).toBe(0);
    expect(partialCache?.hasUnverifiedTail).toBe(true);
    expect(resolvePreloadedAdoption({ cachedHit: partialCache ?? null, currentSession: item })).toBeNull();
    expect(result).not.toBeNull();
    expect(result!.cursorMeta.cursor).toBe(100);

    // Without previewEvents isolation, Page 1 causes missingStreamContent deadlock.
    const unisolated = reconcileHistoryRefresh({
      result: result!,
      cachedHit: null,
      liveEvents: activeEvents,
      isBackground: false,
      currentSession: item,
      detailRequestedAt: Date.now(),
      runnerId: runner.id,
    });
    expect(unisolated.nextEvents).toBeNull();

    // With previewEvents isolated, Page 2 commits cleanly and verifies history.
    const reconciled = reconcileHistoryRefresh({
      result: result!,
      cachedHit: null,
      liveEvents: activeEvents,
      previewEvents,
      isBackground: false,
      currentSession: item,
      detailRequestedAt: Date.now(),
      runnerId: runner.id,
    });
    expect(reconciled.nextEvents).not.toBeNull();
    expect(reconciled.nextEvents!.map(ev => ev.cursor)).toEqual([10, 20, 100]);
    activeEvents = reconciled.nextEvents!;
    if (!result!.reconcile && hasLoadedHistory(activeEvents)) historyVerified = true;
    setCachedRemoteSessionEvents(runner.id, hub, activeEvents, result!.cursorMeta.cursor, {
      commands: result!.commands,
      cursorMeta: result!.cursorMeta,
      direct: result!.direct,
    });

    expect(historyVerified).toBe(true);
    const committed = getCachedRemoteSessionEvents(runner.id, hub);
    expect(committed?.cursorMeta.cursor).toBe(100);
    expect(committed?.hasUnverifiedTail).toBe(false);
  });

  it('keeps genuine live SSE events preserved and protected against regressive snapshots during multi-page loads', () => {
    const hub = 'multipage-live-sse';
    const item = session(hub, 200, true);
    const target = { runnerId: runner.id, hubSessionId: hub };
    const targetKey = remoteSessionCacheKey(runner.id, hub);
    const page1Events = [
      completedTurnEvent(hub, 10, 'turn-1', 'msg-1', 'Old turn 1'),
      completedTurnEvent(hub, 20, 'turn-2', 'msg-2', 'Old turn 2'),
    ];
    const liveSse = completedTurnEvent(hub, 105, 'turn-5', 'msg-live', 'Genuine live SSE reply');

    // Page 1 preview displayed, then genuine live SSE frame arrives via stream batcher.
    const previewEvents = page1Events;
    const afterLive = flushTaggedRemoteFrames(
      [{ runnerId: runner.id, hubSessionId: hub, targetKey, frame: liveSse }],
      target,
      page1Events,
      105,
      targetKey,
    )!;
    expect(afterLive.map(ev => ev.cursor)).toEqual([10, 20, 105]);
    expect(getCachedRemoteSessionEvents(runner.id, hub)?.hasUnverifiedTail).toBe(true);

    // Case A: Page 2 windowed snapshot at cursor 100 merges with genuine live SSE at cursor 105.
    const page2At100 = singleMessageSnapshot(hub, 100, 'msg-4', 'turn-4', 'Windowed turn 4');
    const mergedWithLive = reconcileHistoryRefresh({
      result: {
        detail: null,
        events: [page2At100],
        truncatedReset: false,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100, replayEpoch: 'epoch' },
      },
      cachedHit: null,
      liveEvents: afterLive,
      previewEvents,
      isBackground: false,
      currentSession: item,
      detailRequestedAt: 1_000,
      runnerId: runner.id,
    });
    expect(mergedWithLive.nextEvents?.map(ev => ev.cursor)).toEqual([100, 105]);

    // Case B: Regressive Page 2 snapshot at cursor 110 omitting live turn-5 is rejected.
    const regressiveAt110 = singleMessageSnapshot(hub, 110, 'msg-4', 'turn-4', 'Windowed turn 4');
    const rejected = reconcileHistoryRefresh({
      result: {
        detail: null,
        events: [regressiveAt110],
        truncatedReset: false,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 110, lastPolledGlobalCursor: 110, replayEpoch: 'epoch' },
      },
      cachedHit: null,
      liveEvents: afterLive,
      previewEvents,
      isBackground: false,
      currentSession: item,
      detailRequestedAt: 1_000,
      runnerId: runner.id,
    });
    expect(rejected.nextEvents).toBeNull();
  });

  it('filters cursor-0 preview frames by reference without dropping distinct cursor-0 live SSE frames', () => {
    const previewZero = agentMessageDelta('zero-hub', 0, 't1', 'm1', 'preview');
    const liveZero = agentMessageDelta('zero-hub', 0, 't2', 'm2', 'live');
    expect(filterOutPreviewEvents([previewZero, liveZero], [previewZero])).toEqual([liveZero]);
  });

  it('tracks hasUnverifiedTail on preserveHttpCursor writes and clears it on full HTTP commits', () => {
    const hub = 'tail-flag';
    const item = session(hub, 300);
    const verifiedSnap = singleMessageSnapshot(hub, 50, 'm1', 't1', 'Verified history');
    const sseTail = agentMessageDelta(hub, 75, 't2', 'm2', 'Unverified SSE tail');
    const zeroTail = agentMessageDelta(hub, 0, 't2', 'm2', 'Zero-cursor delta');

    setCachedRemoteSessionEvents(runner.id, hub, [verifiedSnap], 50, {
      direct: false,
      cursorMeta: { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' },
    });
    const entry1 = getCachedRemoteSessionEvents(runner.id, hub)!;
    entry1.preloadedFor = item;
    expect(entry1.hasUnverifiedTail).toBe(false);

    // Live SSE write ahead of preserved cursorMeta.cursor marks hasUnverifiedTail: true.
    setCachedRemoteSessionEvents(runner.id, hub, [verifiedSnap, sseTail], 75, {
      preserveHttpCursor: true,
    });
    const entry2 = getCachedRemoteSessionEvents(runner.id, hub)!;
    expect(entry2.cursorMeta.cursor).toBe(50);
    expect(entry2.hasUnverifiedTail).toBe(true);
    expect(entry2.preloadedFor).toBe(item);

    // Subsequent preserveHttpCursor write with cursor-0 event keeps hasUnverifiedTail: true.
    setCachedRemoteSessionEvents(runner.id, hub, [verifiedSnap, sseTail, zeroTail], 75, {
      preserveHttpCursor: true,
    });
    expect(getCachedRemoteSessionEvents(runner.id, hub)?.hasUnverifiedTail).toBe(true);

    // Full HTTP commit clears hasUnverifiedTail to false.
    const fullSnap = singleMessageSnapshot(hub, 80, 'm2', 't2', 'Full verified history');
    setCachedRemoteSessionEvents(runner.id, hub, [fullSnap], 80, {
      direct: false,
      cursorMeta: { cursor: 80, lastPolledGlobalCursor: 80, replayEpoch: 'epoch' },
    });
    const entry4 = getCachedRemoteSessionEvents(runner.id, hub)!;
    expect(entry4.cursorMeta.cursor).toBe(80);
    expect(entry4.hasUnverifiedTail).toBe(false);
  });

  it('rejects non-direct preloaded adoption when hasUnverifiedTail is true or tail cursor exceeds cursorMeta.cursor', () => {
    const hub = 'adoption-guard';
    const item = session(hub, 400);
    const now = 1_700_000_000_500;
    const baseSnap = singleMessageSnapshot(hub, 50, 'm1', 't1', 'Verified turn 1');

    // Valid verified entry is adopted.
    const valid = makeFreshCachedEntry(item, [baseSnap], { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' }, {
      hasUnverifiedTail: false,
    });
    expect(resolvePreloadedAdoption({ cachedHit: valid, currentSession: item, now })).not.toBeNull();

    // Entry with hasUnverifiedTail: true is rejected even when tail cursor <= cursorMeta.cursor.
    const flagged = makeFreshCachedEntry(item, [baseSnap], { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' }, {
      hasUnverifiedTail: true,
    });
    expect(resolvePreloadedAdoption({ cachedHit: flagged, currentSession: item, now })).toBeNull();

    // Entry with tail cursor > cursorMeta.cursor is rejected even when hasUnverifiedTail is omitted.
    const gapped = makeFreshCachedEntry(
      item,
      [baseSnap, agentMessageDelta(hub, 65, 't2', 'm2', 'SSE gap')],
      { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' },
    );
    expect(resolvePreloadedAdoption({ cachedHit: gapped, currentSession: item, now })).toBeNull();

    // Local-direct entry remains adoptable when localDirect is true.
    const directEntry = makeFreshCachedEntry(
      item,
      [snapshot(hub, 0)],
      { cursor: 0, lastPolledGlobalCursor: -1 },
      { direct: true },
    );
    expect(resolvePreloadedAdoption({ cachedHit: directEntry, currentSession: item, localDirect: true, now })).not.toBeNull();
  });

  it('does not fast-path skip readRemoteHistory when cached entry has hasUnverifiedTail: true', async () => {
    const hub = 'no-fastpath-unverified';
    const item = session(hub, 500);
    const target = { runnerId: runner.id, hubSessionId: hub };
    const cachedSnap = singleMessageSnapshot(hub, 50, 'm1', 't1', 'Partial');
    const freshSnap = singleMessageSnapshot(hub, 60, 'm2', 't2', 'Verified');

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...detail(item, 50), cursor: 50 }))
      .mockResolvedValueOnce(Response.json({ events: [freshSnap], cursor: 60, has_more: false }));
    vi.stubGlobal('fetch', fetchMock);

    const cached = makeFreshCachedEntry(
      item,
      [cachedSnap],
      { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' },
      { hasUnverifiedTail: true },
    );
    const result = await readRemoteHistory(target, cached, new AbortController().signal, historySource([item]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result?.cursorMeta.cursor).toBe(60);
  });

  it('persists previewEvents across failed refresh attempts and live SSE updates until full HTTP commit clears them', async () => {
    const hub = 'cross-refresh-preview';
    const item = session(hub, 600, true);
    const target = { runnerId: runner.id, hubSessionId: hub };
    const targetKey = remoteSessionCacheKey(runner.id, hub);
    const page1Events = [
      completedTurnEvent(hub, 10, 'turn-1', 'msg-1', 'Old turn 1'),
      completedTurnEvent(hub, 20, 'turn-2', 'msg-2', 'Old turn 2'),
    ];
    const liveSse = completedTurnEvent(hub, 105, 'turn-5', 'msg-live', 'Live SSE after Page 1');
    const page2Windowed = singleMessageSnapshot(hub, 100, 'msg-4', 'turn-4', 'Windowed Page 2');

    // Attempt 1: Page 1 triggers showPage, Page 2 fails with 502.
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ ...detail(item, null), resume: undefined, cursor: 100 }))
      .mockResolvedValueOnce(Response.json({ events: page1Events, cursor: 20, has_more: true }))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 })));

    let activeEvents: RemoteEventEnvelope[] = [];
    const showPage = (events: RemoteEventEnvelope[], cursor: number) => {
      if (!hasLoadedHistory(events) || hasLoadedHistory(activeEvents)) return;
      activeEvents = mergeTranscriptEvents(events, activeEvents, cursor);
      setCachedRemoteSessionEvents(runner.id, hub, activeEvents, cursor, {
        preserveHttpCursor: true,
        hasUnverifiedTail: true,
        previewEvents: events,
        direct: false,
      });
    };

    const firstAttempt = await readRemoteHistory(target, null, new AbortController().signal, historySource([item]), showPage);
    expect(firstAttempt).toBeNull();
    expect(peekRemoteSession(target)?.previewEvents?.map(ev => ev.cursor)).toEqual([10, 20]);

    // A genuine live SSE frame arrives before Attempt 2; persisted previewEvents stays intact.
    activeEvents = flushTaggedRemoteFrames(
      [{ runnerId: runner.id, hubSessionId: hub, targetKey, frame: liveSse }],
      target,
      activeEvents,
      105,
      targetKey,
    )!;
    expect(peekRemoteSession(target)?.previewEvents?.map(ev => ev.cursor)).toEqual([10, 20]);

    // Attempt 2: showPage returns early because activeEvents already has history; Page 2 returns windowed snapshot.
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ ...detail(item, null), resume: undefined, cursor: 100 }))
      .mockResolvedValueOnce(Response.json({ events: page1Events, cursor: 20, has_more: true }))
      .mockResolvedValueOnce(Response.json({ events: [page2Windowed], cursor: 100, has_more: false })));

    const cachedBeforeAttempt2 = getCachedRemoteSessionEvents(runner.id, hub);
    const secondAttempt = await readRemoteHistory(target, cachedBeforeAttempt2, new AbortController().signal, historySource([item]), showPage);
    expect(secondAttempt).not.toBeNull();

    // Even without attempt-local previewEvents, persisted cached previewEvents isolates Page 1 while keeping live SSE.
    const reconciled = reconcileHistoryRefresh({
      result: secondAttempt!,
      cachedHit: cachedBeforeAttempt2,
      liveEvents: activeEvents,
      previewEvents: peekRemoteSession(target)?.previewEvents,
      isBackground: true,
      currentSession: item,
      detailRequestedAt: 1_000,
      runnerId: runner.id,
    });
    expect(reconciled.nextEvents?.map(ev => ev.cursor)).toEqual([10, 20, 100, 105]);

    // Full HTTP commit clears persisted previewEvents and hasUnverifiedTail.
    setCachedRemoteSessionEvents(runner.id, hub, reconciled.nextEvents!, secondAttempt!.cursorMeta.cursor, {
      commands: secondAttempt!.commands,
      cursorMeta: secondAttempt!.cursorMeta,
      direct: secondAttempt!.direct,
    });
    const committed = getCachedRemoteSessionEvents(runner.id, hub);
    expect(committed?.cursorMeta.cursor).toBe(100);
    expect(committed?.hasUnverifiedTail).toBe(false);
    expect(committed?.previewEvents).toBeUndefined();
  });

  it('allows preloader.warm() to commit a windowed Page 2 snapshot over a persisted showPage preview', async () => {
    const hub = 'warm-over-preview';
    const item = session(hub, 700);
    const target = { runnerId: runner.id, hubSessionId: hub };
    const page1Events = [
      completedTurnEvent(hub, 10, 'turn-1', 'msg-1', 'Old turn 1'),
      completedTurnEvent(hub, 20, 'turn-2', 'msg-2', 'Old turn 2'),
    ];
    const page2Windowed = singleMessageSnapshot(hub, 100, 'msg-4', 'turn-4', 'Windowed warm turn 4');

    setCachedRemoteSessionEvents(runner.id, hub, page1Events, 20, {
      preserveHttpCursor: true,
      hasUnverifiedTail: true,
      previewEvents: page1Events,
      direct: false,
    });

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ ...detail(item, null), resume: undefined, cursor: 100 }))
      .mockResolvedValueOnce(Response.json({ events: page1Events, cursor: 20, has_more: true }))
      .mockResolvedValueOnce(Response.json({ events: [page2Windowed], cursor: 100, has_more: false })));

    const preloader = createRemotePreloader(historySource([item]));
    preloader.warm(target);
    await preloader.waitInFlight(target);

    const committed = peekRemoteSession(target);
    expect(committed?.cursorMeta.cursor).toBe(100);
    expect(committed?.hasUnverifiedTail).toBe(false);
    expect(committed?.previewEvents).toBeUndefined();
    preloader.clear();
  });

  it('passes N=50 deterministic regression checks with 0/50 deadlocks and 0/50 false adoptions', async () => {
    const trials = 50;
    let deadlockedOnPage1 = 0;
    let progressiveDisplayedCount = 0;
    let falsePartialAdoptions = 0;
    let falseGappedAdoptions = 0;

    for (let i = 0; i < trials; i++) {
      clearCachedRemoteSessionEvents();
      const hub = `trial-${i}`;
      const item = session(hub, 1_000 + i);
      const target = { runnerId: runner.id, hubSessionId: hub };

      // R3a: Cold multi-page load where Page 1 triggers showPage and Page 2 returns windowed snapshot.
      const page1 = [
        completedTurnEvent(hub, 10 + i, `t1-${i}`, `m1-${i}`, `Page 1 turn A ${i}`),
        completedTurnEvent(hub, 20 + i, `t2-${i}`, `m2-${i}`, `Page 1 turn B ${i}`),
      ];
      const page2Cursor = 200 + i;
      const page2 = [singleMessageSnapshot(hub, page2Cursor, `m9-${i}`, `t9-${i}`, `Windowed Page 2 ${i}`)];
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ ...detail(item, null), resume: undefined, cursor: page2Cursor }))
        .mockResolvedValueOnce(Response.json({ events: page1, cursor: 20 + i, has_more: true }))
        .mockResolvedValueOnce(Response.json({ events: page2, cursor: page2Cursor, has_more: false }));
      vi.stubGlobal('fetch', fetchMock);

      let activeEvents: RemoteEventEnvelope[] = [];
      let previewEvents: RemoteEventEnvelope[] = [];
      const showPage = (events: RemoteEventEnvelope[], cursor: number) => {
        if (!hasLoadedHistory(events) || hasLoadedHistory(activeEvents)) return;
        progressiveDisplayedCount += 1;
        previewEvents = events;
        activeEvents = mergeTranscriptEvents(events, activeEvents, cursor);
      };
      const result = await readRemoteHistory(target, null, new AbortController().signal, historySource([item]), showPage);
      const reconciled = result
        ? reconcileHistoryRefresh({
            result,
            cachedHit: null,
            liveEvents: activeEvents,
            previewEvents,
            isBackground: false,
            currentSession: item,
            detailRequestedAt: 1_700_000_000_000,
            runnerId: runner.id,
          })
        : null;
      if (!reconciled?.nextEvents || result!.cursorMeta.cursor !== page2Cursor) {
        deadlockedOnPage1 += 1;
      }

      // R3b-1: Partial Page 1 write with preserveHttpCursor: true over prior verified metadata.
      const now = 1_700_000_000_500;
      const verifiedSnap = singleMessageSnapshot(hub, 50, `v-${i}`, `tv-${i}`, `Verified ${i}`);
      setCachedRemoteSessionEvents(runner.id, hub, [verifiedSnap], 50, {
        direct: false,
        cursorMeta: { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' },
        bindingSnapshot: makeFreshCachedEntry(item, [verifiedSnap], { cursor: 50, lastPolledGlobalCursor: 50 }).bindingSnapshot,
      });
      const seeded = getCachedRemoteSessionEvents(runner.id, hub)!;
      seeded.fetchedAt = now - 100;
      seeded.preloadedFor = item;

      setCachedRemoteSessionEvents(runner.id, hub, [completedTurnEvent(hub, 80 + i, `tp-${i}`, `mp-${i}`, 'Partial page')], 80 + i, {
        preserveHttpCursor: true,
        direct: false,
      });
      const partialAdopted = resolvePreloadedAdoption({
        cachedHit: getCachedRemoteSessionEvents(runner.id, hub),
        currentSession: item,
        now,
      });
      if (partialAdopted !== null) falsePartialAdoptions += 1;

      // R3b-2: SSE-gapped write ahead of cursorMeta.cursor with preserveHttpCursor: true.
      setCachedRemoteSessionEvents(runner.id, hub, [verifiedSnap], 50, {
        direct: false,
        cursorMeta: { cursor: 50, lastPolledGlobalCursor: 50, replayEpoch: 'epoch' },
        bindingSnapshot: makeFreshCachedEntry(item, [verifiedSnap], { cursor: 50, lastPolledGlobalCursor: 50 }).bindingSnapshot,
      });
      const seeded2 = getCachedRemoteSessionEvents(runner.id, hub)!;
      seeded2.fetchedAt = now - 100;
      seeded2.preloadedFor = item;

      setCachedRemoteSessionEvents(
        runner.id,
        hub,
        [verifiedSnap, agentMessageDelta(hub, 120 + i, `tg-${i}`, `mg-${i}`, 'SSE gap frame')],
        120 + i,
        { preserveHttpCursor: true },
      );
      const gappedAdopted = resolvePreloadedAdoption({
        cachedHit: getCachedRemoteSessionEvents(runner.id, hub),
        currentSession: item,
        now,
      });
      if (gappedAdopted !== null) falseGappedAdoptions += 1;
    }

    expect(progressiveDisplayedCount).toBe(trials);
    expect(deadlockedOnPage1).toBe(0);
    expect(falsePartialAdoptions).toBe(0);
    expect(falseGappedAdoptions).toBe(0);
  });
});
