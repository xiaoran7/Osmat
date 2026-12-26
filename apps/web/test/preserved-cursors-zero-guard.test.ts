import { describe, expect, it } from 'vitest';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteSessionDetail,
} from '../src/lib/agenthubRemoteClient';
import {
  mergeHistoryWithLiveEvents,
  reconcileHistoryRefresh,
  type readRemoteHistory,
} from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';

type HistoryReadResult = NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;

const RUNNER_ID = 'desk-1';
const HUB_SESSION_ID = 'hub-zero-cursor-guard';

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
  opts?: { direct?: boolean; replayEpoch?: string },
): CachedRemoteSessionEntry {
  const replayEpoch = opts?.replayEpoch ?? 'epoch-1';
  return {
    events,
    direct: opts?.direct ?? false,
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
  opts?: { replayEpoch?: string; detail?: RemoteSessionDetail | null },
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
    truncatedReset: false,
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

describe('mergeHistoryWithLiveEvents preservedCursors positive-cursor guard', () => {
  it('rejects a stale HTTP snapshot with a trailing cursor=0 event when live has newer cursor=0 local-direct or migrated content', () => {
    const localBase = makeSnapshot(0, BASE_ITEMS);
    const localNewerReply = makeEvent(0, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Newer local-direct reply', phase: 'final_answer' },
    });
    const migratedLive = [localBase, localNewerReply];
    const cachedMigrated = makeCached([localBase], 0, { direct: false });
    const cachedDirect = makeCached([localBase], 0, { direct: true });

    const staleSnapshot = makeSnapshot(12, BASE_ITEMS);
    const trailingZeroCompleted = makeEvent(0, 'turn/completed', {
      turn: { id: 't1', status: 'completed', durationMs: 800 },
    });
    const staleResult = makeHistoryResult([staleSnapshot, trailingZeroCompleted], 12);

    // Migrated cache (direct: false, cursor: 0) must reject stale snapshot
    expect(mergeHistoryWithLiveEvents(staleResult, cachedMigrated, migratedLive)).toBeNull();

    // Local-direct cache (direct: true, live[0].cursor === 0) must also reject stale snapshot
    expect(mergeHistoryWithLiveEvents(staleResult, cachedDirect, migratedLive)).toBeNull();

    // Reconcile path preserves live events when mergeHistoryWithLiveEvents returns null
    const reconciled = reconcileHistoryRefresh({
      result: staleResult,
      cachedHit: cachedMigrated,
      liveEvents: migratedLive,
      isBackground: false,
      currentSession: undefined,
      detailRequestedAt: 2_000,
      runnerId: RUNNER_ID,
    });
    expect(reconciled.nextEvents).toBeNull();
  });

  it('keeps positive-cursor trailing event behavior identical without false rejections', () => {
    const base = makeSnapshot(10, BASE_ITEMS);
    const liveAnswerAfterSnap = makeEvent(14, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Post-snapshot live answer', phase: 'final_answer' },
    });
    const staleSnapshot = makeSnapshot(12, BASE_ITEMS);
    const cached = makeCached([base], 10);

    // Positive-cursor live event preserved in merged tail after snapshot@12 must be accepted
    const accepted = mergeHistoryWithLiveEvents(
      makeHistoryResult([staleSnapshot], 12),
      cached,
      [base, liveAnswerAfterSnap],
    );
    expect(accepted?.map((e) => e.cursor)).toEqual([12, 14]);

    // Unconfirmed lower positive-cursor live event alongside a preserved trailing positive-cursor event must still be rejected
    const unconfirmedBeforeSnap = makeEvent(11, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2-missing', text: 'Unconfirmed reply', phase: 'final_answer' },
    });
    const trailingCompleted = makeEvent(13, 'turn/completed', {
      turn: { id: 't2', status: 'completed' },
    });
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([staleSnapshot], 12),
        cached,
        [base, unconfirmedBeforeSnap, trailingCompleted],
      ),
    ).toBeNull();
  });

  it('does not falsely reject an exact preserved cursor=0 event reference while still catching other unpreserved cursor=0 events', () => {
    const base = makeSnapshot(0, BASE_ITEMS);
    const preservedZeroReply = makeEvent(0, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Preserved zero-cursor reply', phase: 'final_answer' },
    });
    const staleSnapshot = makeSnapshot(12, BASE_ITEMS);
    const cached = makeCached([base], 0);

    // Exact same object reference in merged trailing slice is preserved, so no false rejection
    const accepted = mergeHistoryWithLiveEvents(
      makeHistoryResult([staleSnapshot, preservedZeroReply], 12),
      cached,
      [base, preservedZeroReply],
    );
    expect(accepted).toEqual([staleSnapshot, preservedZeroReply]);

    // Distinct unpreserved cursor=0 live event alongside the exact preserved reference must still be rejected
    const unpreservedZeroReply = makeEvent(0, 'item/completed', {
      turnId: 't3',
      item: { type: 'agentMessage', id: 'a3', text: 'Unpreserved zero-cursor reply', phase: 'final_answer' },
    });
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([staleSnapshot, preservedZeroReply], 12),
        cached,
        [base, unpreservedZeroReply, preservedZeroReply],
      ),
    ).toBeNull();
  });

  it('rejects 50/50 stale snapshots with trailing cursor=0 events with 0 missing/duplicate replies across N=50 trials', () => {
    const N = 50;
    let rejectedCount = 0;
    let missingCount = 0;
    let duplicateCount = 0;
    const latenciesMs: number[] = [];

    for (let i = 0; i < N; i++) {
      const localBase = makeSnapshot(0, BASE_ITEMS);
      const replyText = `Newer migrated reply ${i}`;
      const localReply = makeEvent(0, 'item/completed', {
        turnId: `t2-${i}`,
        item: { type: 'agentMessage', id: `a2-${i}`, text: replyText, phase: 'final_answer' },
      });
      const live = [localBase, localReply];
      const cached = makeCached([localBase], 0);
      const staleSnapshot = makeSnapshot(12, BASE_ITEMS);
      const trailingZero = i % 2 === 0
        ? makeEvent(0, 'turn/completed', { turn: { id: 't1', status: 'completed' } })
        : makeEvent(0, 'error', { turnId: 't1', message: 'transient zero-cursor event' });
      const result = makeHistoryResult([staleSnapshot, trailingZero], 12);

      const t0 = performance.now();
      const merged = mergeHistoryWithLiveEvents(result, cached, live);
      latenciesMs.push(performance.now() - t0);

      if (merged === null) rejectedCount++;
      const effective = merged ?? live;
      const folded = foldRemoteEvents(effective, HUB_SESSION_ID).items;
      const matches = folded.filter((item) => item.text === replyText);
      if (matches.length === 0) missingCount++;
      if (matches.length > 1) duplicateCount++;
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p50 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.5))]!;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))]!;

    expect(rejectedCount).toBe(N);
    expect(missingCount).toBe(0);
    expect(duplicateCount).toBe(0);
    expect(p50).toBeLessThan(1);
    expect(p95).toBeLessThan(5);
  });
});
