import { describe, expect, it } from 'vitest';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteSessionDetail,
} from '../src/lib/agenthubRemoteClient';
import { historyFetchWindow } from '../src/state/agentHubDiff';
import {
  mergeHistoryWithLiveEvents,
  reconcileHistoryRefresh,
  type readRemoteHistory,
} from '../src/state/agentHubHistory';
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
});
