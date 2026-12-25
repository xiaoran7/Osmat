import { describe, expect, it } from 'vitest';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteSessionDetail,
} from '../src/lib/agenthubRemoteClient';
import { historyFetchWindow } from '../src/state/agentHubDiff';
import {
  mergeHistoryWithLiveEvents,
  mergeStreamFrames,
  reconcileHistoryRefresh,
  type readRemoteHistory,
} from '../src/state/agentHubHistory';
import {
  missingStreamContent,
  shouldRejectRegressiveBackgroundSnapshot,
} from '../src/state/agentHubSnapshotGuard';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';

type HistoryReadResult = NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;

const RUNNER_ID = 'desk-1';
const HUB_SESSION_ID = 'hub-guard';

function makeSnapshot(
  cursor: number,
  items: Array<Record<string, unknown>>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_SESSION_ID,
        raw: { params: { items } },
      },
    },
  };
}

function makeEvent(
  cursor: number,
  kind: string,
  params: Record<string, unknown>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: HUB_SESSION_ID,
        raw: { params },
      },
    },
  };
}

function makeCached(
  events: RemoteEventEnvelope[],
  cursor: number,
  replayEpoch = 'epoch-1',
): CachedRemoteSessionEntry {
  return {
    events,
    direct: false,
    cursor,
    commands: [],
    fetchedAt: 1_000,
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch,
    },
  };
}

function makeHistoryResult(
  events: RemoteEventEnvelope[],
  cursor: number,
  opts?: {
    truncatedReset?: boolean;
    replayEpoch?: string;
    detail?: RemoteSessionDetail | null;
  },
): HistoryReadResult {
  const replayEpoch = opts?.replayEpoch ?? 'epoch-1';
  return {
    detail: opts?.detail ?? {
      provider: 'codex',
      cursor,
      replay_epoch: replayEpoch,
      commands: [],
      resume: { transcript: cursor, approvals: null },
      binding: null,
    },
    events,
    truncatedReset: opts?.truncatedReset ?? false,
    direct: false,
    commands: [],
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch,
    },
  };
}

const BASE_ITEMS = [
  { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Question 1' },
  { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Answer 1', phase: 'final_answer' },
];

describe('mergeHistoryWithLiveEvents trailing snapshot and empty fast-resume guards', () => {
  it('rejects a stale snapshot followed by a trailing turn/completed or error envelope', () => {
    const base = makeSnapshot(10, BASE_ITEMS);
    const liveAnswer = makeEvent(11, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Final live answer', phase: 'final_answer' },
    });
    const trailingCompleted = makeEvent(13, 'turn/completed', {
      turn: { id: 't2', status: 'completed', durationMs: 1200 },
    });
    const trailingError = makeEvent(13, 'error', {
      turnId: 't2',
      message: 'transient disconnect',
    });
    const staleSnapshot = makeSnapshot(12, BASE_ITEMS);
    const cached = makeCached([base], 10);

    // Trailing turn/completed from live SSE
    const liveWithCompleted = [base, liveAnswer, trailingCompleted];
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleSnapshot], 12), cached, liveWithCompleted)).toBeNull();

    // Trailing error envelope from live SSE
    const liveWithError = [base, liveAnswer, trailingError];
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleSnapshot], 12), cached, liveWithError)).toBeNull();

    // Trailing turn/completed returned directly in HTTP history
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([staleSnapshot, trailingCompleted], 13),
        cached,
        [base, liveAnswer],
      ),
    ).toBeNull();

    // Streaming delta followed by trailing turn/completed with stale snapshot
    const liveDelta = makeEvent(11, 'item/agentMessage/delta', {
      turnId: 't2',
      itemId: 'a2',
      delta: 'Streaming partial answer',
    });
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([staleSnapshot], 12),
        cached,
        [base, liveDelta, trailingCompleted],
      ),
    ).toBeNull();

    // Foreground reconcileHistoryRefresh preserves live events when merge returns null
    const reconciled = reconcileHistoryRefresh({
      result: makeHistoryResult([staleSnapshot], 12),
      cachedHit: cached,
      liveEvents: liveWithCompleted,
      isBackground: false,
      currentSession: undefined,
      detailRequestedAt: 2_000,
      runnerId: RUNNER_ID,
    });
    expect(reconciled.nextEvents).toBeNull();
  });

  it('accepts confirmed snapshots with trailing completion and preserves post-snapshot live events', () => {
    const base = makeSnapshot(10, BASE_ITEMS);
    const liveAnswer = makeEvent(11, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Final live answer', phase: 'final_answer' },
    });
    const trailingCompleted = makeEvent(13, 'turn/completed', {
      turn: { id: 't2', status: 'completed', durationMs: 1200 },
    });
    const confirmedSnapshot = makeSnapshot(12, [
      ...BASE_ITEMS,
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Final live answer', phase: 'final_answer' },
    ]);
    const cached = makeCached([base], 10);

    const confirmedMerged = mergeHistoryWithLiveEvents(
      makeHistoryResult([confirmedSnapshot], 12),
      cached,
      [base, liveAnswer, trailingCompleted],
    );
    expect(confirmedMerged?.map((e) => e.cursor)).toEqual([12, 13]);

    // Live item at cursor 14 > snapshot cursor 12 survives in merged tail after snapshot@12
    const newerLiveAnswer = makeEvent(14, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Newer live answer', phase: 'final_answer' },
    });
    const preservedTailMerged = mergeHistoryWithLiveEvents(
      makeHistoryResult([makeSnapshot(12, BASE_ITEMS)], 12),
      cached,
      [base, newerLiveAnswer],
    );
    expect(preservedTailMerged?.map((e) => e.cursor)).toEqual([12, 14]);
  });

  it('rejects empty non-truncated fast-resume pages while preserving truncatedReset and replay_epoch resets', () => {
    const live = [makeSnapshot(10, BASE_ITEMS)];
    const cached = makeCached(live, 10, 'epoch-1');
    const detail: RemoteSessionDetail = {
      provider: 'codex',
      cursor: 20,
      replay_epoch: 'epoch-1',
      commands: [],
      resume: { transcript: 20, approvals: null },
      binding: null,
    };

    // Confirm fast-resume jumps startCursor with empty existingEvents
    const windowRange = historyFetchWindow(cached, detail);
    expect(windowRange.existingEvents).toEqual([]);
    expect(windowRange.startCursor).toBeGreaterThan(cached.cursorMeta.cursor);

    // Empty non-truncated HTTP page must return null (no blank flash)
    const emptyFastResume = makeHistoryResult([], 20, { truncatedReset: false, replayEpoch: 'epoch-1', detail });
    expect(mergeHistoryWithLiveEvents(emptyFastResume, cached, live)).toBeNull();

    // Foreground reconcileHistoryRefresh must also reject the empty wipe
    const foreground = reconcileHistoryRefresh({
      result: emptyFastResume,
      cachedHit: cached,
      liveEvents: live,
      isBackground: false,
      currentSession: undefined,
      detailRequestedAt: 2_000,
      runnerId: RUNNER_ID,
    });
    expect(foreground.nextEvents).toBeNull();

    // Genuine server-side truncatedReset === true must still replace stale state
    const truncated = makeHistoryResult([], 20, { truncatedReset: true, replayEpoch: 'epoch-1', detail });
    expect(mergeHistoryWithLiveEvents(truncated, cached, live)).toEqual([]);

    // Genuine replay_epoch reset must still replace stale state
    const epochReset = makeHistoryResult([], 20, {
      truncatedReset: false,
      replayEpoch: 'epoch-2',
      detail: { ...detail, replay_epoch: 'epoch-2' },
    });
    expect(mergeHistoryWithLiveEvents(epochReset, cached, live)).toEqual([]);

    // Empty non-truncated merge when live has no transcript content is allowed
    const controlOnlyLive = [makeEvent(10, 'turn/started', { turn: { id: 't1' } })];
    expect(mergeHistoryWithLiveEvents(emptyFastResume, makeCached(controlOnlyLive, 10), controlOnlyLive)).toEqual([]);
  });

  it('maintains 0/50 live-answer drops (D2A) and 0/50 blank flashes (D2B) across N=50 runs', () => {
    const N = 50;
    let d2aDrops = 0;
    let d2aDuplicates = 0;
    let d2bBlanks = 0;
    const d2aLatenciesMs: number[] = [];
    const d2bLatenciesMs: number[] = [];

    for (let i = 0; i < N; i++) {
      const base = makeSnapshot(10, BASE_ITEMS);
      const liveAnswer = makeEvent(11, 'item/completed', {
        turnId: `t2-${i}`,
        item: { type: 'agentMessage', id: `a2-${i}`, text: `Live reply ${i}`, phase: 'final_answer' },
      });
      const trailing = i % 2 === 0
        ? makeEvent(13, 'turn/completed', { turn: { id: `t2-${i}`, status: 'completed' } })
        : makeEvent(13, 'error', { turnId: `t2-${i}`, message: 'stream hiccup' });
      const live = [base, liveAnswer, trailing];
      const cached = makeCached([base], 10);
      const stale = makeHistoryResult([makeSnapshot(12, BASE_ITEMS)], 12);

      const t0 = performance.now();
      const mergedA = mergeHistoryWithLiveEvents(stale, cached, live);
      d2aLatenciesMs.push(performance.now() - t0);
      const effectiveA = mergedA ?? live;
      const foldedA = foldRemoteEvents(effectiveA, HUB_SESSION_ID).items;
      const matches = foldedA.filter((item) => item.text === `Live reply ${i}`);
      if (matches.length === 0) d2aDrops++;
      if (matches.length > 1) d2aDuplicates++;

      const liveB = [makeSnapshot(10, BASE_ITEMS)];
      const cachedB = makeCached(liveB, 10);
      const emptyB = makeHistoryResult([], 20, { truncatedReset: false });
      const t1 = performance.now();
      const mergedB = mergeHistoryWithLiveEvents(emptyB, cachedB, liveB);
      d2bLatenciesMs.push(performance.now() - t1);
      const effectiveB = mergedB ?? liveB;
      const foldedB = foldRemoteEvents(effectiveB, HUB_SESSION_ID).items;
      if (foldedB.length === 0) d2bBlanks++;
    }

    const percentile = (values: number[], p: number) => {
      const sorted = [...values].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
      return sorted[idx]!;
    };

    expect(d2aDrops).toBe(0);
    expect(d2aDuplicates).toBe(0);
    expect(d2bBlanks).toBe(0);
    expect(percentile(d2aLatenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(d2aLatenciesMs, 0.95)).toBeLessThan(5);
    expect(percentile(d2bLatenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(d2bLatenciesMs, 0.95)).toBeLessThan(5);
  });

  it('R1a: accepts preserved live tails in background snapshot guard and reconcileHistoryRefresh while rejecting stale snapshots without tail', () => {
    const base = makeSnapshot(10, BASE_ITEMS);
    const newerLiveAnswer = makeEvent(14, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Newer live answer', phase: 'final_answer' },
    });
    const prev = [base, newerLiveAnswer];
    const snapshot12 = makeSnapshot(12, BASE_ITEMS);
    const nextWithTail = [snapshot12, newerLiveAnswer];

    // Direct guard must accept [snapshot@12, liveAnswer@14]
    expect(shouldRejectRegressiveBackgroundSnapshot(prev, nextWithTail, false)).toBe(false);

    // Background reconcileHistoryRefresh must accept [snapshot@12, liveAnswer@14] so cursor converges
    const cached = makeCached([base], 10);
    const bgReconciled = reconcileHistoryRefresh({
      result: makeHistoryResult([snapshot12], 12),
      cachedHit: cached,
      liveEvents: prev,
      isBackground: true,
      currentSession: undefined,
      detailRequestedAt: 2_000,
      runnerId: RUNNER_ID,
    });
    expect(bgReconciled.nextEvents?.map((e) => e.cursor)).toEqual([12, 14]);

    // Shorter-prefix snapshot with preserved trailing event carrying newer turn/message progress must be accepted
    const longerPrev = [
      makeSnapshot(10, [
        ...BASE_ITEMS,
        { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Question 2' },
      ]),
    ];
    const shorterWithNewerTail = [
      makeSnapshot(12, BASE_ITEMS),
      makeEvent(14, 'item/completed', {
        turnId: 't3',
        item: { type: 'agentMessage', id: 'a3', text: 'Turn 3 live answer', phase: 'final_answer' },
      }),
    ];
    expect(shouldRejectRegressiveBackgroundSnapshot(longerPrev, shorterWithNewerTail, false)).toBe(false);

    // Negative guard: stale snapshot without live tail must still be rejected
    expect(shouldRejectRegressiveBackgroundSnapshot(prev, [snapshot12], false)).toBe(true);

    // Negative guard: Codex same-turn compaction regression to an earlier final_answer must still be rejected
    const compactedPrev = [
      makeSnapshot(10, [
        ...BASE_ITEMS,
        { kind: 'message', role: 'assistant', id: 'a2-old', turn_id: 't2', text: 'Draft final', phase: 'final_answer' },
        { kind: 'message', role: 'assistant', id: 'a2-new', turn_id: 't2', text: 'Updated final', phase: 'final_answer' },
      ]),
    ];
    const regressedSameTurn = [
      makeSnapshot(12, [
        ...BASE_ITEMS,
        { kind: 'message', role: 'assistant', id: 'a2-old', turn_id: 't2', text: 'Draft final', phase: 'final_answer' },
      ]),
    ];
    expect(shouldRejectRegressiveBackgroundSnapshot(compactedPrev, regressedSameTurn, false)).toBe(true);
  });

  it('R1b: rejects non-truncated delta-only refreshes that drop a loaded snapshot while preserving resets and cold-start streams', () => {
    const multiTurnItems = [
      ...BASE_ITEMS,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Question 2' },
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Answer 2', phase: 'final_answer' },
    ];
    const loadedLive = [makeSnapshot(10, multiTurnItems)];
    const cached = makeCached(loadedLive, 10, 'epoch-1');
    const deltaEvent = makeEvent(15, 'item/agentMessage/delta', {
      turnId: 't3',
      itemId: 'a3',
      delta: 'Streaming turn 3',
    });

    // Non-truncated delta-only HTTP refresh must return null instead of wiping multi-turn history
    const deltaOnlyResult = makeHistoryResult([deltaEvent], 15, { truncatedReset: false, replayEpoch: 'epoch-1' });
    expect(mergeHistoryWithLiveEvents(deltaOnlyResult, cached, loadedLive)).toBeNull();

    const reconciledBg = reconcileHistoryRefresh({
      result: deltaOnlyResult,
      cachedHit: cached,
      liveEvents: loadedLive,
      isBackground: true,
      currentSession: undefined,
      detailRequestedAt: 2_000,
      runnerId: RUNNER_ID,
    });
    expect(reconciledBg.nextEvents).toBeNull();

    // Defense-in-depth: snapshot guard rejects delta-only next when prev holds a loaded snapshot with content
    expect(shouldRejectRegressiveBackgroundSnapshot(loadedLive, [deltaEvent], false)).toBe(true);

    // truncatedReset === true must still accept the replacement
    const truncatedDelta = makeHistoryResult([deltaEvent], 15, { truncatedReset: true, replayEpoch: 'epoch-1' });
    expect(mergeHistoryWithLiveEvents(truncatedDelta, cached, loadedLive)).toEqual([deltaEvent]);

    // replay_epoch change must still accept the replacement
    const epochResetDelta = makeHistoryResult([deltaEvent], 15, { truncatedReset: false, replayEpoch: 'epoch-2' });
    expect(mergeHistoryWithLiveEvents(epochResetDelta, cached, loadedLive)).toEqual([deltaEvent]);

    // Cold-start streaming live (no loaded snapshot) must still accept delta-only merge
    const coldLive = [
      makeEvent(11, 'item/agentMessage/delta', { turnId: 't1', itemId: 'a1', delta: 'Cold partial' }),
    ];
    expect(mergeHistoryWithLiveEvents(deltaOnlyResult, makeCached(coldLive, 11), coldLive)).toEqual([deltaEvent]);
    expect(shouldRejectRegressiveBackgroundSnapshot(coldLive, [deltaEvent], false)).toBe(false);

    // Control-only live (no snapshot) must still accept delta-only merge
    const controlOnlyLive = [makeEvent(10, 'turn/started', { turn: { id: 't1' } })];
    expect(mergeHistoryWithLiveEvents(deltaOnlyResult, makeCached(controlOnlyLive, 10), controlOnlyLive)).toEqual([deltaEvent]);
  });

  it('maintains 0/50 R1a false rejects and 0/50 R1b history wipes across N=50 runs', () => {
    const N = 50;
    const multiTurnItems = [
      ...BASE_ITEMS,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Question 2' },
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Answer 2', phase: 'final_answer' },
    ];
    let r1aFalseRejects = 0;
    let r1bHistoryWipes = 0;
    const r1aLatenciesMs: number[] = [];
    const r1bLatenciesMs: number[] = [];

    for (let i = 0; i < N; i++) {
      const base = makeSnapshot(10, BASE_ITEMS);
      const liveAnswer = makeEvent(14, 'item/completed', {
        turnId: `t2-${i}`,
        item: { type: 'agentMessage', id: `a2-${i}`, text: `Live answer ${i}`, phase: 'final_answer' },
      });
      const liveA = [base, liveAnswer];
      const cachedA = makeCached([base], 10);
      const httpSnapA = makeHistoryResult([makeSnapshot(12, BASE_ITEMS)], 12);

      const t0 = performance.now();
      const recA = reconcileHistoryRefresh({
        result: httpSnapA,
        cachedHit: cachedA,
        liveEvents: liveA,
        isBackground: true,
        currentSession: undefined,
        detailRequestedAt: 2_000,
        runnerId: RUNNER_ID,
      });
      r1aLatenciesMs.push(performance.now() - t0);
      if (recA.nextEvents === null) r1aFalseRejects++;

      const liveB = [makeSnapshot(10, multiTurnItems)];
      const cachedB = makeCached(liveB, 10);
      const deltaOnlyB = makeHistoryResult([
        makeEvent(15, 'item/agentMessage/delta', {
          turnId: `t3-${i}`,
          itemId: `a3-${i}`,
          delta: `Delta ${i}`,
        }),
      ], 15);

      const t1 = performance.now();
      const mergedB = mergeHistoryWithLiveEvents(deltaOnlyB, cachedB, liveB);
      r1bLatenciesMs.push(performance.now() - t1);
      const effectiveB = mergedB ?? liveB;
      const foldedB = foldRemoteEvents(effectiveB, HUB_SESSION_ID).items;
      if (!foldedB.some((item) => item.text === 'Question 1')) r1bHistoryWipes++;
    }

    const percentile = (values: number[], p: number) => {
      const sorted = [...values].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
      return sorted[idx]!;
    };

    expect(r1aFalseRejects).toBe(0);
    expect(r1bHistoryWipes).toBe(0);
    expect(percentile(r1aLatenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(r1aLatenciesMs, 0.95)).toBeLessThan(5);
    expect(percentile(r1bLatenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(r1bLatenciesMs, 0.95)).toBeLessThan(5);
  });

  it('rejects turnless delayed snapshots that only add a user message or tool after a live completed assistant reply', () => {
    const baseItems = [
      { kind: 'message', role: 'user', text: 'u1' },
      { kind: 'message', role: 'assistant', text: 'a1' },
    ];
    const base = makeSnapshot(10, baseItems);
    const liveReply = makeEvent(11, 'item/completed', {
      item: { type: 'agentMessage', id: 'a2', text: 'a2' },
    });
    const live = [base, liveReply];
    const liveWithoutId = [
      base,
      makeEvent(11, 'item/completed', { item: { type: 'agentMessage', text: 'a2' } }),
    ];
    const cached = makeCached([base], 10);

    const delayedUserOnlySnapshot = makeSnapshot(12, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
    ]);
    const delayedToolOnlySnapshot = makeSnapshot(12, [
      ...baseItems,
      { kind: 'tool', label: 'bash', text: 'ls' },
    ]);

    // Direct guard must reject both user-only and tool-only delayed snapshots (with or without item id)
    expect(missingStreamContent(live, delayedUserOnlySnapshot)).toBe(true);
    expect(missingStreamContent(liveWithoutId, delayedUserOnlySnapshot)).toBe(true);
    expect(missingStreamContent(live, delayedToolOnlySnapshot)).toBe(true);

    // HTTP refresh path must reject delayed user-only snapshot and preserve a2
    expect(
      mergeHistoryWithLiveEvents(makeHistoryResult([delayedUserOnlySnapshot], 12), cached, live),
    ).toBeNull();
    const reconciled = reconcileHistoryRefresh({
      result: makeHistoryResult([delayedUserOnlySnapshot], 12),
      cachedHit: cached,
      liveEvents: live,
      isBackground: false,
      currentSession: undefined,
      detailRequestedAt: 2_000,
      runnerId: RUNNER_ID,
    });
    expect(reconciled.nextEvents).toBeNull();

    // SSE replay path must skip delayed user-only snapshot and keep live a2
    const sseMerged = mergeStreamFrames(cached, live, [delayedUserOnlySnapshot]);
    expect(sseMerged).toEqual(live);
    const folded = foldRemoteEvents(sseMerged, HUB_SESSION_ID).items;
    expect(folded.some((item) => item.kind === 'assistant' && item.text === 'a2')).toBe(true);
    expect(folded.some((item) => item.kind === 'user' && item.text === 'u2')).toBe(false);
  });

  it('accepts turnless snapshots when a new assistant reply arrives, including duplicate assistant text without stable IDs', () => {
    const baseItems = [
      { kind: 'message', role: 'user', text: 'u1' },
      { kind: 'message', role: 'assistant', text: 'OK' },
    ];
    const base = makeSnapshot(10, baseItems);
    const cached = makeCached([base], 10);

    // Distinct new assistant reply advances normally on both HTTP and SSE paths
    const liveDistinct = [
      base,
      makeEvent(11, 'item/completed', { item: { type: 'agentMessage', text: 'a2' } }),
    ];
    const advancedSnapshot = makeSnapshot(12, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
      { kind: 'message', role: 'assistant', text: 'a2' },
    ]);
    expect(missingStreamContent(liveDistinct, advancedSnapshot)).toBe(false);
    expect(
      mergeHistoryWithLiveEvents(makeHistoryResult([advancedSnapshot], 12), cached, liveDistinct)?.map((e) => e.cursor),
    ).toEqual([12]);
    const sseAdvanced = mergeStreamFrames(cached, liveDistinct, [advancedSnapshot]);
    expect(sseAdvanced.at(-1)?.cursor).toBe(12);
    const foldedAdvanced = foldRemoteEvents(sseAdvanced, HUB_SESSION_ID).items;
    expect(foldedAdvanced.map((item) => [item.kind, item.text])).toEqual([
      ['user', 'u1'],
      ['assistant', 'OK'],
      ['user', 'u2'],
      ['assistant', 'a2'],
    ]);

    // Duplicate assistant text without stable IDs must not be misclassified as an old entry
    const liveDuplicate = [
      base,
      makeEvent(11, 'item/completed', { item: { type: 'agentMessage', text: 'OK' } }),
    ];
    const duplicateAssistantSnapshot = makeSnapshot(12, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
      { kind: 'message', role: 'assistant', text: 'OK' },
    ]);
    expect(missingStreamContent(liveDuplicate, duplicateAssistantSnapshot)).toBe(false);

    // Stale snapshot with only new user message after duplicate-text assistant reply is still rejected
    const staleAfterDuplicate = makeSnapshot(12, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
    ]);
    expect(missingStreamContent(liveDuplicate, staleAfterDuplicate)).toBe(true);
  });

  it('preserves turnless user-only and tool-only completion behavior when no assistant reply is unconfirmed', () => {
    const baseItems = [
      { kind: 'message', role: 'user', text: 'u1' },
      { kind: 'message', role: 'assistant', text: 'a1' },
    ];
    const base = makeSnapshot(10, baseItems);

    // Unconfirmed tail has only a completed userMessage: new user entry passes, tool-only is rejected
    const liveUserOnly = [
      base,
      makeEvent(11, 'item/completed', { item: { type: 'userMessage', text: 'u2' } }),
    ];
    const snapshotWithUser = makeSnapshot(12, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
    ]);
    const snapshotWithToolOnly = makeSnapshot(12, [
      ...baseItems,
      { kind: 'tool', label: 'bash', text: 'pwd' },
    ]);
    expect(missingStreamContent(liveUserOnly, snapshotWithUser)).toBe(false);
    expect(missingStreamContent(liveUserOnly, snapshotWithToolOnly)).toBe(true);

    // Unconfirmed tail has only a completed tool item: new tool entry passes
    const liveToolOnly = [
      base,
      makeEvent(11, 'item/completed', { item: { type: 'commandExecution', command: 'pwd' } }),
    ];
    expect(missingStreamContent(liveToolOnly, snapshotWithToolOnly)).toBe(false);
  });
});
