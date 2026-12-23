/**
 * Regression tests for remote history tool confirmation, gateway-trimmed tool snapshots,
 * cold/turn-id-less tool streams, and binding application order during network recovery.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionDetail, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { mergeHistoryWithLiveEvents, mergeStreamFrames, reconcileHistoryRefresh } from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';

const runner: RemoteRunnerInfo = {
  id: 'desk',
  online: true,
  hostGeneration: 'gen-1',
  universalPreview: true,
  hasFullDiscovery: true,
  workspaces: ['/work/osmat'],
  workspaceLabels: { '/work/osmat': 'osmat' },
  remoteFsSupported: true,
  candidates: [],
};

function makeSnapshot(cursor: number, items: Array<Record<string, unknown>>, hub = 'hub-1'): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runner.id,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hub,
        raw: { params: { items } },
      },
    },
  };
}

function makeEvent(cursor: number, kind: string, params: Record<string, unknown>, hub = 'hub-1'): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runner.id,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: hub,
        raw: { params },
      },
    },
  };
}

function makeCached(events: RemoteEventEnvelope[], cursor: number): CachedRemoteSessionEntry {
  return {
    events,
    cursor,
    commands: [],
    fetchedAt: 1,
    direct: false,
    cursorMeta: { cursor, lastPolledGlobalCursor: cursor, replayEpoch: 'epoch-1' },
  };
}

function makeHistoryResult(
  events: RemoteEventEnvelope[],
  cursor: number,
  detail: RemoteSessionDetail | null = null,
) {
  return {
    detail,
    events,
    truncatedReset: false,
    direct: false,
    commands: [],
    cursorMeta: { cursor, lastPolledGlobalCursor: cursor, replayEpoch: 'epoch-1' },
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: runner.id,
    hubSessionId: 'hub-1',
    providerSessionId: 'prov-1',
    agent: 'codex',
    online: true,
    controlConnected: true,
    hostGeneration: 'gen-1',
    workspacePath: '/work/osmat',
    executionState: 'running',
    currentTurnId: 't2',
    lastActivityAtMs: 50_000,
    bindingStateAtMs: 1_000,
    title: 'Recovery session',
    ...overrides,
  };
}

describe('Remote history recovery: tool confirmation and binding order', () => {
  it('Case A: accepts gateway-trimmed tool snapshots (output: "") after live outputDelta on HTTP and SSE while rejecting stale snapshots', () => {
    const base = makeSnapshot(10, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
    ]);
    const liveDelta = makeEvent(11, 'item/commandExecution/outputDelta', {
      turnId: 't2',
      itemId: 'tool-1',
      delta: 'running vitest...\n',
    });
    const cached = makeCached([base], 10);
    const live = mergeStreamFrames(cached, cached.events, [liveDelta]);

    // Unchanged/stale snapshots must still be rejected
    const staleSame = makeSnapshot(12, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
    ]);
    expect(mergeStreamFrames(cached, live, [staleSame])).toEqual(live);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleSame], 12), cached, live)).toBeNull();

    // Gateway recovery snapshot trims tool output to "" and includes offline tool-2
    const recovery = makeSnapshot(20, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', command: 'npm test', output: '' },
      { kind: 'tool', id: 'tool-2', turn_id: 't2', label: 'Bash', command: 'npm run build', output: '' },
    ]);

    // HTTP recovery path
    const httpMerged = mergeHistoryWithLiveEvents(makeHistoryResult([recovery], 20), cached, live);
    expect(httpMerged).toEqual([recovery]);

    // SSE recovery path
    const sseMerged = mergeStreamFrames(cached, live, [recovery]);
    expect(sseMerged.at(-1)).toEqual(recovery);

    // Existing tool in `before` with unchanged trimmed output is rejected when nothing progressed,
    // but accepted when a new offline tool arrives in the same turn.
    const toolBefore = makeSnapshot(20, [
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', output: '' },
    ]);
    const toolCached = makeCached([toolBefore], 20);
    const toolLive = mergeStreamFrames(toolCached, toolCached.events, [
      makeEvent(21, 'item/commandExecution/outputDelta', { turnId: 't2', itemId: 'tool-1', delta: 'more output' }),
    ]);
    const toolUnchanged = makeSnapshot(22, [
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([toolUnchanged], 22), toolCached, toolLive)).toBeNull();

    const toolProgressed = makeSnapshot(23, [
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', output: '' },
      { kind: 'tool', id: 'tool-2', turn_id: 't2', label: 'Bash', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([toolProgressed], 23), toolCached, toolLive)).toEqual([toolProgressed]);
  });

  it('Case B: confirms completed tools on cold streams and turn-id-less streams while rejecting delayed snapshots missing live messages', () => {
    // Cold stream (before === null) without turn_id: outputDelta + tool item/completed
    const coldLive = [
      makeEvent(30, 'item/commandExecution/outputDelta', { itemId: 'tool-1', delta: 'building...' }),
      makeEvent(31, 'item/completed', {
        item: { type: 'commandExecution', id: 'tool-1', command: 'npm run build', status: 'completed' },
      }),
    ];
    const coldRecovery = makeSnapshot(35, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Build project' },
      { kind: 'tool', id: 'tool-1', label: 'Bash', command: 'npm run build', output: '' },
      { kind: 'tool', id: 'tool-2', label: 'Read', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([coldRecovery], 35), null, coldLive)).toEqual([coldRecovery]);
    expect(mergeStreamFrames(null, coldLive, [coldRecovery]).at(-1)).toEqual(coldRecovery);

    // Cold stream with delayed older snapshot omitting the completed tool must still be rejected
    const coldOlder = makeSnapshot(34, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Build project' },
      { kind: 'message', role: 'assistant', id: 'a0', text: 'Earlier turn' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([coldOlder], 34), null, coldLive)).toBeNull();
    expect(mergeStreamFrames(null, coldLive, [coldOlder])).toEqual(coldLive);

    // Cold stream matching completed tool by turn_id + tool identity when snapshot omits tool id
    const turnToolLive = [
      makeEvent(40, 'item/completed', {
        turnId: 't5',
        item: { type: 'toolCall', tool: 'read_file', status: 'completed' },
      }),
    ];
    const turnToolSnap = makeSnapshot(41, [
      { kind: 'tool', turn_id: 't5', label: 'read_file', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([turnToolSnap], 41), null, turnToolLive)).toEqual([turnToolSnap]);

    // Older turn with same tool name must NOT confirm a newer turn
    const wrongTurnSnap = makeSnapshot(41, [
      { kind: 'tool', turn_id: 't4', label: 'read_file', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([wrongTurnSnap], 41), null, turnToolLive)).toBeNull();

    // Non-Codex turn-id-less stream with prior snapshot (`before !== null`, `!lastTurn`)
    const prevNoTurn = makeSnapshot(50, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Inspect logs' },
      { kind: 'message', role: 'assistant', id: 'a1', text: 'Checking' },
    ]);
    const cachedNoTurn = makeCached([prevNoTurn], 50);
    const liveNoTurnTool = mergeStreamFrames(cachedNoTurn, cachedNoTurn.events, [
      makeEvent(51, 'item/commandExecution/outputDelta', { itemId: 'wire-tool', delta: 'ok' }),
      makeEvent(52, 'item/completed', { item: { type: 'commandExecution', id: 'wire-tool', command: 'cat log' } }),
    ]);
    const snapNoTurnWithNewTool = makeSnapshot(55, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Inspect logs' },
      { kind: 'message', role: 'assistant', id: 'a1', text: 'Checking' },
      { kind: 'tool', id: 'snap-tool-1', label: 'Bash', output: '' },
    ]);
    expect(
      mergeHistoryWithLiveEvents(makeHistoryResult([snapNoTurnWithNewTool], 55), cachedNoTurn, liveNoTurnTool),
    ).toEqual([snapNoTurnWithNewTool]);

    // Turn-id-less stream with a live completed agentMessage must STILL reject a snapshot that only adds a tool
    const liveNoTurnMsg = mergeStreamFrames(cachedNoTurn, cachedNoTurn.events, [
      makeEvent(53, 'item/completed', { item: { type: 'agentMessage', id: 'a2', text: 'Final reply' } }),
    ]);
    expect(
      mergeHistoryWithLiveEvents(makeHistoryResult([snapNoTurnWithNewTool], 55), cachedNoTurn, liveNoTurnMsg),
    ).toBeNull();
  });

  it('Case C: applies detail.binding even when transcript merge returns null or is rejected, while keeping client-clock fence', () => {
    const base = makeSnapshot(10, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Check' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Done' },
    ]);
    const cached = makeCached([base], 10);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(11, 'item/completed', { turnId: 't2', item: { type: 'agentMessage', id: 'a2', text: 'Live answer' } }),
    ]);

    const idleDetail: RemoteSessionDetail = {
      provider: 'codex',
      cursor: 12,
      replay_epoch: 'epoch-1',
      commands: [],
      resume: { transcript: 10, approvals: null },
      binding: {
        hub_session_id: 'hub-1',
        provider_session_id: 'prov-1',
        execution_state: 'idle',
        control_connected: true,
        current_turn_id: null,
        workspace_path: '/work/osmat',
        host_generation: 'gen-1',
      },
    };

    // Delayed snapshot causes mergeHistoryWithLiveEvents -> null, yet detail.binding carries execution_state: "idle"
    const current = makeSession({ executionState: 'running', currentTurnId: 't2', bindingStateAtMs: 1_000, lastActivityAtMs: 99_000 });
    const outcome = reconcileHistoryRefresh({
      result: makeHistoryResult([makeSnapshot(12, base.payload.event!.raw!.params!.items as Array<Record<string, unknown>>)], 12, idleDetail),
      cachedHit: cached,
      liveEvents: live,
      isBackground: true,
      currentSession: current,
      detailRequestedAt: 2_000,
      runnerId: runner.id,
    });

    expect(outcome.nextEvents).toBeNull();
    expect(outcome.bindingUpdate).toEqual({
      runnerId: runner.id,
      binding: idleDetail.binding,
      provider: 'codex',
    });

    const updatedSessions = applyBindingUpdatesToSessions([current], [outcome.bindingUpdate!], [runner], 2_000);
    expect(updatedSessions[0]?.executionState).toBe('idle');
    expect(updatedSessions[0]?.currentTurnId).toBeNull();

    // Regressive background snapshot rejected by shouldRejectRegressiveBackgroundSnapshot still applies detail.binding
    const twoTurns = makeSnapshot(20, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Q1' },
      { kind: 'message', role: 'assistant', id: 'a1', text: 'A1' },
      { kind: 'message', role: 'user', id: 'u2', text: 'Q2' },
      { kind: 'message', role: 'assistant', id: 'a2', text: 'A2' },
    ]);
    const shorter = makeSnapshot(25, [
      { kind: 'message', role: 'user', id: 'u1', text: 'Q1' },
      { kind: 'message', role: 'assistant', id: 'a1', text: 'A1' },
    ]);
    const regressiveOutcome = reconcileHistoryRefresh({
      result: makeHistoryResult([shorter], 25, idleDetail),
      cachedHit: makeCached([twoTurns], 20),
      liveEvents: [twoTurns],
      isBackground: true,
      currentSession: current,
      detailRequestedAt: 2_500,
      runnerId: runner.id,
    });
    expect(regressiveOutcome.nextEvents).toBeNull();
    expect(regressiveOutcome.bindingUpdate?.binding.execution_state).toBe('idle');

    // Client-clock fence: stale in-flight request (detailRequestedAt < bindingStateAtMs) must NOT apply detail.binding
    const fencedOutcome = reconcileHistoryRefresh({
      result: makeHistoryResult([shorter], 25, idleDetail),
      cachedHit: makeCached([twoTurns], 20),
      liveEvents: [twoTurns],
      isBackground: true,
      currentSession: current,
      detailRequestedAt: 900,
      runnerId: runner.id,
    });
    expect(fencedOutcome.bindingUpdate).toBeNull();
  });
});
