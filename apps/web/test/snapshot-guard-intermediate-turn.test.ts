/**
 * Regression tests for snapshot guard intermediate-turn protection.
 * Ensures stale intermediate-turn snapshots (e.g. t2) cannot overwrite newer live
 * completed or streaming turns (e.g. t3) unless the snapshot confirms the live
 * turn or includes it strictly before a subsequent turn (e.g. t3 -> t4).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteSessionDetail,
} from '../src/lib/agenthubRemoteClient';
import { mergeHistoryWithLiveEvents, mergeStreamFrames } from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';
import { missingStreamContent } from '../src/state/agentHubSnapshotGuard';

const RUNNER_ID = 'desk';
const HUB_ID = 'hub-intermediate';

function makeSnapshot(cursor: number, items: Array<Record<string, unknown>>): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_ID,
        raw: { params: { items } },
      },
    },
  };
}

function makeEvent(cursor: number, kind: string, params: Record<string, unknown>): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: HUB_ID,
        raw: { params },
      },
    },
  };
}

function makeCached(
  events: RemoteEventEnvelope[],
  cursor: number,
  options: { direct?: boolean; replayEpoch?: string } = {},
): CachedRemoteSessionEntry {
  return {
    events,
    cursor,
    commands: [],
    fetchedAt: 1,
    direct: options.direct ?? false,
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: options.replayEpoch ?? 'epoch-1',
    },
  };
}

function makeHistoryResult(
  events: RemoteEventEnvelope[],
  cursor: number,
  options: { direct?: boolean; truncatedReset?: boolean; detail?: RemoteSessionDetail | null; replayEpoch?: string } = {},
) {
  return {
    detail: options.detail ?? null,
    events,
    truncatedReset: options.truncatedReset ?? false,
    direct: options.direct ?? false,
    commands: [],
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: options.replayEpoch ?? 'epoch-1',
    },
  };
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

const BASE_T1_ITEMS = [
  { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Turn 1 prompt' },
  { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Turn 1 answer', phase: 'final_answer' },
];

const STALE_INTERMEDIATE_T2_ITEMS = [
  ...BASE_T1_ITEMS,
  { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Turn 2 prompt' },
  { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Turn 2 answer', phase: 'final_answer' },
];

describe('Snapshot guard intermediate-turn protection', () => {
  it('rejects a stale intermediate snapshot (t2) when live SSE holds a completed turn (t3)', () => {
    const base = makeSnapshot(10, BASE_T1_ITEMS);
    const liveCompletedT3 = makeEvent(11, 'item/completed', {
      turnId: 't3',
      item: { type: 'agentMessage', id: 'a3', text: 'Turn 3 completed answer', phase: 'final_answer' },
    });
    const staleT2 = makeSnapshot(12, STALE_INTERMEDIATE_T2_ITEMS);
    const cached = makeCached([base], 10);
    const live = mergeStreamFrames(cached, cached.events, [liveCompletedT3]);

    expect(missingStreamContent(live, staleT2)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleT2], 12), cached, live)).toBeNull();
    expect(mergeStreamFrames(cached, live, [staleT2])).toEqual(live);

    // Direct local snapshot path also rejects stale intermediate t2
    const directBase = makeSnapshot(0, BASE_T1_ITEMS);
    const directCached = makeCached([directBase], 0, { direct: true });
    const directLive = mergeStreamFrames(directCached, directCached.events, [liveCompletedT3]);
    const directStaleT2 = makeSnapshot(0, STALE_INTERMEDIATE_T2_ITEMS);
    expect(
      mergeHistoryWithLiveEvents(makeHistoryResult([directStaleT2], 0, { direct: true }), { ...directCached, events: directLive }, directLive),
    ).toBeNull();

    const folded = foldRemoteEvents(live, HUB_ID).items;
    expect(folded.some(item => item.text === 'Turn 3 completed answer')).toBe(true);
  });

  it('rejects a stale intermediate snapshot (t2) when live SSE holds a streaming delta in turn (t3)', () => {
    const base = makeSnapshot(20, BASE_T1_ITEMS);
    const liveDeltaT3 = makeEvent(21, 'item/agentMessage/delta', {
      turnId: 't3',
      itemId: 'a3',
      delta: 'Turn 3 streaming delta',
    });
    const staleT2 = makeSnapshot(22, STALE_INTERMEDIATE_T2_ITEMS);
    const cached = makeCached([base], 20);
    const live = mergeStreamFrames(cached, cached.events, [liveDeltaT3]);

    expect(missingStreamContent(live, staleT2)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleT2], 22), cached, live)).toBeNull();
    expect(mergeStreamFrames(cached, live, [staleT2])).toEqual(live);

    // Also reject when streaming delta has turnId without itemId
    const liveTurnOnlyDelta = makeEvent(21, 'item/agentMessage/delta', {
      turnId: 't3',
      delta: 'Turn 3 turn-only delta',
    });
    const liveTurnOnly = mergeStreamFrames(cached, cached.events, [liveTurnOnlyDelta]);
    expect(missingStreamContent(liveTurnOnly, staleT2)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleT2], 22), cached, liveTurnOnly)).toBeNull();
  });

  it('accepts a valid forward snapshot containing live turn t3 strictly before subsequent turn t4', () => {
    const base = makeSnapshot(30, BASE_T1_ITEMS);
    const cached = makeCached([base], 30);

    // Completed live turn t3: snapshot contains t3 before t4 (even if t3 text/id was compacted)
    const liveCompletedT3 = makeEvent(31, 'item/completed', {
      turnId: 't3',
      item: { type: 'agentMessage', id: 'a3-wire', text: 'Turn 3 live answer', phase: 'final_answer' },
    });
    const liveCompleted = mergeStreamFrames(cached, cached.events, [liveCompletedT3]);
    const forwardWithT3AndT4 = makeSnapshot(35, [
      { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Turn 3 prompt' },
      { kind: 'message', role: 'assistant', id: 'a3-snap', turn_id: 't3', text: 'Turn 3 compacted', phase: 'final_answer' },
      { kind: 'message', role: 'user', id: 'u4', turn_id: 't4', text: 'Turn 4 prompt' },
      { kind: 'message', role: 'assistant', id: 'a4', turn_id: 't4', text: 'Turn 4 answer', phase: 'final_answer' },
    ]);
    expect(missingStreamContent(liveCompleted, forwardWithT3AndT4)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([forwardWithT3AndT4], 35), cached, liveCompleted)).toEqual([
      forwardWithT3AndT4,
    ]);
    expect(mergeStreamFrames(cached, liveCompleted, [forwardWithT3AndT4]).at(-1)).toEqual(forwardWithT3AndT4);

    // Streaming live delta in t3: snapshot containing t3 before t4 advances cleanly
    const liveDeltaT3 = makeEvent(31, 'item/agentMessage/delta', {
      turnId: 't3',
      itemId: 'a3-wire',
      delta: 'Turn 3 partial',
    });
    const liveStreaming = mergeStreamFrames(cached, cached.events, [liveDeltaT3]);
    expect(missingStreamContent(liveStreaming, forwardWithT3AndT4)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([forwardWithT3AndT4], 35), cached, liveStreaming)).toEqual([
      forwardWithT3AndT4,
    ]);
    expect(mergeStreamFrames(cached, liveStreaming, [forwardWithT3AndT4]).at(-1)).toEqual(forwardWithT3AndT4);
  });

  it('rejects a delayed t3->t4 snapshot when live SSE holds multi-turn streaming tails (t3 + t5)', () => {
    const base = makeSnapshot(50, BASE_T1_ITEMS);
    const cached = makeCached([base], 50);
    const delayedT3ToT4 = makeSnapshot(54, [
      ...BASE_T1_ITEMS,
      { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Turn 3 prompt' },
      { kind: 'message', role: 'assistant', id: 'a3', turn_id: 't3', text: 'Turn 3 answer', phase: 'final_answer' },
      { kind: 'message', role: 'user', id: 'u4', turn_id: 't4', text: 'Turn 4 prompt' },
      { kind: 'message', role: 'assistant', id: 'a4', turn_id: 't4', text: 'Turn 4 answer', phase: 'final_answer' },
    ]);

    // Case 1: both t3 and t5 carry itemIds (a3 confirmed, a5 missing)
    const multiStreamingWithIds = mergeStreamFrames(cached, cached.events, [
      makeEvent(51, 'item/agentMessage/delta', { turnId: 't3', itemId: 'a3', delta: 'Turn 3 partial' }),
      makeEvent(52, 'item/agentMessage/delta', { turnId: 't5', itemId: 'a5', delta: 'Turn 5 streaming' }),
    ]);
    expect(missingStreamContent(multiStreamingWithIds, delayedT3ToT4)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([delayedT3ToT4], 54), cached, multiStreamingWithIds)).toBeNull();
    expect(mergeStreamFrames(cached, multiStreamingWithIds, [delayedT3ToT4])).toEqual(multiStreamingWithIds);

    // Case 2: turn-only deltas without itemIds (t3 progressed in snapshot, t5 missing)
    const multiStreamingTurnOnly = mergeStreamFrames(cached, cached.events, [
      makeEvent(51, 'item/agentMessage/delta', { turnId: 't3', delta: 'Turn 3 partial' }),
      makeEvent(52, 'item/agentMessage/delta', { turnId: 't5', delta: 'Turn 5 streaming' }),
    ]);
    expect(missingStreamContent(multiStreamingTurnOnly, delayedT3ToT4)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([delayedT3ToT4], 54), cached, multiStreamingTurnOnly)).toBeNull();
    expect(mergeStreamFrames(cached, multiStreamingTurnOnly, [delayedT3ToT4])).toEqual(multiStreamingTurnOnly);

    // Case 3: t3 carries itemId (confirmed) while t5 is turn-only (missing)
    const mixedItemIdStreaming = mergeStreamFrames(cached, cached.events, [
      makeEvent(51, 'item/agentMessage/delta', { turnId: 't3', itemId: 'a3', delta: 'Turn 3 partial' }),
      makeEvent(52, 'item/agentMessage/delta', { turnId: 't5', delta: 'Turn 5 streaming' }),
    ]);
    expect(missingStreamContent(mixedItemIdStreaming, delayedT3ToT4)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([delayedT3ToT4], 54), cached, mixedItemIdStreaming)).toBeNull();

    // Forward snapshot containing both t3 and t5 strictly before t6 advances cleanly
    const forwardWithT3T5T6 = makeSnapshot(56, [
      ...BASE_T1_ITEMS,
      { kind: 'message', role: 'assistant', id: 'a3-compacted', turn_id: 't3', text: 'Turn 3 compacted' },
      { kind: 'message', role: 'assistant', id: 'a5-compacted', turn_id: 't5', text: 'Turn 5 compacted' },
      { kind: 'message', role: 'assistant', id: 'a6', turn_id: 't6', text: 'Turn 6 answer', phase: 'final_answer' },
    ]);
    expect(missingStreamContent(multiStreamingWithIds, forwardWithT3T5T6)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([forwardWithT3T5T6], 56), cached, multiStreamingWithIds)).toEqual([
      forwardWithT3T5T6,
    ]);
    expect(missingStreamContent(multiStreamingTurnOnly, forwardWithT3T5T6)).toBe(false);
    expect(missingStreamContent(mixedItemIdStreaming, forwardWithT3T5T6)).toBe(false);
  });

  it('rejects a delayed t3->t4 snapshot when live SSE holds mixed completed t3 + streaming t5 tail', () => {
    const base = makeSnapshot(60, BASE_T1_ITEMS);
    const cached = makeCached([base], 60);
    const liveMixed = mergeStreamFrames(cached, cached.events, [
      makeEvent(61, 'item/completed', {
        turnId: 't3',
        item: { type: 'agentMessage', id: 'a3-wire', text: 'Turn 3 completed answer', phase: 'final_answer' },
      }),
      makeEvent(62, 'item/agentMessage/delta', {
        turnId: 't5',
        itemId: 'a5',
        delta: 'Turn 5 streaming delta',
      }),
    ]);

    // Delayed snapshot advances t3 -> t4 (compacting t3 so t3 completed stays in missing) without t5
    const delayedT3ToT4 = makeSnapshot(64, [
      ...BASE_T1_ITEMS,
      { kind: 'message', role: 'assistant', id: 'a3-snap', turn_id: 't3', text: 'Turn 3 compacted', phase: 'final_answer' },
      { kind: 'message', role: 'assistant', id: 'a4', turn_id: 't4', text: 'Turn 4 answer', phase: 'final_answer' },
    ]);
    expect(missingStreamContent(liveMixed, delayedT3ToT4)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([delayedT3ToT4], 64), cached, liveMixed)).toBeNull();
    expect(mergeStreamFrames(cached, liveMixed, [delayedT3ToT4])).toEqual(liveMixed);

    // Snapshot ending in t5 without confirming a5 is also rejected
    const incompleteT5Snap = makeSnapshot(65, [
      ...BASE_T1_ITEMS,
      { kind: 'message', role: 'assistant', id: 'a3-snap', turn_id: 't3', text: 'Turn 3 compacted', phase: 'final_answer' },
      { kind: 'message', role: 'user', id: 'u5', turn_id: 't5', text: 'Turn 5 prompt' },
    ]);
    expect(missingStreamContent(liveMixed, incompleteT5Snap)).toBe(true);

    // Snapshot confirming t5 (with t3 before t5) accepts cleanly
    const confirmedT5Snap = makeSnapshot(66, [
      ...BASE_T1_ITEMS,
      { kind: 'message', role: 'assistant', id: 'a3-snap', turn_id: 't3', text: 'Turn 3 compacted', phase: 'final_answer' },
      { kind: 'message', role: 'assistant', id: 'a5', turn_id: 't5', text: 'Turn 5 full answer', phase: 'final_answer' },
    ]);
    expect(missingStreamContent(liveMixed, confirmedT5Snap)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([confirmedT5Snap], 66), cached, liveMixed)).toEqual([
      confirmedT5Snap,
    ]);
    expect(mergeStreamFrames(cached, liveMixed, [confirmedT5Snap]).at(-1)).toEqual(confirmedT5Snap);

    // Snapshot containing both t3 and t5 strictly before t6 accepts cleanly
    const forwardT6Snap = makeSnapshot(67, [
      ...BASE_T1_ITEMS,
      { kind: 'message', role: 'assistant', id: 'a3-snap', turn_id: 't3', text: 'Turn 3 compacted' },
      { kind: 'message', role: 'assistant', id: 'a5-snap', turn_id: 't5', text: 'Turn 5 compacted' },
      { kind: 'message', role: 'assistant', id: 'a6', turn_id: 't6', text: 'Turn 6 answer', phase: 'final_answer' },
    ]);
    expect(missingStreamContent(liveMixed, forwardT6Snap)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([forwardT6Snap], 67), cached, liveMixed)).toEqual([
      forwardT6Snap,
    ]);
  });

  it('preserves truncatedReset and replayEpoch overrides cleanly', () => {
    const base = makeSnapshot(40, BASE_T1_ITEMS);
    const liveCompletedT3 = makeEvent(41, 'item/completed', {
      turnId: 't3',
      item: { type: 'agentMessage', id: 'a3', text: 'Turn 3 live answer', phase: 'final_answer' },
    });
    const staleT2 = makeSnapshot(42, STALE_INTERMEDIATE_T2_ITEMS);
    const cached = makeCached([base], 40, { replayEpoch: 'epoch-1' });
    const live = mergeStreamFrames(cached, cached.events, [liveCompletedT3]);

    // truncatedReset bypasses missingStreamContent
    expect(
      mergeHistoryWithLiveEvents(makeHistoryResult([staleT2], 42, { truncatedReset: true }), cached, live),
    ).toEqual([staleT2]);

    // replayEpoch change bypasses missingStreamContent
    const epochDetail: RemoteSessionDetail = {
      provider: 'codex',
      cursor: 42,
      replay_epoch: 'epoch-2',
      commands: [],
      resume: { transcript: 42, approvals: null },
      binding: null,
    };
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([staleT2], 42, { detail: epochDetail, replayEpoch: 'epoch-2' }),
        cached,
        live,
      ),
    ).toEqual([staleT2]);
  });

  it('prevents wipes across N=50 completed and streaming trials with bounded merge latency', () => {
    const N = 50;
    const base = makeSnapshot(100, BASE_T1_ITEMS);
    const cached = makeCached([base], 100);
    const staleT2 = makeSnapshot(102, STALE_INTERMEDIATE_T2_ITEMS);
    const completedLive = mergeStreamFrames(cached, cached.events, [
      makeEvent(101, 'item/completed', {
        turnId: 't3',
        item: { type: 'agentMessage', id: 'a3', text: 'Turn 3 completed', phase: 'final_answer' },
      }),
    ]);
    const streamingLive = mergeStreamFrames(cached, cached.events, [
      makeEvent(101, 'item/agentMessage/delta', {
        turnId: 't3',
        itemId: 'a3',
        delta: 'Turn 3 streaming',
      }),
    ]);

    let completedWipes = 0;
    let streamingWipes = 0;
    const completedLatencies: number[] = [];
    const streamingLatencies: number[] = [];

    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      const mergedCompleted = mergeHistoryWithLiveEvents(makeHistoryResult([staleT2], 102), cached, completedLive);
      completedLatencies.push(performance.now() - t0);
      if (mergedCompleted !== null) completedWipes += 1;

      const t1 = performance.now();
      const mergedStreaming = mergeHistoryWithLiveEvents(makeHistoryResult([staleT2], 102), cached, streamingLive);
      streamingLatencies.push(performance.now() - t1);
      if (mergedStreaming !== null) streamingWipes += 1;
    }

    completedLatencies.sort((a, b) => a - b);
    streamingLatencies.sort((a, b) => a - b);

    expect(completedWipes).toBe(0);
    expect(streamingWipes).toBe(0);
    expect(percentile(completedLatencies, 95)).toBeLessThan(50);
    expect(percentile(streamingLatencies, 95)).toBeLessThan(50);
  });
});
