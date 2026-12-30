/**
 * Regression and linear-scaling tests for the ephemeral per-call snapshot index
 * (agentHubSnapshotIndex.ts) and memoized tool signature matching in
 * agentHubSnapshotGuard.ts / agentHubEventCompare.ts.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';
import {
  getToolArgsSignature,
  getToolNameTokens,
  toolIdentityMatches,
} from '../src/state/agentHubEventCompare';
import {
  confirmedMessageIndex,
  missingStreamContent,
  shouldRejectRegressiveBackgroundSnapshot,
  type HistoryItem,
} from '../src/state/agentHubSnapshotGuard';

const RUNNER_ID = 'desk-index-perf';
const HUB_ID = 'hub-index-perf';

function makeSnapshot(cursor: number, items: HistoryItem[]): RemoteEventEnvelope {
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

describe('agentHubSnapshotGuard ephemeral index parity and linear scaling', () => {
  it('claims duplicate same-turn ID-less tools 1-to-1 in exact order (including null-arg name-matched tools)', () => {
    const baseItems: HistoryItem[] = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
      { kind: 'tool', turn_id: 't1', label: 'Bash', command: 'npm test', status: 'completed', output: 'ok-1' },
      { kind: 'tool', turn_id: 't1', label: 'Refresh', status: 'completed', output: 'r-1' },
    ];
    const base = makeSnapshot(10, baseItems);

    // Live tail has two additional identical ID-less commands and one additional null-arg tool
    const liveCmd1 = makeEvent(11, 'item/completed', {
      turnId: 't1',
      item: { type: 'commandExecution', label: 'Bash', command: 'npm test', status: 'completed' },
    });
    const liveCmd2 = makeEvent(12, 'item/completed', {
      turnId: 't1',
      item: { type: 'commandExecution', label: 'Bash', command: 'npm test', status: 'completed' },
    });
    const liveRefresh = makeEvent(13, 'item/completed', {
      turnId: 't1',
      item: { type: 'toolCall', label: 'Refresh', status: 'completed' },
    });
    const liveEvents = [base, liveCmd1, liveCmd2, liveRefresh];

    // Snapshot with only 2 total Bash commands (1 from before + 1 live) cannot confirm the second liveCmd2
    const partialSnap = makeSnapshot(14, [
      ...baseItems,
      { kind: 'tool', turn_id: 't1', label: 'Bash', command: 'npm test', status: 'completed', output: 'ok-2' },
      { kind: 'tool', turn_id: 't1', label: 'Refresh', status: 'completed', output: 'r-2' },
    ]);
    expect(confirmedMessageIndex([liveCmd1, liveCmd2, liveRefresh], partialSnap.payload.event.raw.params.items as HistoryItem[], baseItems)).toBe(0);
    expect(missingStreamContent(liveEvents, partialSnap)).toBe(true);

    // Snapshot with all 3 Bash commands and 2 Refresh calls confirms all live events 1-to-1
    const fullSnap = makeSnapshot(15, [
      ...baseItems,
      { kind: 'tool', turn_id: 't1', label: 'Bash', command: 'npm test', status: 'completed', output: 'ok-2' },
      { kind: 'tool', turn_id: 't1', label: 'Bash', command: 'npm test', status: 'completed', output: 'ok-3' },
      { kind: 'tool', turn_id: 't1', label: 'Refresh', status: 'completed', output: 'r-2' },
    ]);
    expect(confirmedMessageIndex([liveCmd1, liveCmd2, liveRefresh], fullSnap.payload.event.raw.params.items as HistoryItem[], baseItems)).toBe(2);
    expect(missingStreamContent(liveEvents, fullSnap)).toBe(false);
  });

  it('never falls back to signature matching when both tool IDs are non-empty and differ', () => {
    const baseItems: HistoryItem[] = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run' },
    ];
    const base = makeSnapshot(10, baseItems);
    const liveTool = makeEvent(11, 'item/completed', {
      turnId: 't1',
      item: { type: 'commandExecution', id: 'tool-live-2', label: 'Bash', command: 'git status', status: 'completed' },
    });

    // Snapshot has the same command and turn_id, but a different non-empty tool ID
    const differentIdSnap = makeSnapshot(12, [
      ...baseItems,
      { kind: 'tool', id: 'tool-other-1', turn_id: 't1', label: 'Bash', command: 'git status', status: 'completed', output: 'clean' },
    ]);
    expect(confirmedMessageIndex([liveTool], differentIdSnap.payload.event.raw.params.items as HistoryItem[], baseItems)).toBe(-1);
    expect(missingStreamContent([base, liveTool], differentIdSnap)).toBe(true);

    // Snapshot entry with empty/missing ID IS allowed to match a live tool with an ID
    const idlessEntrySnap = makeSnapshot(13, [
      ...baseItems,
      { kind: 'tool', turn_id: 't1', label: 'Bash', command: 'git status', status: 'completed', output: 'clean' },
    ]);
    expect(confirmedMessageIndex([liveTool], idlessEntrySnap.payload.event.raw.params.items as HistoryItem[], baseItems)).toBe(0);
    expect(missingStreamContent([base, liveTool], idlessEntrySnap)).toBe(false);
  });

  it('preserves turn-scoped reused itemId isolation across many turns and turnless legacy items', () => {
    const items: HistoryItem[] = [];
    for (let t = 1; t <= 50; t++) {
      items.push(
        { kind: 'message', role: 'user', id: `u-${t}`, turn_id: `t-${t}`, text: `Prompt ${t}` },
        { kind: 'message', role: 'assistant', id: 'claude_msg', turn_id: `t-${t}`, text: `Answer ${t}`, phase: 'final_answer' },
      );
    }
    const base = makeSnapshot(100, items);
    const live = [
      base,
      makeEvent(101, 'turn/started', { turn: { id: 't-51' } }),
      makeEvent(102, 'item/agentMessage/delta', { turnId: 't-51', itemId: 'claude_msg', delta: 'Turn 51 reply' }),
    ];

    // Stale snapshot with only t-1..t-50 (plus a user prompt to bypass identical-array short-circuit)
    const staleSnap = makeSnapshot(103, [
      ...items,
      { kind: 'message', role: 'user', id: 'u-51', turn_id: 't-51', text: 'Prompt 51' },
    ]);
    expect(missingStreamContent(live, staleSnap)).toBe(true);

    // Fresh snapshot with t-51 assistant reusing claude_msg confirms cleanly
    const freshSnap = makeSnapshot(104, [
      ...items,
      { kind: 'message', role: 'user', id: 'u-51', turn_id: 't-51', text: 'Prompt 51' },
      { kind: 'message', role: 'assistant', id: 'claude_msg', turn_id: 't-51', text: 'Turn 51 reply' },
    ]);
    expect(missingStreamContent(live, freshSnap)).toBe(false);
  });

  it('exports pure getToolArgsSignature and getToolNameTokens consistent with toolIdentityMatches', () => {
    const a = { label: 'Read', arguments: '{"b":2,"a":1}' };
    const b = { title: 'Read', arguments: { a: 1, b: 2 } };
    expect(getToolArgsSignature(a, false)).toBe('{"a":1,"b":2}');
    expect(getToolArgsSignature(b, true)).toBe('{"a":1,"b":2}');
    expect(getToolNameTokens(a).has('Read')).toBe(true);
    expect(getToolNameTokens(b).has('Read')).toBe(true);
    expect(toolIdentityMatches(a, b)).toBe(true);
  });

  it('reconciles 2,000-item ID-matched and ID-less fallback snapshots in linear time', () => {
    const M = 2_000;
    const E = 400;

    // Scenario 1: 2,000 ID-matched items with 400 completed live events
    const idBefore: HistoryItem[] = [];
    for (let i = 0; i < M - E; i++) {
      idBefore.push(
        i % 2 === 0
          ? { kind: 'tool', id: `tool-${i}`, turn_id: `t-${Math.floor(i / 4)}`, label: 'Bash', command: `echo ${i}`, status: 'completed', output: 'ok' }
          : { kind: 'message', role: 'assistant', id: `msg-${i}`, turn_id: `t-${Math.floor(i / 4)}`, text: `Reply ${i}` },
      );
    }
    const idAfter: HistoryItem[] = [...idBefore];
    const idEvents: RemoteEventEnvelope[] = [makeSnapshot(1, idBefore)];
    for (let i = M - E; i < M; i++) {
      const turnId = `t-${Math.floor(i / 4)}`;
      if (i % 2 === 0) {
        idAfter.push({ kind: 'tool', id: `tool-${i}`, turn_id: turnId, label: 'Bash', command: `echo ${i}`, status: 'completed', output: 'ok' });
        idEvents.push(makeEvent(i + 2, 'item/completed', {
          turnId,
          item: { type: 'commandExecution', id: `tool-${i}`, label: 'Bash', command: `echo ${i}`, status: 'completed' },
        }));
      } else {
        idAfter.push({ kind: 'message', role: 'assistant', id: `msg-${i}`, turn_id: turnId, text: `Reply ${i}` });
        idEvents.push(makeEvent(i + 2, 'item/completed', {
          turnId,
          item: { type: 'agentMessage', id: `msg-${i}`, text: `Reply ${i}` },
        }));
      }
    }
    const idSnap = makeSnapshot(M + 10, idAfter);
    const t0 = performance.now();
    expect(missingStreamContent(idEvents, idSnap)).toBe(false);
    const idElapsedMs = performance.now() - t0;
    expect(idElapsedMs).toBeLessThan(250);

    // Scenario 2: 2,000 ID-less tool items with JSON arguments requiring canonical signature fallback
    const idlessBefore: HistoryItem[] = [];
    for (let i = 0; i < M - E; i++) {
      idlessBefore.push({
        kind: 'tool',
        turn_id: `t-${Math.floor(i / 4)}`,
        label: 'mcp · search',
        arguments: JSON.stringify({ z: i, a: `query-${i}`, nested: { k2: true, k1: i % 7 } }),
        status: 'completed',
        output: 'done',
      });
    }
    const idlessAfter: HistoryItem[] = [...idlessBefore];
    const idlessEvents: RemoteEventEnvelope[] = [makeSnapshot(1, idlessBefore)];
    for (let i = M - E; i < M; i++) {
      const turnId = `t-${Math.floor(i / 4)}`;
      idlessAfter.push({
        kind: 'tool',
        turn_id: turnId,
        label: 'mcp · search',
        arguments: JSON.stringify({ a: `query-${i}`, nested: { k1: i % 7, k2: true }, z: i }),
        status: 'completed',
        output: 'done',
      });
      idlessEvents.push(makeEvent(i + 2, 'item/completed', {
        turnId,
        item: {
          type: 'mcpToolCall',
          server: 'mcp',
          tool: 'search',
          arguments: { z: i, nested: { k2: true, k1: i % 7 }, a: `query-${i}` },
          status: 'completed',
        },
      }));
    }
    const idlessSnap = makeSnapshot(M + 10, idlessAfter);
    const t1 = performance.now();
    expect(missingStreamContent(idlessEvents, idlessSnap)).toBe(false);
    const idlessElapsedMs = performance.now() - t1;
    expect(idlessElapsedMs).toBeLessThan(500);

    // Scenario 3: shouldRejectRegressiveBackgroundSnapshot with trailing turns/messages on shorter prefix
    const prevReg = [makeSnapshot(10, idAfter)];
    const shorterPrefix = idAfter.slice(0, M - 20);
    const nextReg = [
      makeSnapshot(11, shorterPrefix),
      makeEvent(12, 'item/completed', {
        turnId: `t-${Math.floor((M - 10) / 4)}`,
        item: { type: 'agentMessage', id: `msg-${M - 1}`, text: `Reply ${M - 1}` },
      }),
    ];
    expect(shouldRejectRegressiveBackgroundSnapshot(prevReg, nextReg)).toBe(true);
  });
});
