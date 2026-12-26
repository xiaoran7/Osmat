/**
 * Regression tests for turn-scoped itemId matching in agentHubSnapshotGuard.
 * Claude and Antigravity runners reuse itemIds (claude_msg, claude_thinking,
 * antigravity_msg, antigravity_reason) across turns; stale Turn 1 snapshots
 * must never falsely confirm Turn 2 completed or streaming replies.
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
import { confirmedMessageIndex, missingStreamContent } from '../src/state/agentHubSnapshotGuard';

const RUNNER_ID = 'desk-reused';
const HUB_ID = 'hub-reused-itemid';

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

function makeEvent(
  cursor: number,
  kind: string,
  params: Record<string, unknown>,
  binding?: Record<string, unknown>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: HUB_ID,
        ...(binding ? { binding } : {}),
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
  options: { direct?: boolean; truncatedReset?: boolean; detail?: RemoteSessionDetail | null } = {},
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
      replayEpoch: 'epoch-1',
    },
  };
}

describe('Snapshot guard turn-scoped reused itemId protection', () => {
  it.each([
    ['claude_msg', 'Claude'],
    ['antigravity_msg', 'Antigravity'],
  ])('rejects stale Turn 1 snapshot for completed Turn 2 reusing %s (%s) and accepts Turn 2 snapshot', (reusedId) => {
    const turn1Items = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Turn 1 prompt' },
      { kind: 'message', role: 'assistant', id: reusedId, turn_id: 't1', text: 'Turn 1 answer', phase: 'final_answer' },
    ];
    const base = makeSnapshot(10, turn1Items);
    const cached = makeCached([base], 10);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(11, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(12, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: reusedId, text: 'Turn 2 completed answer', phase: 'final_answer' },
      }),
    ]);

    const staleTurn1 = makeSnapshot(13, turn1Items);
    expect(missingStreamContent(live, staleTurn1)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleTurn1], 13), cached, live)).toBeNull();
    expect(mergeStreamFrames(cached, live, [staleTurn1])).toEqual(live);
    expect(foldRemoteEvents(live, HUB_ID).items.some(item => item.text === 'Turn 2 completed answer')).toBe(true);

    // Direct local snapshot path also rejects stale Turn 1 snapshot
    const directBase = makeSnapshot(0, turn1Items);
    const directCached = makeCached([directBase], 0, { direct: true });
    const directLive = mergeStreamFrames(directCached, directCached.events, [
      makeEvent(12, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: reusedId, text: 'Turn 2 completed answer', phase: 'final_answer' },
      }),
    ]);
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([makeSnapshot(0, turn1Items)], 0, { direct: true }),
        { ...directCached, events: directLive },
        directLive,
      ),
    ).toBeNull();

    // Fresh Turn 2 snapshot containing both Turn 1 and Turn 2 with the same itemId is accepted cleanly
    const freshTurn2 = makeSnapshot(14, [
      ...turn1Items,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Turn 2 prompt' },
      { kind: 'message', role: 'assistant', id: reusedId, turn_id: 't2', text: 'Turn 2 completed answer', phase: 'final_answer' },
    ]);
    expect(missingStreamContent(live, freshTurn2)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([freshTurn2], 14), cached, live)).toEqual([freshTurn2]);
    expect(mergeStreamFrames(cached, live, [freshTurn2]).at(-1)).toEqual(freshTurn2);
  });

  it.each([
    ['claude_msg', 'item/agentMessage/delta', 'message'],
    ['claude_thinking', 'item/reasoning/textDelta', 'reasoning'],
    ['antigravity_msg', 'item/agentMessage/delta', 'message'],
    ['antigravity_reason', 'item/reasoning/summaryTextDelta', 'reasoning'],
  ])('rejects stale Turn 1 snapshot for streaming Turn 2 reusing %s and accepts Turn 2 snapshot', (reusedId, deltaKind, entryKind) => {
    const turn1Items = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Turn 1 prompt' },
      { kind: entryKind, role: 'assistant', id: reusedId, turn_id: 't1', text: 'Turn 1 content' },
    ];
    // Slightly mutated Turn 1 snapshot bypasses sameEventValue(before, after) so snapshotConfirmsStreamingTail runs
    const staleTurn1Mutated = makeSnapshot(23, [
      ...turn1Items,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Turn 2 prompt' },
    ]);
    const base = makeSnapshot(20, turn1Items);
    const cached = makeCached([base], 20);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(21, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(22, deltaKind, { turnId: 't2', itemId: reusedId, delta: 'Turn 2 streaming chunk' }),
    ]);

    expect(missingStreamContent(live, staleTurn1Mutated)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleTurn1Mutated], 23), cached, live)).toBeNull();
    expect(mergeStreamFrames(cached, live, [staleTurn1Mutated])).toEqual(live);

    // Fresh Turn 2 snapshot with both Turn 1 and Turn 2 entries sharing reusedId confirms Turn 2 cleanly
    const freshTurn2 = makeSnapshot(24, [
      ...turn1Items,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Turn 2 prompt' },
      { kind: entryKind, role: 'assistant', id: reusedId, turn_id: 't2', text: 'Turn 2 streaming chunk' },
    ]);
    expect(missingStreamContent(live, freshTurn2)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([freshTurn2], 24), cached, live)).toEqual([freshTurn2]);
    expect(mergeStreamFrames(cached, live, [freshTurn2]).at(-1)).toEqual(freshTurn2);
  });

  it('tracks turn context from turn/started and binding.current_turn_id when projected deltas omit params.turnId', () => {
    const turn1Items = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Turn 1 prompt' },
      { kind: 'message', role: 'assistant', id: 'claude_msg', turn_id: 't1', text: 'Turn 1 answer', phase: 'final_answer' },
    ];
    const base = makeSnapshot(30, turn1Items);
    const cached = makeCached([base], 30);
    const staleTurn1Mutated = makeSnapshot(34, [
      ...turn1Items,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Turn 2 prompt' },
    ]);
    const freshTurn2 = makeSnapshot(35, [
      ...turn1Items,
      { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Turn 2 prompt' },
      { kind: 'message', role: 'assistant', id: 'claude_msg', turn_id: 't2', text: 'Turn 2 delta text' },
    ]);

    // Case 1: delta omits params.turnId and inherits from preceding turn/started
    const liveViaTurnStarted = mergeStreamFrames(cached, cached.events, [
      makeEvent(31, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(32, 'item/agentMessage/delta', { itemId: 'claude_msg', delta: 'Turn 2 delta text' }),
    ]);
    expect(missingStreamContent(liveViaTurnStarted, staleTurn1Mutated)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleTurn1Mutated], 34), cached, liveViaTurnStarted)).toBeNull();
    expect(missingStreamContent(liveViaTurnStarted, freshTurn2)).toBe(false);

    // Case 2: delta omits params.turnId and inherits from event binding.current_turn_id
    const liveViaBinding = mergeStreamFrames(cached, cached.events, [
      makeEvent(32, 'item/agentMessage/delta', { itemId: 'claude_msg', delta: 'Turn 2 delta text' }, { current_turn_id: 't2' }),
    ]);
    expect(missingStreamContent(liveViaBinding, staleTurn1Mutated)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleTurn1Mutated], 34), cached, liveViaBinding)).toBeNull();
    expect(missingStreamContent(liveViaBinding, freshTurn2)).toBe(false);
  });

  it('isolates confirmedIndexByItemId per turn across multi-turn live tails', () => {
    const t1Completed = makeEvent(41, 'item/completed', {
      turnId: 't1',
      item: { type: 'agentMessage', id: 'claude_msg', text: 'Turn 1 answer', phase: 'final_answer' },
    });
    const t2Started = makeEvent(42, 'turn/started', { turn: { id: 't2' } });
    const t2Delta = makeEvent(43, 'item/agentMessage/delta', { itemId: 'claude_msg', delta: 'Turn 2 streaming' });
    const t2Completed = makeEvent(44, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'claude_msg', text: 'Turn 2 answer', phase: 'final_answer' },
    });
    const liveEvents = [t1Completed, t2Started, t2Delta, t2Completed];
    const turn1Items = [
      { kind: 'message', role: 'assistant', id: 'claude_msg', turn_id: 't1', text: 'Turn 1 answer', phase: 'final_answer' },
    ];
    const turn2Items = [
      ...turn1Items,
      { kind: 'message', role: 'assistant', id: 'claude_msg', turn_id: 't2', text: 'Turn 2 answer', phase: 'final_answer' },
    ];

    // Snapshot with only Turn 1 confirms index 0 only, not Turn 2 frames
    expect(confirmedMessageIndex(liveEvents, turn1Items)).toBe(0);
    expect(missingStreamContent(liveEvents, makeSnapshot(45, turn1Items))).toBe(true);

    // Snapshot with both Turn 1 and Turn 2 confirms through index 3
    expect(confirmedMessageIndex(liveEvents, turn2Items)).toBe(3);
    expect(missingStreamContent(liveEvents, makeSnapshot(46, turn2Items))).toBe(false);
  });

  it('keeps legacy snapshots without turn_id compatible', () => {
    const legacyBase = makeSnapshot(50, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Prompt 1' },
      { kind: 'message', role: 'assistant', id: 'a1', text: 'Answer 1' },
    ]);
    const cached = makeCached([legacyBase], 50);

    // Completed live item confirmed by legacy snapshot lacking turn_id
    const liveCompleted = mergeStreamFrames(cached, cached.events, [
      makeEvent(51, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'a2', text: 'Answer 2', phase: 'final_answer' },
      }),
    ]);
    const legacyConfirmed = makeSnapshot(52, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Prompt 1' },
      { kind: 'message', role: 'assistant', id: 'a1', text: 'Answer 1' },
      { kind: 'message', role: 'assistant', id: 'a2', text: 'Answer 2' },
    ]);
    expect(missingStreamContent(liveCompleted, legacyConfirmed)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([legacyConfirmed], 52), cached, liveCompleted)).toEqual([
      legacyConfirmed,
    ]);

    // Streaming live item confirmed by legacy snapshot lacking turn_id
    const liveStreaming = mergeStreamFrames(cached, cached.events, [
      makeEvent(51, 'item/agentMessage/delta', { turnId: 't2', itemId: 'a2', delta: 'Answer 2' }),
    ]);
    expect(missingStreamContent(liveStreaming, legacyConfirmed)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([legacyConfirmed], 52), cached, liveStreaming)).toEqual([
      legacyConfirmed,
    ]);
  });
});
