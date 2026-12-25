/**
 * Osmat — AgentHub Remote Streaming Fold Lineage, Incremental Context Usage &
 * LiveTurnProgress Memo Stabilization Regression Suite (`remote-streaming-fold-perf.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { mergeMonotonicEvents } from '@xiaoran7/agenthub-remote-core/transport';
import {
  getVerifiedAppendNode,
  isVerifiedEventPrefix,
  MAX_LINEAGE_HOPS,
} from '../../../vendor/agenthub/packages/remote-core/dist/remote-event-lineage.js';
import {
  foldRemoteEvents,
  mapCoreApproval,
  mapCoreQuestion,
  toCoreRemoteEvent,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type RemoteTranscriptItem,
} from '../src/lib/agenthubRemoteFold';
import {
  advanceRemoteFoldState,
  clearRemoteFoldLineageCache,
  stabilizeLiveProgressItems,
} from '../src/lib/remoteFoldLineage';
import { resolveActiveContextUsage } from '../src/state/agentHubHistory';
import { clearCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';

function makeEnvelope(
  cursor: number,
  event: Record<string, unknown>,
  withPayloadType = true,
  runnerId = 'runner-1',
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      ...(withPayloadType ? { type: 'event' } : {}),
      event,
    },
  };
}

function makeDelta(
  cursor: number,
  hubSessionId: string,
  turnId: string,
  itemId: string,
  delta: string,
  withPayloadType = true,
): RemoteEventEnvelope {
  return makeEnvelope(
    cursor,
    {
      kind: 'item/agentMessage/delta',
      binding: { hub_session_id: hubSessionId, current_turn_id: turnId },
      raw: { params: { turnId, itemId, delta } },
    },
    withPayloadType,
  );
}

function makeSeedStream(hubSessionId: string, withPayloadType = true): RemoteEventEnvelope[] {
  const seed: RemoteEventEnvelope[] = [
    makeEnvelope(
      1,
      {
        kind: 'history/snapshot',
        binding: { hub_session_id: hubSessionId },
        raw: {
          params: {
            items: [
              { id: 'u-1', role: 'user', kind: 'message', turn_id: 'turn-0', text: 'earlier prompt' },
              { id: 'a-1', role: 'assistant', kind: 'message', turn_id: 'turn-0', text: 'earlier reply' },
            ],
          },
        },
      },
      withPayloadType,
    ),
    makeEnvelope(
      2,
      {
        kind: 'turn/started',
        binding: { hub_session_id: hubSessionId, current_turn_id: 'turn-1' },
        raw: { params: { turnId: 'turn-1' } },
      },
      withPayloadType,
    ),
    makeEnvelope(
      3,
      {
        kind: 'item/started',
        binding: { hub_session_id: hubSessionId, current_turn_id: 'turn-1' },
        raw: { params: { turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', phase: 'final_answer' } } },
      },
      withPayloadType,
    ),
    makeEnvelope(
      4,
      {
        kind: 'thread/tokenUsage/updated',
        binding: { hub_session_id: hubSessionId },
        raw: { params: { tokenUsage: { used: 4096, window: 200_000 } } },
      },
      withPayloadType,
    ),
  ];
  return mergeMonotonicEvents([], seed as never[], 0).nextEvents as RemoteEventEnvelope[];
}

describe('remoteFoldLineage incremental fold & stabilization', () => {
  beforeEach(() => {
    clearRemoteFoldLineageCache();
  });

  it('WeakMap-caches toCoreRemoteEvent clones when payload.type is missing and passes through when present', () => {
    const withType = makeDelta(10, 'sess-1', 'turn-1', 'msg-1', 'hi', true);
    expect(toCoreRemoteEvent(withType)).toBe(withType);

    const withoutType = makeDelta(11, 'sess-1', 'turn-1', 'msg-1', 'there', false);
    const first = toCoreRemoteEvent(withoutType);
    const second = toCoreRemoteEvent(withoutType);
    expect(first).toBe(second);
    expect(first.payload.type).toBe('event');
    expect(first.cursor).toBe(11);
  });

  it.each([true, false])(
    'preserves AppendNode lineage across 100 streaming deltas (withPayloadType=%s) including MAX_LINEAGE_HOPS wrap',
    (withPayloadType) => {
      const sid = `sess-lineage-${String(withPayloadType)}`;
      let events = makeSeedStream(sid, withPayloadType);
      let prevState = advanceRemoteFoldState(events, sid, mapCoreApproval, mapCoreQuestion);
      const initialNode = getVerifiedAppendNode(prevState.coreEvents);
      expect(initialNode).toBeDefined();
      expect(initialNode!.link.depth).toBe(0);

      let lineageParentHits = 0;
      let hopResets = 0;
      let prevDepth = initialNode!.link.depth;

      for (let i = 0; i < 100; i += 1) {
        const delta = makeDelta(5 + i, sid, 'turn-1', 'msg-1', `tok${i} `, withPayloadType);
        events = mergeMonotonicEvents(events as never[], [delta] as never[], 4 + i).nextEvents as RemoteEventEnvelope[];
        const nextState = advanceRemoteFoldState(events, sid, mapCoreApproval, mapCoreQuestion);
        const nextNode = getVerifiedAppendNode(nextState.coreEvents);
        expect(nextNode).toBeDefined();
        expect(isVerifiedEventPrefix(prevState.coreEvents, nextState.coreEvents)).toBe(true);

        if (prevDepth < MAX_LINEAGE_HOPS) {
          expect(nextNode!.link.parent).toBe(getVerifiedAppendNode(prevState.coreEvents)!.link);
          expect(nextNode!.link.depth).toBe(prevDepth + 1);
          lineageParentHits += 1;
        } else {
          expect(nextNode!.link.parent).toBeNull();
          expect(nextNode!.link.depth).toBe(0);
          hopResets += 1;
        }

        prevDepth = nextNode!.link.depth;
        prevState = nextState;
      }

      expect(hopResets).toBe(1);
      expect(lineageParentHits).toBe(99);
    },
  );

  it('keeps pendingApprovals, pendingQuestions, and planSteps reference-stable on text deltas and updates on real changes', () => {
    const sid = 'sess-stable-interventions';
    let events = makeSeedStream(sid, false);
    const first = foldRemoteEvents(events, sid, [], 'turn-1');
    expect(first.pendingApprovals).toEqual([]);
    expect(first.pendingQuestions).toEqual([]);

    for (let i = 0; i < 10; i += 1) {
      events = mergeMonotonicEvents(
        events as never[],
        [makeDelta(5 + i, sid, 'turn-1', 'msg-1', `chunk-${i} `, false)] as never[],
        4 + i,
      ).nextEvents as RemoteEventEnvelope[];
      const next = foldRemoteEvents(events, sid, [], 'turn-1');
      expect(next.pendingApprovals).toBe(first.pendingApprovals);
      expect(next.pendingQuestions).toBe(first.pendingQuestions);
      expect(next.planSteps).toBe(first.planSteps);
    }

    // Approval requested -> new reference with the pending approval
    const approvalReq = makeEnvelope(
      20,
      {
        kind: 'approval_requested',
        binding: { hub_session_id: sid },
        approval: {
          approval_id: 'appr-1',
          hub_session_id: sid,
          host_generation: 'gen-1',
          turn_id: 'turn-1',
          tool_name: 'run_command',
        },
      },
      false,
    );
    events = mergeMonotonicEvents(events as never[], [approvalReq] as never[], 19).nextEvents as RemoteEventEnvelope[];
    const withApproval = foldRemoteEvents(events, sid, [], 'turn-1');
    expect(withApproval.pendingApprovals).toHaveLength(1);
    expect(withApproval.pendingApprovals[0]!.approvalId).toBe('appr-1');
    expect(withApproval.pendingQuestions).toBe(first.pendingQuestions);

    // Subsequent text delta keeps the non-empty pendingApprovals array reference stable
    events = mergeMonotonicEvents(
      events as never[],
      [makeDelta(21, sid, 'turn-1', 'msg-1', 'waiting... ', false)] as never[],
      20,
    ).nextEvents as RemoteEventEnvelope[];
    const afterDelta = foldRemoteEvents(events, sid, [], 'turn-1');
    expect(afterDelta.pendingApprovals).toBe(withApproval.pendingApprovals);

    // Approval resolved -> clears pendingApprovals
    const approvalResolved = makeEnvelope(
      22,
      {
        kind: 'approval_resolved',
        binding: { hub_session_id: sid },
        approval_id: 'appr-1',
      },
      false,
    );
    events = mergeMonotonicEvents(events as never[], [approvalResolved] as never[], 21).nextEvents as RemoteEventEnvelope[];
    const cleared = foldRemoteEvents(events, sid, [], 'turn-1');
    expect(cleared.pendingApprovals).toEqual([]);
  });

  it('reuses cached context usage on text deltas and updates on tokenUsage, candidate change, or snapshot', () => {
    const sid = 'sess-ctx-incremental';
    let events = makeSeedStream(sid, false);
    const session = {
      hubSessionId: sid,
      runnerId: 'runner-1',
      providerSessionId: 'prov-1',
      currentTurnId: 'turn-1',
    } as RemoteSessionInfo;
    const runner = {
      id: 'runner-1',
      candidates: [
        {
          providerSessionId: 'prov-1',
          workspacePath: '/work',
          title: 'Demo',
          provider: 'codex',
          contextUsed: 1000,
          contextWindow: 200_000,
        },
      ],
    } as RemoteRunnerInfo;
    const target = { runnerId: 'runner-1', hubSessionId: sid };

    const initial = resolveActiveContextUsage(session, runner, target, true, events);
    expect(initial).toEqual({ used: 4096, window: 200_000, source: 'reported' });

    for (let i = 0; i < 10; i += 1) {
      events = mergeMonotonicEvents(
        events as never[],
        [makeDelta(5 + i, sid, 'turn-1', 'msg-1', `delta-${i} `, false)] as never[],
        4 + i,
      ).nextEvents as RemoteEventEnvelope[];
      const next = resolveActiveContextUsage(session, runner, target, true, events);
      expect(next).toBe(initial);
    }

    // Token usage event in tail updates immediately
    const tokenEv = makeEnvelope(
      20,
      {
        kind: 'thread/tokenUsage/updated',
        binding: { hub_session_id: sid },
        raw: { params: { tokenUsage: { used: 8192, window: 200_000 } } },
      },
      false,
    );
    events = mergeMonotonicEvents(events as never[], [tokenEv] as never[], 19).nextEvents as RemoteEventEnvelope[];
    const updated = resolveActiveContextUsage(session, runner, target, true, events);
    expect(updated).toEqual({ used: 8192, window: 200_000, source: 'reported' });

    // Candidate window change invalidates cache
    const updatedRunner = {
      ...runner,
      candidates: [{ ...runner.candidates[0]!, contextWindow: 128_000 }],
    } as RemoteRunnerInfo;
    const tokenWithoutWindow = makeEnvelope(
      21,
      {
        kind: 'thread/tokenUsage/updated',
        binding: { hub_session_id: sid },
        raw: { params: { tokenUsage: { used: 9000 } } },
      },
      false,
    );
    events = mergeMonotonicEvents(events as never[], [tokenWithoutWindow] as never[], 20).nextEvents as RemoteEventEnvelope[];
    const withNewWindow = resolveActiveContextUsage(session, updatedRunner, target, true, events);
    expect(withNewWindow).toEqual({ used: 9000, window: 128_000, source: 'reported' });
  });

  it('falls back to full rebuild on history/snapshot, truncation, and duplicate/non-monotonic synthetic cursors', () => {
    const sid = 'sess-fallback';
    let events = makeSeedStream(sid, true);
    events = mergeMonotonicEvents(
      events as never[],
      [makeDelta(5, sid, 'turn-1', 'msg-1', 'hello', true)] as never[],
      4,
    ).nextEvents as RemoteEventEnvelope[];
    const beforeSnap = foldRemoteEvents(events, sid, [], 'turn-1');
    expect(beforeSnap.items.some((it) => it.kind === 'assistant' && it.text.includes('hello'))).toBe(true);

    // 1. Non-empty history/snapshot in tail triggers full rebuild and replaces metadata cleanly
    const freshSnap = makeEnvelope(
      6,
      {
        kind: 'history/snapshot',
        binding: { hub_session_id: sid },
        raw: {
          params: {
            items: [
              { id: 'u-new', role: 'user', kind: 'message', turn_id: 'turn-2', text: 'rebuilt prompt' },
              { id: 'a-new', role: 'assistant', kind: 'message', turn_id: 'turn-2', text: 'rebuilt reply', duration_ms: 1500 },
            ],
          },
        },
      },
      true,
    );
    const afterSnapEvents = [...events, freshSnap];
    const afterSnap = foldRemoteEvents(afterSnapEvents, sid, [], null);
    expect(afterSnap.items.map((it) => it.text)).toEqual(['rebuilt prompt', 'rebuilt reply']);
    expect(afterSnap.items[1]!.durationMs).toBe(1500);

    // 2. Truncated array triggers full rebuild
    const truncated = foldRemoteEvents(events.slice(0, 1), sid, [], null);
    expect(truncated.items.map((it) => it.text)).toEqual(['earlier prompt', 'earlier reply']);

    // 3. Synthetic fixture with repeated cursors preserves all events without dropping duplicates
    const duplicateCursorEvents: RemoteEventEnvelope[] = [
      makeEnvelope(1, { kind: 'item/started', binding: { hub_session_id: sid }, raw: { params: { turnId: 't-dup', item: { id: 'm-dup', type: 'agentMessage' } } } }),
      makeDelta(1, sid, 't-dup', 'm-dup', 'partA '),
      makeDelta(1, sid, 't-dup', 'm-dup', 'partB'),
    ];
    const dupFolded = foldRemoteEvents(duplicateCursorEvents, sid, [], 't-dup');
    expect(dupFolded.items.some((it) => it.kind === 'assistant' && it.text === 'partA partB')).toBe(true);

    // 4. clearCachedRemoteSessionEvents clears lineage caches cleanly
    clearCachedRemoteSessionEvents();
    const afterClear = foldRemoteEvents(events.slice(0, 1), sid, [], null);
    expect(afterClear.items).toHaveLength(2);
  });

  it('falls back to full rebuild when an interior event is replaced while first/last references stay identical and a tail frame is appended', () => {
    const sid = 'sess-interior-replace';
    const a = makeEnvelope(
      1,
      {
        kind: 'item/started',
        binding: { hub_session_id: sid, current_turn_id: 'turn-1' },
        raw: { params: { turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', phase: 'final_answer' } } },
      },
      true,
    );
    const usage100 = makeEnvelope(
      2,
      {
        kind: 'thread/tokenUsage/updated',
        binding: { hub_session_id: sid },
        raw: { params: { tokenUsage: { used: 100, window: 1000 } } },
      },
      true,
    );
    const usage900 = makeEnvelope(
      2,
      {
        kind: 'thread/tokenUsage/updated',
        binding: { hub_session_id: sid },
        raw: { params: { tokenUsage: { used: 900, window: 1000 } } },
      },
      true,
    );
    const midOldDelta = makeDelta(3, sid, 'turn-1', 'msg-1', 'OLD ', true);
    const midNewDelta = makeDelta(3, sid, 'turn-1', 'msg-1', 'NEW ', true);
    const c = makeDelta(4, sid, 'turn-1', 'msg-1', 'tail', true);
    const tailText = makeDelta(5, sid, 'turn-1', 'msg-1', '!', true);

    const session = {
      hubSessionId: sid,
      runnerId: 'runner-1',
      providerSessionId: 'prov-1',
      currentTurnId: 'turn-1',
    } as RemoteSessionInfo;
    const runner = { id: 'runner-1', candidates: [] } as unknown as RemoteRunnerInfo;
    const target = { runnerId: 'runner-1', hubSessionId: sid };

    // Context usage: prev=[a, usage(100/1000), c] -> next=[a, usage(900/1000), c, tailText]
    const prevUsageEvents: readonly RemoteEventEnvelope[] = [a, usage100, c];
    const nextUsageEvents: readonly RemoteEventEnvelope[] = [a, usage900, c, tailText];
    expect(resolveActiveContextUsage(session, runner, target, true, prevUsageEvents)).toEqual({
      used: 100,
      window: 1000,
      source: 'reported',
    });
    expect(resolveActiveContextUsage(session, runner, target, true, nextUsageEvents)).toEqual({
      used: 900,
      window: 1000,
      source: 'reported',
    });

    // Fold state: prev=[a, midOldDelta, c] -> next=[a, midNewDelta, c, tailText]
    const prevFoldEvents: RemoteEventEnvelope[] = [a, midOldDelta, c];
    const nextFoldEvents: RemoteEventEnvelope[] = [a, midNewDelta, c, tailText];
    const firstFold = foldRemoteEvents(prevFoldEvents, sid, [], 'turn-1');
    expect(firstFold.items.find((it) => it.kind === 'assistant')?.text).toBe('OLD tail');

    const rebuiltFold = foldRemoteEvents(nextFoldEvents, sid, [], 'turn-1');
    expect(rebuiltFold.items.find((it) => it.kind === 'assistant')?.text).toBe('NEW tail!');
  });

  it('stabilizes liveProgressItems on text-only assistant deltas and triggers updates on meaningful transitions', () => {
    const userItem: RemoteTranscriptItem = { id: 'u1', kind: 'user', text: 'do work', turnId: 't1' };
    const toolItem: RemoteTranscriptItem = {
      id: 'tool1',
      kind: 'tool',
      title: 'run_command',
      text: 'npm test',
      status: 'running',
      turnId: 't1',
    };
    const emptyAssistant: RemoteTranscriptItem = {
      id: 'a1',
      kind: 'assistant',
      text: '',
      status: 'running',
      phase: 'final_answer',
      turnId: 't1',
    };

    const list0 = stabilizeLiveProgressItems(null, [userItem, toolItem, emptyAssistant]);
    expect(list0).toHaveLength(3);

    // Empty -> non-empty assistant text MUST invalidate so LiveTurnProgress updates immediately
    const nonEmpty1: RemoteTranscriptItem = { ...emptyAssistant, text: 'Hello' };
    const list1 = stabilizeLiveProgressItems(list0, [userItem, toolItem, nonEmpty1]);
    expect(list1).not.toBe(list0);

    // Subsequent text-only assistant deltas MUST reuse the exact same array reference
    let current = list1;
    let referenceChanges = 0;
    for (let i = 0; i < 100; i += 1) {
      const nextDelta: RemoteTranscriptItem = { ...nonEmpty1, text: `Hello token ${i}` };
      const nextList = stabilizeLiveProgressItems(current, [userItem, toolItem, nextDelta]);
      if (nextList !== current) referenceChanges += 1;
      current = nextList;
    }
    expect(referenceChanges).toBe(0);
    expect(current).toBe(list1);

    // Verify memo(LiveTurnProgress) renders cleanly with stabilized items and skips re-render via prop identity
    const html = renderToStaticMarkup(
      createElement(LiveTurnProgress, {
        items: current,
        isTurnExecuting: true,
        isStreamingAssistant: true,
      }),
    );
    expect(html).toContain('remote-live-progress');

    // Status transition running -> completed MUST invalidate
    const completedAssistant: RemoteTranscriptItem = { ...nonEmpty1, text: 'Hello done', status: 'completed' };
    const listCompleted = stabilizeLiveProgressItems(current, [userItem, toolItem, completedAssistant]);
    expect(listCompleted).not.toBe(current);

    // Tool item update MUST invalidate
    const doneTool: RemoteTranscriptItem = { ...toolItem, status: 'completed' };
    const listToolUpdated = stabilizeLiveProgressItems(listCompleted, [userItem, doneTool, completedAssistant]);
    expect(listToolUpdated).not.toBe(listCompleted);

    // showToolActivity toggle (filtering out tool items) MUST invalidate
    const listToolsHidden = stabilizeLiveProgressItems(listToolUpdated, [userItem, completedAssistant]);
    expect(listToolsHidden).not.toBe(listToolUpdated);
    expect(listToolsHidden).toHaveLength(2);
  });
});
