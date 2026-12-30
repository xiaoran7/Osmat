/**
 * Behavioral regression tests for completed message kind, role, and text coverage
 * checks in agentHubSnapshotGuard (partial text, role/tool ID collisions, full/extended
 * text, image-only userMessage, legacy roleless entries, turnless partial guard, N=50).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteEventEnvelope, RemoteSessionDetail } from '../src/lib/agenthubRemoteClient';
import { mergeHistoryWithLiveEvents, mergeStreamFrames } from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';
import {
  confirmedMessageIndex,
  missingStreamContent,
} from '../src/state/agentHubSnapshotGuard';

const RUNNER_ID = 'desk-codex';
const HUB_ID = 'hub-codex-completeness';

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
): RemoteEventEnvelope {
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

function makeCached(events: RemoteEventEnvelope[], cursor: number, direct = false): CachedRemoteSessionEntry {
  return {
    events,
    cursor,
    commands: [],
    fetchedAt: 1,
    direct,
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

function makeHistoryResult(
  events: RemoteEventEnvelope[],
  cursor: number,
  options: { direct?: boolean; detail?: RemoteSessionDetail | null } = {},
) {
  return {
    detail: options.detail ?? null,
    events,
    truncatedReset: false,
    direct: options.direct ?? false,
    commands: [],
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

describe('Snapshot guard completed message completeness', () => {
  it('rejects partial snapshot text matching itemId so completed reply is not truncated', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Initial question' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Initial answer', phase: 'final_answer' },
    ];
    const baseSnapshot = makeSnapshot(10, baseItems);
    const fullReply = 'Step 1: analyze root cause.\nStep 2: verify role and text coverage.\nStep 3: run tests.';
    const partialReply = 'Step 1: analyze root cause.';
    const liveTail = [
      makeEvent(11, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(12, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'a2', text: fullReply, phase: 'final_answer' },
      }),
      makeEvent(13, 'turn/completed', { turn: { id: 't2' } }),
    ];
    const live = [baseSnapshot, ...liveTail];
    const partialItems = [
      ...baseItems,
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: partialReply, phase: 'final_answer' },
    ];
    const partialSnapshot = makeSnapshot(14, partialItems);

    expect(confirmedMessageIndex(liveTail, partialItems, baseItems)).toBe(-1);
    expect(missingStreamContent(live, partialSnapshot)).toBe(true);
    expect(mergeStreamFrames(makeCached(live, 13), live, [partialSnapshot])).toEqual(live);
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([partialSnapshot], 14, { direct: false }),
        makeCached(live, 13, false),
        live,
      ),
    ).toBeNull();
  });

  it('rejects opposite-role itemId collision between completed message and snapshot entry', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Start' },
    ];
    const liveTail = [
      makeEvent(2, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(3, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'shared-id', text: 'Done', phase: 'final_answer' },
      }),
    ];
    const live = [makeSnapshot(1, baseItems), ...liveTail];
    const collidingItems = [
      ...baseItems,
      { kind: 'message', role: 'user', id: 'shared-id', turn_id: 't2', text: 'Done' },
    ];

    expect(confirmedMessageIndex(liveTail, collidingItems, baseItems)).toBe(-1);
    expect(missingStreamContent(live, makeSnapshot(4, collidingItems))).toBe(true);
  });

  it('rejects tool-ID collision when snapshot entry has kind tool', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run check' },
    ];
    const liveTail = [
      makeEvent(2, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(3, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'item-42', text: 'All checks passed', phase: 'final_answer' },
      }),
    ];
    const live = [makeSnapshot(1, baseItems), ...liveTail];
    const toolCollidingItems = [
      ...baseItems,
      { kind: 'tool', id: 'item-42', turn_id: 't2', text: 'All checks passed', status: 'completed' },
    ];

    expect(confirmedMessageIndex(liveTail, toolCollidingItems, baseItems)).toBe(-1);
    expect(missingStreamContent(live, makeSnapshot(4, toolCollidingItems))).toBe(true);
  });

  it('accepts full and extended/wrapped snapshot text matching itemId and role', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Hello' },
    ];
    const completedText = 'Exact completed answer body.';
    const liveTail = [
      makeEvent(2, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(3, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'a2', text: `  ${completedText}  `, phase: 'final_answer' },
      }),
    ];
    const live = [makeSnapshot(1, baseItems), ...liveTail];

    const exactItems = [
      ...baseItems,
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: completedText, phase: 'final_answer' },
    ];
    expect(confirmedMessageIndex(liveTail, exactItems, baseItems)).toBe(1);
    expect(missingStreamContent(live, makeSnapshot(4, exactItems))).toBe(false);

    const wrappedItems = [
      ...baseItems,
      {
        kind: 'message',
        role: 'assistant',
        id: 'a2',
        turn_id: 't2',
        text: `[summary]\n${completedText}\n[done]`,
        phase: 'final_answer',
      },
    ];
    expect(confirmedMessageIndex(liveTail, wrappedItems, baseItems)).toBe(1);
    expect(missingStreamContent(live, makeSnapshot(5, wrappedItems))).toBe(false);
  });

  it('confirms image-only userMessage when itemId and role match, while rejecting wrong role or tool kind', () => {
    const imageOnlyEvent = makeEvent(2, 'item/completed', {
      turnId: 't2',
      item: {
        type: 'userMessage',
        id: 'img-u2',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }],
      },
    });
    const live = [makeSnapshot(1, [{ kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Hi' }]), imageOnlyEvent];

    const matchingItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Hi' },
      { kind: 'message', role: 'user', id: 'img-u2', turn_id: 't2', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ];
    expect(confirmedMessageIndex([imageOnlyEvent], matchingItems)).toBe(0);
    expect(missingStreamContent(live, makeSnapshot(3, matchingItems))).toBe(false);

    const wrongRoleItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Hi' },
      { kind: 'message', role: 'assistant', id: 'img-u2', turn_id: 't2', text: '' },
    ];
    expect(confirmedMessageIndex([imageOnlyEvent], wrongRoleItems)).toBe(-1);

    const toolKindItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Hi' },
      { kind: 'tool', id: 'img-u2', turn_id: 't2', status: 'completed' },
    ];
    expect(confirmedMessageIndex([imageOnlyEvent], toolKindItems)).toBe(-1);
  });

  it('accepts legacy roleless snapshot entries when kind is not tool and text coverage passes', () => {
    const liveTail = [
      makeEvent(2, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'legacy-a2', text: 'Legacy reply complete.' },
      }),
    ];
    const live = [makeSnapshot(1, [{ id: 'legacy-u1', turn_id: 't1', text: 'Prompt' }]), ...liveTail];

    const fullLegacyItems = [
      { id: 'legacy-u1', turn_id: 't1', text: 'Prompt' },
      { id: 'legacy-a2', turn_id: 't2', text: 'Legacy reply complete.' },
    ];
    expect(confirmedMessageIndex(liveTail, fullLegacyItems)).toBe(0);
    expect(missingStreamContent(live, makeSnapshot(3, fullLegacyItems))).toBe(false);

    const partialLegacyItems = [
      { id: 'legacy-u1', turn_id: 't1', text: 'Prompt' },
      { id: 'legacy-a2', turn_id: 't2', text: 'Legacy reply' },
    ];
    expect(confirmedMessageIndex(liveTail, partialLegacyItems)).toBe(-1);
    expect(missingStreamContent(live, makeSnapshot(4, partialLegacyItems))).toBe(true);
  });

  it('rejects turnless partial snapshot entry whose id matches an unconfirmed completed message', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', text: 'Question without turn_id' },
    ];
    const liveTail = [
      makeEvent(2, 'item/completed', {
        item: { type: 'agentMessage', id: 'a1', text: 'Complete turnless reply with details.' },
      }),
    ];
    const live = [makeSnapshot(1, baseItems), ...liveTail];

    const partialTurnlessSnapshot = makeSnapshot(3, [
      ...baseItems,
      { kind: 'message', role: 'assistant', id: 'a1', text: 'Complete turnless' },
    ]);
    expect(missingStreamContent(live, partialTurnlessSnapshot)).toBe(true);
    expect(mergeStreamFrames(makeCached(live, 2), live, [partialTurnlessSnapshot])).toEqual(live);

    const completeTurnlessSnapshot = makeSnapshot(4, [
      ...baseItems,
      { kind: 'message', role: 'assistant', id: 'a1', text: 'Complete turnless reply with details.' },
    ]);
    expect(missingStreamContent(live, completeTurnlessSnapshot)).toBe(false);
  });

  it('prevents partial snapshot truncation across N=50 regression trials (0/50 truncations)', () => {
    const trials = 50;
    let truncatedCompletedReplies = 0;

    for (let i = 0; i < trials; i++) {
      const turnId = `turn-${i + 1}`;
      const msgId = `msg-${i + 1}`;
      const fullText = `Trial ${i + 1}: complete final answer with verification details and conclusion.`;
      const partialText = `Trial ${i + 1}: complete`;
      const baseItems = [
        { kind: 'message', role: 'user', id: `user-${i}`, turn_id: `prev-${i}`, text: `Prompt ${i}` },
      ];
      const baseSnapshot = makeSnapshot(i * 10 + 1, baseItems);
      const live = [
        baseSnapshot,
        makeEvent(i * 10 + 2, 'turn/started', { turn: { id: turnId } }),
        makeEvent(i * 10 + 3, 'item/completed', {
          turnId,
          item: { type: 'agentMessage', id: msgId, text: fullText, phase: 'final_answer' },
        }),
        makeEvent(i * 10 + 4, 'turn/completed', { turn: { id: turnId } }),
      ];
      const partialSnapshot = makeSnapshot(i * 10 + 5, [
        ...baseItems,
        { kind: 'message', role: 'assistant', id: msgId, turn_id: turnId, text: partialText, phase: 'final_answer' },
      ]);

      const merged = mergeStreamFrames(makeCached(live, i * 10 + 4), live, [partialSnapshot]);
      if (merged.includes(partialSnapshot)) {
        truncatedCompletedReplies++;
      }
    }

    expect(truncatedCompletedReplies).toBe(0);
  });
});
