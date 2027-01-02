/**
 * Regression tests for remote history tool confirmation, gateway-trimmed tool snapshots,
 * cold/turn-id-less tool streams, and binding application order during network recovery.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { foldRemoteEvents, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionDetail, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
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
      cursor: 12,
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

  it('rejects explicitly differing non-empty tool IDs in the same turn even when tool name or command matches', () => {
    const base = makeSnapshot(60, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
    ]);
    const cached = makeCached([base], 60);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(61, 'item/completed', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-1', toolName: 'Bash', command: 'npm test', status: 'completed' },
      }),
      makeEvent(62, 'item/completed', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-2', toolName: 'Bash', command: 'npm run build', status: 'completed' },
      }),
    ]);

    // Snapshot only contains tool-1 (id: "tool-1"); must NOT confirm tool-2 (id: "tool-2") via shared "Bash" token
    const partialSnap = makeSnapshot(63, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', command: 'npm test', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([partialSnap], 63), cached, live)).toBeNull();
    expect(mergeStreamFrames(cached, live, [partialSnap])).toEqual(live);

    // Even when command text is identical, explicitly differing non-empty IDs must NOT match
    const sameCmdDiffIdLive = [
      makeEvent(64, 'item/completed', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-2', toolName: 'Bash', command: 'npm test', status: 'completed' },
      }),
    ];
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([{ ...partialSnap, cursor: 65 }], 65), null, sameCmdDiffIdLive)).toBeNull();

    // Once tool-2 is present in the snapshot, recovery succeeds
    const completeSnap = makeSnapshot(66, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run checks' },
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', command: 'npm test', output: '' },
      { kind: 'tool', id: 'tool-2', turn_id: 't2', label: 'Bash', command: 'npm run build', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([completeSnap], 66), cached, live)).toEqual([completeSnap]);
    expect(mergeStreamFrames(cached, live, [completeSnap]).at(-1)).toEqual(completeSnap);
  });

  it('distinguishes same-turn ID-less tool calls with the same name but different arguments', () => {
    const cmdLive = [
      makeEvent(70, 'item/completed', {
        turnId: 't5',
        item: { type: 'commandExecution', toolName: 'Bash', command: 'npm test', status: 'completed' },
      }),
      makeEvent(71, 'item/completed', {
        turnId: 't5',
        item: { type: 'commandExecution', toolName: 'Bash', command: 'npm run build', status: 'completed' },
      }),
    ];
    const onlyFirstCmdSnap = makeSnapshot(72, [
      { kind: 'tool', turn_id: 't5', label: 'Bash', command: 'npm test', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([onlyFirstCmdSnap], 72), null, cmdLive)).toBeNull();
    expect(mergeStreamFrames(null, cmdLive, [onlyFirstCmdSnap])).toEqual(cmdLive);

    const bothCmdSnap = makeSnapshot(73, [
      { kind: 'tool', turn_id: 't5', label: 'Bash', command: 'npm test', output: '' },
      { kind: 'tool', turn_id: 't5', label: 'Bash', command: 'npm run build', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([bothCmdSnap], 73), null, cmdLive)).toEqual([bothCmdSnap]);

    // Structured toolCall arguments (object input vs JSON string command)
    const argLive = [
      makeEvent(74, 'item/completed', {
        turnId: 't5',
        item: { type: 'toolCall', tool: 'read_file', input: { path: 'a.ts' }, status: 'completed' },
      }),
      makeEvent(75, 'item/completed', {
        turnId: 't5',
        item: { type: 'toolCall', tool: 'read_file', input: { path: 'b.ts' }, status: 'completed' },
      }),
    ];
    const onlyFirstArgSnap = makeSnapshot(76, [
      { kind: 'tool', turn_id: 't5', label: 'read_file', command: '{"path":"a.ts"}', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([onlyFirstArgSnap], 76), null, argLive)).toBeNull();

    const bothArgSnap = makeSnapshot(77, [
      { kind: 'tool', turn_id: 't5', label: 'read_file', command: '{"path":"a.ts"}', output: '' },
      { kind: 'tool', turn_id: 't5', label: 'read_file', command: '{"path":"b.ts"}', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([bothArgSnap], 77), null, argLive)).toEqual([bothArgSnap]);
  });

  it('distinguishes repeated identical ID-less tool executions within the same turn (cold and warm streams)', () => {
    // Cold stream: two identical invocations of Bash "npm test" in turn t6
    const coldRepeatLive = [
      makeEvent(80, 'item/completed', {
        turnId: 't6',
        item: { type: 'commandExecution', toolName: 'Bash', command: 'npm test', status: 'completed' },
      }),
      makeEvent(81, 'item/completed', {
        turnId: 't6',
        item: { type: 'commandExecution', toolName: 'Bash', command: 'npm test', status: 'completed' },
      }),
    ];
    const singleExecSnap = makeSnapshot(82, [
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([singleExecSnap], 82), null, coldRepeatLive)).toBeNull();
    expect(mergeStreamFrames(null, coldRepeatLive, [singleExecSnap])).toEqual(coldRepeatLive);

    const doubleExecSnap = makeSnapshot(83, [
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: '' },
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([doubleExecSnap], 83), null, coldRepeatLive)).toEqual([doubleExecSnap]);

    // Warm stream: first invocation already in `before`, second identical invocation completed in live tail
    const warmBefore = makeSnapshot(84, [
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: '' },
    ]);
    const warmCached = makeCached([warmBefore], 84);
    const warmLive = mergeStreamFrames(warmCached, warmCached.events, [
      makeEvent(85, 'item/completed', {
        turnId: 't6',
        item: { type: 'commandExecution', toolName: 'Bash', command: 'npm test', status: 'completed' },
      }),
    ]);
    const warmStaleSnap = makeSnapshot(86, [
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: 'pass 1' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([warmStaleSnap], 86), warmCached, warmLive)).toBeNull();

    const warmCompleteSnap = makeSnapshot(87, [
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: 'pass 1' },
      { kind: 'tool', turn_id: 't6', label: 'Bash', command: 'npm test', output: '' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([warmCompleteSnap], 87), warmCached, warmLive)).toEqual([warmCompleteSnap]);
  });

  it('Repro 1A: preserves earlier running slow tool when a later fast tool completes and partial snapshot omits the slow tool', () => {
    const base = makeSnapshot(100, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Build and list files' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
    ]);
    const cached = makeCached([base], 100);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(101, 'item/started', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-slow', toolName: 'Bash', command: 'npm run build' },
      }),
      makeEvent(102, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-slow',
        delta: 'compiling packages...\n',
      }),
      makeEvent(103, 'item/started', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-fast', toolName: 'Bash', command: 'ls' },
      }),
      makeEvent(104, 'item/completed', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-fast', toolName: 'Bash', command: 'ls', output: 'README.md\n', status: 'completed' },
      }),
    ]);

    // Partial recovery snapshot only includes the completed fast tool and omits still-running tool-slow
    const partialSnap = makeSnapshot(105, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Build and list files' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
      { kind: 'tool', id: 'tool-fast', turn_id: 't2', label: 'Bash', command: 'ls', output: 'README.md\n', status: 'completed' },
    ]);

    // Both HTTP history merge and SSE snapshot replay must reject the partial snapshot
    const httpMerged = mergeHistoryWithLiveEvents(makeHistoryResult([partialSnap], 105), cached, live);
    expect(httpMerged).toBeNull();
    const sseMerged = mergeStreamFrames(cached, live, [partialSnap]);
    expect(sseMerged).toEqual(live);

    // Folded transcript retains both concurrent tools (100% retention) and live output
    const foldedHttpTools = foldRemoteEvents(httpMerged ?? live, 'hub-1').items.filter(item => item.kind === 'tool');
    const foldedSseTools = foldRemoteEvents(sseMerged, 'hub-1').items.filter(item => item.kind === 'tool');
    expect(foldedHttpTools.map(t => t.id)).toEqual(['tool-slow', 'tool-fast']);
    expect(foldedSseTools.map(t => t.id)).toEqual(['tool-slow', 'tool-fast']);
    expect(foldedSseTools[0]?.output).toContain('compiling packages...');

    // Complete snapshot containing both tool-slow and tool-fast is accepted
    const completeSnap = makeSnapshot(106, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Build and list files' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
      { kind: 'tool', id: 'tool-slow', turn_id: 't2', label: 'Bash', command: 'npm run build', output: 'compiling packages...\ndone', status: 'completed' },
      { kind: 'tool', id: 'tool-fast', turn_id: 't2', label: 'Bash', command: 'ls', output: 'README.md\n', status: 'completed' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([completeSnap], 106), cached, live)).toEqual([completeSnap]);
    expect(mergeStreamFrames(cached, live, [completeSnap]).at(-1)).toEqual(completeSnap);

    // Snapshot that includes t2 before advancing to a newer turn t3 is still accepted
    const newerTurnSnap = makeSnapshot(107, [
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Done building' },
      { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Next task' },
      { kind: 'message', role: 'assistant', id: 'a3', turn_id: 't3', text: 'Completed next task' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([newerTurnSnap], 107), cached, live)).toEqual([newerTurnSnap]);
    expect(mergeStreamFrames(cached, live, [newerTurnSnap]).at(-1)).toEqual(newerTurnSnap);
  });

  it('Repro 1B: rejects partial snapshot replay when two concurrent tools are streaming output in the same turn', () => {
    const base = makeSnapshot(120, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run parallel checks' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Running' },
    ]);
    const cached = makeCached([base], 120);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(121, 'item/started', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-1', toolName: 'Bash', command: 'npm run lint' },
      }),
      makeEvent(122, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-1',
        delta: 'linting src...\n',
      }),
      makeEvent(123, 'item/started', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-2', toolName: 'Bash', command: 'npm run test' },
      }),
      makeEvent(124, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-2',
        delta: 'running unit tests...\n',
      }),
    ]);

    // Partial snapshot contains only tool-1 and omits still-streaming tool-2
    const partialSnap = makeSnapshot(125, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run parallel checks' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Running' },
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', command: 'npm run lint', output: 'linting src...\n' },
    ]);

    // Both HTTP history merge and SSE snapshot replay must reject the partial snapshot
    const httpMerged = mergeHistoryWithLiveEvents(makeHistoryResult([partialSnap], 125), cached, live);
    expect(httpMerged).toBeNull();
    const sseMerged = mergeStreamFrames(cached, live, [partialSnap]);
    expect(sseMerged).toEqual(live);

    // Folded transcript keeps both streaming tools and their live outputs intact
    const foldedHttpTools = foldRemoteEvents(httpMerged ?? live, 'hub-1').items.filter(item => item.kind === 'tool');
    const foldedSseTools = foldRemoteEvents(sseMerged, 'hub-1').items.filter(item => item.kind === 'tool');
    expect(foldedHttpTools.map(t => t.id)).toEqual(['tool-1', 'tool-2']);
    expect(foldedSseTools.map(t => t.id)).toEqual(['tool-1', 'tool-2']);
    expect(foldedSseTools[0]?.output).toContain('linting src...');
    expect(foldedSseTools[1]?.output).toContain('running unit tests...');

    // Complete snapshot confirming both tool-1 and tool-2 is accepted
    const completeSnap = makeSnapshot(126, [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run parallel checks' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Running' },
      { kind: 'tool', id: 'tool-1', turn_id: 't2', label: 'Bash', command: 'npm run lint', output: 'linting src...\nok' },
      { kind: 'tool', id: 'tool-2', turn_id: 't2', label: 'Bash', command: 'npm run test', output: 'running unit tests...\nok' },
    ]);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([completeSnap], 126), cached, live)).toEqual([completeSnap]);
    expect(mergeStreamFrames(cached, live, [completeSnap]).at(-1)).toEqual(completeSnap);
  });

  it('R5: rejects empty-output running tool snapshots on SSE and local HTTP direct recovery while preserving live outputDelta', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run build' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting build' },
    ];
    const base = makeSnapshot(200, baseItems);
    const cached = makeCached([base], 200);
    const live = mergeStreamFrames(cached, cached.events, [
      makeEvent(201, 'item/started', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-run', toolName: 'Bash', command: 'npm run build' },
      }),
      makeEvent(202, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-run',
        delta: 'compiling packages...\nbuilding web bundle...\n',
      }),
    ]);

    const emptyRunningSnap = makeSnapshot(205, [
      ...baseItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: '', text: '' },
    ]);

    // 1. SSE path (mergeStreamFrames): must reject empty-output running tool snapshot and keep 100% live output
    const sseMerged = mergeStreamFrames(cached, live, [emptyRunningSnap]);
    expect(sseMerged).toEqual(live);
    const sseTool = foldRemoteEvents(sseMerged, 'hub-1').items.find(item => item.kind === 'tool' && item.id === 'tool-run');
    expect(sseTool?.output).toBe('compiling packages...\nbuilding web bundle...\n');

    // 2. Gateway HTTP path (reconcileHistoryRefresh, direct: false): must reject and keep 100% live output
    const gwOutcome = reconcileHistoryRefresh({
      result: makeHistoryResult([emptyRunningSnap], 205),
      cachedHit: cached,
      liveEvents: live,
      isBackground: true,
      currentSession: makeSession(),
      detailRequestedAt: 2_000,
      runnerId: runner.id,
    });
    expect(gwOutcome.nextEvents).toBeNull();
    const gwTool = foldRemoteEvents(gwOutcome.nextEvents ?? live, 'hub-1').items.find(item => item.kind === 'tool' && item.id === 'tool-run');
    expect(gwTool?.output).toBe('compiling packages...\nbuilding web bundle...\n');

    // 3. Local HTTP direct path (reconcileHistoryRefresh, direct: true): must reject and keep 100% live output
    const directBase = makeSnapshot(0, baseItems);
    const directLive: RemoteEventEnvelope[] = [
      directBase,
      makeEvent(201, 'item/started', {
        turnId: 't2',
        item: { type: 'commandExecution', id: 'tool-run', toolName: 'Bash', command: 'npm run build' },
      }),
      makeEvent(202, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-run',
        delta: 'compiling packages...\nbuilding web bundle...\n',
      }),
    ];
    const directCached: CachedRemoteSessionEntry = {
      events: directLive,
      cursor: 0,
      commands: [],
      fetchedAt: 1,
      direct: true,
      cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 },
    };
    const directEmptyRunningSnap = makeSnapshot(0, [
      ...baseItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: '' },
    ]);
    const directOutcome = reconcileHistoryRefresh({
      result: {
        detail: null,
        events: [directEmptyRunningSnap],
        truncatedReset: false,
        direct: true,
        commands: [],
        cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 },
      },
      cachedHit: directCached,
      liveEvents: directLive,
      isBackground: true,
      currentSession: makeSession(),
      detailRequestedAt: 2_000,
      runnerId: runner.id,
    });
    expect(directOutcome.nextEvents).toBeNull();
    const directTool = foldRemoteEvents(directOutcome.nextEvents ?? directLive, 'hub-1').items.find(item => item.kind === 'tool' && item.id === 'tool-run');
    expect(directTool?.output).toBe('compiling packages...\nbuilding web bundle...\n');

    // 4. Prior snapshot already contains the running empty-output tool: metadata update or sibling tool must NOT wipe live output
    const priorRunning = makeSnapshot(210, [
      ...baseItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', status: 'running', output: '' },
    ]);
    const priorCached = makeCached([priorRunning], 210);
    const priorLive = mergeStreamFrames(priorCached, priorCached.events, [
      makeEvent(211, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-run',
        delta: 'step 1 ok\n',
      }),
    ]);
    const updatedMetaStillEmpty = makeSnapshot(212, [
      ...baseItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: '' },
      { kind: 'tool', id: 'tool-other', turn_id: 't2', label: 'Read', status: 'completed', output: '' },
    ]);
    expect(mergeStreamFrames(priorCached, priorLive, [updatedMetaStillEmpty])).toEqual(priorLive);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([updatedMetaStillEmpty], 212), priorCached, priorLive)).toBeNull();

    // 5. Once snapshot carries non-empty output for the running tool OR marks it completed (even with gateway-trimmed output: ""), it is accepted
    const nonEmptyRunningSnap = makeSnapshot(206, [
      ...baseItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: 'compiling packages...\nbuilding web bundle...\n' },
    ]);
    expect(mergeStreamFrames(cached, live, [nonEmptyRunningSnap]).at(-1)).toEqual(nonEmptyRunningSnap);
    expect(
      reconcileHistoryRefresh({
        result: {
          detail: null,
          events: [makeSnapshot(0, nonEmptyRunningSnap.payload.event!.raw!.params!.items as Array<Record<string, unknown>>)],
          truncatedReset: false,
          direct: true,
          commands: [],
          cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 },
        },
        cachedHit: directCached,
        liveEvents: directLive,
        isBackground: true,
        currentSession: makeSession(),
        detailRequestedAt: 2_000,
        runnerId: runner.id,
      }).nextEvents,
    ).not.toBeNull();

    const completedTrimmedSnap = makeSnapshot(207, [
      ...baseItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'completed', output: '' },
    ]);
    expect(mergeStreamFrames(cached, live, [completedTrimmedSnap]).at(-1)).toEqual(completedTrimmedSnap);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([completedTrimmedSnap], 207), cached, live)).toEqual([completedTrimmedSnap]);
  });
});
