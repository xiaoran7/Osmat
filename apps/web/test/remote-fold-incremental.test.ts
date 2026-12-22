/**
 * Differential, unit, and benchmark tests for incremental remote fold caching,
 * backward context usage scanning, incremental preload byte estimation, and
 * structural event comparison in `@osmat/web`.
 * Author: Tanner
 */
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import {
  latestContextUsage,
  type DiscoveryCandidate,
  type RemoteCommandRecord,
} from '@xiaoran7/agenthub-remote-core/fold';
import {
  clearRemoteFoldIncrementalCache,
  foldRemoteEvents,
  latestContextUsageFromEnvelopes,
  toCoreRemoteEvent,
  type RemoteEventEnvelope,
} from '../src/lib/agenthubRemoteFold';
import { commandsForTranscript } from '../src/lib/remoteFollowUps';
import { collectTurnRetries } from '../src/lib/remoteTurnRetry';
import { stabilizeEvents } from '../src/state/agentHubDiff';
import {
  clearCachedRemoteSessionEvents,
  peekRemoteSession,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';

function makeEnvelope(
  cursor: number,
  kind: string,
  params: Record<string, unknown>,
  opts?: { runnerId?: string; hubSessionId?: string; omitType?: boolean; seq?: number; currentTurnId?: string },
): RemoteEventEnvelope {
  const runnerId = opts?.runnerId ?? 'runner-1';
  const hubSessionId = opts?.hubSessionId ?? 'hub-1';
  const payload: Record<string, unknown> = {
    ...(opts?.omitType ? {} : { type: 'event' }),
    event: {
      kind,
      ...(opts?.seq !== undefined ? { seq: opts.seq } : {}),
      binding: {
        hub_session_id: hubSessionId,
        ...(opts?.currentTurnId ? { current_turn_id: opts.currentTurnId } : {}),
      },
      raw: { params },
    },
  };
  return {
    cursor,
    runner_id: runnerId,
    payload: payload as RemoteEventEnvelope['payload'],
  };
}

function makePromptCommand(
  cmdId: string,
  text: string,
  opts?: { hubSessionId?: string; turnId?: string; expectedTurnId?: string },
): RemoteCommandRecord {
  const hubSessionId = opts?.hubSessionId ?? 'hub-1';
  return {
    command: {
      client_cmd_id: cmdId,
      hub_session_id: hubSessionId,
      command: {
        action: 'send_prompt',
        text,
        ...(opts?.expectedTurnId ? { expected_turn_id: opts.expectedTurnId } : {}),
      },
    },
    receipt: {
      client_cmd_id: cmdId,
      status: 'accepted',
      ...(opts?.turnId ? { result: { turn: { id: opts.turnId } } } : {}),
    },
  } as unknown as RemoteCommandRecord;
}

describe('incremental fold adapter and structural diffing', () => {
  it('memoizes toCoreRemoteEvent when payload.type is absent and preserves identity when present', () => {
    const withoutType = makeEnvelope(1, 'item/agentMessage/delta', { itemId: 'm1', delta: 'hi' }, { omitType: true });
    const first = toCoreRemoteEvent(withoutType);
    const second = toCoreRemoteEvent(withoutType);
    expect(first).toBe(second);
    expect(first.payload.type).toBe('event');

    const withType = makeEnvelope(2, 'item/agentMessage/delta', { itemId: 'm1', delta: '!' });
    expect(toCoreRemoteEvent(withType)).toBe(withType);
  });

  it('stabilizes commandsForTranscript array identity for both non-steered and steered commands', () => {
    const plainCommands: RemoteCommandRecord[] = [
      makePromptCommand('cmd-1', 'hello', { turnId: 'turn-1' }),
    ];
    const events = [
      toCoreRemoteEvent(makeEnvelope(1, 'item/started', { turnId: 'turn-1', item: { id: 'u1', type: 'userMessage', text: 'hello' } })),
    ];
    const out1 = commandsForTranscript(events, plainCommands);
    const out2 = commandsForTranscript(events, plainCommands);
    expect(out1).toBe(plainCommands);
    expect(out2).toBe(plainCommands);

    const steeredCommands: RemoteCommandRecord[] = [
      makePromptCommand('cmd-1', 'first', { turnId: 'turn-1' }),
      makePromptCommand('cmd-2', 'follow up', { expectedTurnId: 'turn-1' }),
    ];
    const s1 = commandsForTranscript(events, steeredCommands);
    const s2 = commandsForTranscript(events, steeredCommands);
    expect(s1).toBe(s2);
    expect(s1).toHaveLength(1);

    const eventsWithTwoNativeUsers = [
      ...events,
      toCoreRemoteEvent(makeEnvelope(2, 'item/started', { turnId: 'turn-1', item: { id: 'u2', type: 'userMessage', text: 'follow up' } })),
    ];
    const s3 = commandsForTranscript(eventsWithTwoNativeUsers, steeredCommands);
    const s4 = commandsForTranscript(eventsWithTwoNativeUsers, steeredCommands);
    expect(s3).toBe(s4);
    expect(s3).not.toBe(s1);
    expect(s3).toHaveLength(0);
  });

  it('differential test: incremental foldRemoteEvents matches fresh full fold across deltas, tools, retries, steered follow-ups, and snapshot resets', () => {
    clearRemoteFoldIncrementalCache();
    const hub = 'hub-diff-1';
    const commands: RemoteCommandRecord[] = [
      makePromptCommand('cmd-1', 'Build feature', { turnId: 't1' }),
      makePromptCommand('cmd-2', 'Also add tests', { expectedTurnId: 't1' }),
    ];

    const stream: RemoteEventEnvelope[] = [
      makeEnvelope(1, 'turn/started', { turnId: 't1' }, { hubSessionId: hub, omitType: true }),
      makeEnvelope(2, 'item/started', { turnId: 't1', item: { id: 'u1', type: 'userMessage', text: 'Build feature' } }, { hubSessionId: hub, omitType: true }),
      makeEnvelope(3, 'item/completed', { turnId: 't1', item: { id: 'u1', type: 'userMessage', text: 'Build feature' } }, { hubSessionId: hub }),
      makeEnvelope(4, 'item/started', { turnId: 't1', item: { id: 'a1', type: 'agentMessage', phase: 'commentary', text: '' } }, { hubSessionId: hub }),
      makeEnvelope(5, 'item/agentMessage/delta', { turnId: 't1', itemId: 'a1', delta: 'Checking files...' }, { hubSessionId: hub }),
      makeEnvelope(6, 'item/completed', { turnId: 't1', item: { id: 'a1', type: 'agentMessage', phase: 'commentary', text: 'Checking files...' } }, { hubSessionId: hub }),
      makeEnvelope(7, 'item/started', { turnId: 't1', item: { id: 'tool-1', type: 'commandExecution', toolName: 'exec_command', command: 'npm test', status: 'running' } }, { hubSessionId: hub }),
      makeEnvelope(8, 'item/commandExecution/outputDelta', { turnId: 't1', itemId: 'tool-1', delta: 'PASS\n' }, { hubSessionId: hub }),
      makeEnvelope(9, 'item/completed', { turnId: 't1', item: { id: 'tool-1', type: 'commandExecution', toolName: 'exec_command', command: 'npm test', status: 'completed', aggregatedOutput: 'PASS\n' } }, { hubSessionId: hub }),
      makeEnvelope(10, 'error', { turnId: 't1', willRetry: true, error: { message: 'Reconnecting 1/3' } }, { hubSessionId: hub }),
      makeEnvelope(11, 'item/started', { turnId: 't1', item: { id: 'u2', type: 'userMessage', text: 'Also add tests' } }, { hubSessionId: hub }),
      makeEnvelope(12, 'item/started', { turnId: 't1', item: { id: 'a2', type: 'agentMessage', phase: 'final_answer', text: '' } }, { hubSessionId: hub }),
      makeEnvelope(13, 'item/agentMessage/delta', { turnId: 't1', itemId: 'a2', delta: 'Done!' }, { hubSessionId: hub }),
      makeEnvelope(14, 'item/completed', { turnId: 't1', item: { id: 'a2', type: 'agentMessage', phase: 'final_answer', text: 'Done!' } }, { hubSessionId: hub }),
      makeEnvelope(15, 'turn/completed', { turn: { id: 't1', status: 'completed', durationMs: 4200 } }, { hubSessionId: hub }),
      makeEnvelope(16, 'thread/availableCommands/updated', { commands: [{ name: 'compact', description: 'Compact context' }] }, { hubSessionId: hub }),
      // Mid-stream history/snapshot reset
      makeEnvelope(17, 'history/snapshot', {
        items: [
          { id: 'h-u1', role: 'user', kind: 'message', turn_id: 't1', text: 'Build feature' },
          { id: 'h-s1', role: 'system', kind: 'status', status: 'completed', text: 'Compacted' },
          { id: 'h-a1', role: 'assistant', kind: 'message', turn_id: 't1', phase: 'final_answer', text: 'Done!', duration_ms: 4200 },
        ],
      }, { hubSessionId: hub }),
      // Post-snapshot turn
      makeEnvelope(18, 'turn/started', { turnId: 't2' }, { hubSessionId: hub }),
      makeEnvelope(19, 'item/started', { turnId: 't2', item: { id: 'u3', type: 'userMessage', text: 'Next step' } }, { hubSessionId: hub }),
      makeEnvelope(20, 'item/started', { turnId: 't2', item: { id: 'a3', type: 'agentMessage', phase: 'final_answer', text: '' } }, { hubSessionId: hub }),
      makeEnvelope(21, 'item/agentMessage/delta', { turnId: 't2', itemId: 'a3', delta: 'Working on next step' }, { hubSessionId: hub }),
      makeEnvelope(22, 'item/completed', { turnId: 't2', item: { id: 'a3', type: 'agentMessage', phase: 'final_answer', text: 'Working on next step' } }, { hubSessionId: hub }),
      makeEnvelope(23, 'turn/completed', { turn: { id: 't2', status: 'completed', durationMs: 1200 } }, { hubSessionId: hub }),
    ];

    const acc: RemoteEventEnvelope[] = [];
    for (let i = 0; i < stream.length; i += 1) {
      acc.push(stream[i]!);
      const stepEvents = acc.slice();
      const activeTurn = i < 14 ? 't1' : i >= 17 && i < 22 ? 't2' : null;
      const retries = collectTurnRetries(stepEvents, hub, undefined, 10_000);
      const incremental = foldRemoteEvents(stepEvents, hub, commands, activeTurn, retries);

      // Compare against a fresh full fold with a cleared cache
      clearRemoteFoldIncrementalCache();
      const fresh = foldRemoteEvents(stepEvents, hub, commands, activeTurn, retries);
      expect(incremental).toEqual(fresh);
    }
  });

  it('latestContextUsageFromEnvelopes matches latestContextUsage(events.map(toCoreRemoteEvent)) without mapping', () => {
    const candidate: DiscoveryCandidate = {
      provider_session_id: 'prov-1',
      workspace_path: '/tmp/ws',
      title: 'Test',
      context_used_tokens: 1200,
      context_window_tokens: 200_000,
    };
    const events: RemoteEventEnvelope[] = [
      makeEnvelope(1, 'item/agentMessage/delta', { itemId: 'a1', delta: 'hello' }, { omitType: true }),
      makeEnvelope(2, 'thread/tokenUsage/updated', { tokenUsage: { last: { total_tokens: 34_500 }, model_context_window: 128_000 } }, { omitType: true }),
      makeEnvelope(3, 'item/agentMessage/delta', { itemId: 'a1', delta: ' world' }, { omitType: true }),
      makeEnvelope(4, 'item/completed', { item: { id: 'a1', type: 'agentMessage', text: 'hello world' } }),
    ];

    const mapSpy = vi.spyOn(events, 'map');
    const toCoreSpy = vi.fn(toCoreRemoteEvent);

    const fast = latestContextUsageFromEnvelopes(events, candidate, toCoreSpy);
    expect(mapSpy).not.toHaveBeenCalled();
    expect(toCoreSpy).toHaveBeenCalledTimes(1);
    expect(toCoreSpy).toHaveBeenCalledWith(events[1]);

    mapSpy.mockRestore();
    const expected = latestContextUsage(events.map(toCoreRemoteEvent), candidate);
    expect(fast).toEqual(expected);

    // Fallback to candidate when no event reports token usage
    const noUsageEvents = [events[0]!, events[2]!, events[3]!];
    expect(latestContextUsageFromEnvelopes(noUsageEvents, candidate, toCoreRemoteEvent)).toEqual(
      latestContextUsage(noUsageEvents.map(toCoreRemoteEvent), candidate),
    );
  });

  it('stabilizeEvents matches snapshot and multi-event semantics with zero JSON.stringify calls', () => {
    const makeSnapshot = (cursor: number, count: number, mutate?: (items: Array<Record<string, unknown>>) => void): RemoteEventEnvelope[] => {
      const items: Array<Record<string, unknown>> = [];
      for (let i = 0; i < count; i += 1) {
        items.push({
          id: `item-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          kind: 'message',
          turn_id: `t-${Math.floor(i / 2)}`,
          phase: i % 2 === 1 ? 'final_answer' : undefined,
          text: `message payload ${i}`,
          duration_ms: i % 2 === 1 ? 500 + i : undefined,
          images: i === 0 ? [{ media_type: 'image/png', data: 'abc', name: 'shot.png' }] : undefined,
        });
      }
      mutate?.(items);
      return [makeEnvelope(cursor, 'history/snapshot', { items })];
    };

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const snapA = makeSnapshot(10, 50);
      const snapASame = makeSnapshot(11, 50);
      expect(stabilizeEvents(snapA, snapASame)).toBe(snapA);

      const snapTailDiff = makeSnapshot(12, 50, (items) => {
        items[49]!.text = 'updated tail';
      });
      expect(stabilizeEvents(snapA, snapTailDiff)).toBe(snapTailDiff);

      const snapImgDiff = makeSnapshot(12, 50, (items) => {
        items[0]!.images = [{ media_type: 'image/png', data: 'xyz', name: 'shot.png' }];
      });
      expect(stabilizeEvents(snapA, snapImgDiff)).toBe(snapImgDiff);

      const snapZeroCursor = makeSnapshot(0, 50);
      expect(stabilizeEvents(snapA, snapZeroCursor)).toBe(snapZeroCursor);

      const multiA = [
        makeEnvelope(1, 'turn/started', { turnId: 't1' }, { seq: 1 }),
        makeEnvelope(2, 'item/agentMessage/delta', { itemId: 'a1', delta: 'hello' }, { seq: 2 }),
      ];
      const multiASame = [
        makeEnvelope(1, 'turn/started', { turnId: 't1' }, { seq: 1 }),
        makeEnvelope(2, 'item/agentMessage/delta', { itemId: 'a1', delta: 'hello' }, { seq: 2 }),
      ];
      const multiADiff = [
        makeEnvelope(1, 'turn/started', { turnId: 't1' }, { seq: 1 }),
        makeEnvelope(2, 'item/agentMessage/delta', { itemId: 'a1', delta: 'hello!' }, { seq: 2 }),
      ];
      expect(stabilizeEvents(multiA, multiASame)).toBe(multiA);
      expect(stabilizeEvents(multiA, multiADiff)).toBe(multiADiff);

      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('setCachedRemoteSessionEvents updates estBytes incrementally on append', () => {
    clearCachedRemoteSessionEvents();
    const initial = [
      makeEnvelope(1, 'item/started', { item: { id: 'u1', type: 'userMessage', text: 'hello world' } }),
      makeEnvelope(2, 'item/agentMessage/delta', { itemId: 'a1', delta: 'streaming chunk 1' }),
    ];
    const extended = [
      ...initial,
      makeEnvelope(3, 'item/agentMessage/delta', { itemId: 'a1', delta: 'streaming chunk 2 with more bytes' }),
    ];

    setCachedRemoteSessionEvents('r1', 'h-inc', initial, 2);
    setCachedRemoteSessionEvents('r1', 'h-inc', extended, 3);
    const incEntry = peekRemoteSession({ runnerId: 'r1', hubSessionId: 'h-inc' }) as { estBytes?: number } | undefined;

    setCachedRemoteSessionEvents('r1', 'h-full', extended, 3);
    const fullEntry = peekRemoteSession({ runnerId: 'r1', hubSessionId: 'h-full' }) as { estBytes?: number } | undefined;

    expect(incEntry?.estBytes).toBeGreaterThan(0);
    expect(incEntry?.estBytes).toBe(fullEntry?.estBytes);
    clearCachedRemoteSessionEvents();
  });

  it('benchmark: 2,000-event streaming append batches reduce foldRemoteEvents runtime by >= 75% and stabilizeEvents avoids JSON.stringify', () => {
    const hub = 'hub-bench';
    const baseEvents: RemoteEventEnvelope[] = [];
    let cursor = 1;
    // Build 2,000 base events across ~100 turns (each turn = 20 events)
    for (let t = 0; t < 100; t += 1) {
      const turnId = `turn-${t}`;
      baseEvents.push(makeEnvelope(cursor++, 'turn/started', { turnId }, { hubSessionId: hub, omitType: true }));
      baseEvents.push(makeEnvelope(cursor++, 'item/started', { turnId, item: { id: `u-${t}`, type: 'userMessage', text: `Question ${t}` } }, { hubSessionId: hub, omitType: true }));
      baseEvents.push(makeEnvelope(cursor++, 'item/completed', { turnId, item: { id: `u-${t}`, type: 'userMessage', text: `Question ${t}` } }, { hubSessionId: hub, omitType: true }));
      baseEvents.push(makeEnvelope(cursor++, 'item/started', { turnId, item: { id: `a-${t}`, type: 'agentMessage', phase: 'final_answer', text: '' } }, { hubSessionId: hub, omitType: true }));
      for (let d = 0; d < 14; d += 1) {
        baseEvents.push(makeEnvelope(cursor++, 'item/agentMessage/delta', { turnId, itemId: `a-${t}`, delta: `chunk-${d} ` }, { hubSessionId: hub, omitType: true }));
      }
      baseEvents.push(makeEnvelope(cursor++, 'item/completed', { turnId, item: { id: `a-${t}`, type: 'agentMessage', phase: 'final_answer', text: `Answer ${t}` } }, { hubSessionId: hub, omitType: true }));
      baseEvents.push(makeEnvelope(cursor++, 'turn/completed', { turn: { id: turnId, status: 'completed', durationMs: 1000 } }, { hubSessionId: hub, omitType: true }));
    }
    expect(baseEvents).toHaveLength(2000);

    // Prepare 100 streaming append batches on turn-100
    const batches: RemoteEventEnvelope[][] = [];
    let live = [
      ...baseEvents,
      makeEnvelope(cursor++, 'turn/started', { turnId: 'turn-100' }, { hubSessionId: hub, omitType: true }),
      makeEnvelope(cursor++, 'item/started', { turnId: 'turn-100', item: { id: 'u-100', type: 'userMessage', text: 'Live prompt' } }, { hubSessionId: hub, omitType: true }),
      makeEnvelope(cursor++, 'item/started', { turnId: 'turn-100', item: { id: 'a-100', type: 'agentMessage', phase: 'final_answer', text: '' } }, { hubSessionId: hub, omitType: true }),
    ];
    for (let b = 0; b < 100; b += 1) {
      live = [
        ...live,
        makeEnvelope(cursor++, 'item/agentMessage/delta', { turnId: 'turn-100', itemId: 'a-100', delta: `delta-${b} ` }, { hubSessionId: hub, omitType: true }),
      ];
      batches.push(live);
    }

    const retries = collectTurnRetries(baseEvents, hub);

    // Warm up JIT
    clearRemoteFoldIncrementalCache();
    foldRemoteEvents(baseEvents, hub, [], null, retries);

    // Baseline: full refold every batch with fresh envelope references (simulates pre-fix uncached fold + wrapper churn)
    const baselineBatches = batches.map((batch) => batch.map((env) => ({ ...env })));
    const baselineStart = performance.now();
    for (let b = 0; b < baselineBatches.length; b += 1) {
      clearRemoteFoldIncrementalCache();
      foldRemoteEvents(baselineBatches[b]!, hub, [], 'turn-100', retries);
    }
    const baselineMs = performance.now() - baselineStart;

    // Post-fix: incremental cached fold across the 100 append batches
    clearRemoteFoldIncrementalCache();
    foldRemoteEvents(baseEvents, hub, [], 'turn-100', retries);
    const incrementalStart = performance.now();
    let lastIncrementalResult;
    for (let b = 0; b < batches.length; b += 1) {
      lastIncrementalResult = foldRemoteEvents(batches[b]!, hub, [], 'turn-100', retries);
    }
    const incrementalMs = performance.now() - incrementalStart;

    // Verify final output matches fresh fold
    clearRemoteFoldIncrementalCache();
    const freshFinal = foldRemoteEvents(batches[batches.length - 1]!, hub, [], 'turn-100', retries);
    expect(lastIncrementalResult).toEqual(freshFinal);

    const reduction = (baselineMs - incrementalMs) / baselineMs;
    expect(reduction).toBeGreaterThanOrEqual(0.75);

    // 20 background stabilizeEvents calls on an unchanged 500-item snapshot
    const make500 = (c: number) => [
      makeEnvelope(c, 'history/snapshot', {
        items: Array.from({ length: 500 }, (_, i) => ({
          id: `s-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          kind: 'message',
          turn_id: `t-${Math.floor(i / 2)}`,
          phase: i % 2 === 1 ? 'final_answer' : undefined,
          text: `Snapshot item ${i} with representative conversation text content.`,
          duration_ms: i % 2 === 1 ? 800 : undefined,
        })),
      }),
    ];
    const snapPrev = make500(100);
    const snapClones = Array.from({ length: 20 }, (_, i) => make500(101 + i));

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const stabStart = performance.now();
    for (const next of snapClones) {
      expect(stabilizeEvents(snapPrev, next)).toBe(snapPrev);
    }
    const stabMs = performance.now() - stabStart;
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();

    // Record metrics visibly in test stdout for auditability
    console.info(
      `[bench] foldRemoteEvents (2000 base + 100 batches): baseline=${baselineMs.toFixed(2)}ms incremental=${incrementalMs.toFixed(2)}ms reduction=${(reduction * 100).toFixed(1)}% | stabilizeEvents (20x 500-item snapshot): ${stabMs.toFixed(2)}ms`,
    );
  });
});
